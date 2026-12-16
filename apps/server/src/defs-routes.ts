import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { strFromU8, strToU8, zipSync, type Zippable } from 'fflate';
import { z } from 'zod';
import type { AgentDefInfo, DefLibrary, User, Workspace } from '@agentchat/shared';
import { HttpError, type Store } from './store.ts';
import { composeDef, DefinitionLibrary, fromClaudeSubagent, ID_RULE, interpret, parseFrontmatter, type ModelLookup, type Where } from './agents/library.ts';
import { unzipBounded, ZipError } from './zip.ts';

// The AI member library: definition files and skills in the project /
// personal / workspace / global folders. Everyone keeps their own roles in
// the personal folder; only the creator manages the shared ones. Built-in
// roles can be read, copied and exported, never written.

const scope = z.enum(['project', 'personal', 'workspace', 'global']);
const anyScope = z.enum(['project', 'personal', 'workspace', 'global', 'builtin']);
const whereSchema = z.object({ scope, workspaceId: z.string().optional(), dir: z.string().nullable().optional() });
const readWhere = whereSchema.extend({ scope: anyScope });
const fieldsSchema = z.object({
  name: z.string().trim().min(1).max(32),
  description: z.string().trim().max(500),
  models: z.array(z.string().trim().min(1)).min(1).max(5),
  effort: z.string().trim().max(20),
  skills: z.array(z.string().trim().min(1)).max(30),
  access: z.enum(['read', 'write']),
  avatar: z.string().trim().max(32),   // a library avatar id, or up to 4 characters of text
});

export interface DefRouteDeps {
  store: Store;
  library: DefinitionLibrary;
  models: ModelLookup;
  requireUser(req: FastifyRequest): User;
}

export function registerDefRoutes(app: FastifyInstance, { store, library, models, requireUser }: DefRouteDeps) {
  // A member sees their own roles plus the shared global and built-in ones,
  // and writes only their own.
  const isOwner = (u: User) => u.role === 'owner';
  const wsOf = (id?: string): Workspace | null => (id ? store.getWorkspace(id) : null);
  const where = (w: z.infer<typeof readWhere>, user: User, write = false): [Where, Workspace | null] => {
    if (w.scope === 'personal') return [{ scope: 'personal', userId: user.id }, null];
    if (!isOwner(user) && (write || w.scope === 'project' || w.scope === 'workspace')) throw new HttpError(403, '只能管理自己的个人角色');
    const ws = wsOf(w.workspaceId);
    if (w.scope !== 'global' && w.scope !== 'builtin' && !ws) throw new HttpError(400, '需要指定工作区');
    if (w.scope === 'project' && ws && !ws.dirs.some(d => d.path === w.dir)) throw new HttpError(400, '项目目录不在这个工作区里');
    return [{ scope: w.scope, workspaceId: w.workspaceId, dir: w.dir ?? null }, ws];
  };
  const guard = <T>(fn: () => T): T => {
    try { return fn(); } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(400, String((err as Error).message)); }
  };
  const lib = (ws: Workspace | null, user: User): DefLibrary => {
    // Personal roles run on their owner's computer: its models are checked when the AI joins a group.
    const l = library.library(isOwner(user) ? ws : null, models, user.id, { lenientModel: true });
    return isOwner(user) ? l : { ...l, locations: l.locations.filter(x => x.scope === 'personal') };
  };

  app.get('/api/defs', async req => {
    const user = requireUser(req);
    const { workspaceId } = z.object({ workspaceId: z.string().optional() }).parse(req.query);
    return lib(wsOf(workspaceId), user);
  });

  app.get('/api/defs/file', async req => {
    const user = requireUser(req);
    const q = readWhere.extend({ id: z.string() }).parse(req.query);
    const [w, ws] = where(q, user);
    return { content: guard(() => library.read(w, ws, q.id)) };
  });

  // Save a definition: raw `content`, or the editor's `fields` + `instructions`
  // (merged into the existing file so unknown frontmatter keys survive).
  app.put('/api/defs/file', async req => {
    const user = requireUser(req);
    const b = z.object({
      where: whereSchema, id: z.string().regex(ID_RULE, '文件名只能用字母、数字、中文、- _ .'), create: z.boolean().optional(),
      content: z.string().max(200_000).optional(), fields: fieldsSchema.optional(), instructions: z.string().max(200_000).optional(),
    }).parse(req.body);
    const [w, ws] = where(b.where, user, true);
    const exists = library.exists(w, ws, b.id);
    if (b.create && exists) throw new HttpError(409, `这个位置已经有 ${b.id}.md`);
    let content = b.content;
    if (content === undefined) {
      if (!b.fields) throw new HttpError(400, '缺少内容');
      content = composeDef(exists ? library.read(w, ws, b.id) : null, b.fields, b.instructions ?? '');
    }
    const parsed = parseFrontmatter(content);
    if (parsed.problems.some(p => p.includes('YAML'))) throw new HttpError(400, parsed.problems.join('；'));
    guard(() => library.write(w, ws, b.id, content!));
    return lib(ws, user);
  });

  app.delete('/api/defs/file', async req => {
    const user = requireUser(req);
    const q = whereSchema.extend({ id: z.string() }).parse(req.query);
    const [w, ws] = where(q, user, true);
    guard(() => library.remove(w, ws, q.id));
    return lib(ws, user);
  });

  // Copy a definition (and, if asked, the skills it uses) to another place.
  app.post('/api/defs/copy', async req => {
    const user = requireUser(req);
    const b = z.object({
      from: readWhere.extend({ id: z.string() }), to: whereSchema, newId: z.string().regex(ID_RULE).optional(),
      overwrite: z.boolean().optional(), withSkills: z.boolean().optional(),
    }).parse(req.body);
    const [fw, fws] = where(b.from, user);
    const [tw, tws] = where(b.to, user, true);
    const id = b.newId ?? b.from.id;
    if (!b.overwrite && library.exists(tw, tws, id)) throw new HttpError(409, `目标位置已经有 ${id}.md`);
    const content = guard(() => library.read(fw, fws, b.from.id));
    guard(() => library.write(tw, tws, id, content));
    const copiedSkills: string[] = [];
    if (b.withSkills) {
      const def = interpret(id, '', b.from.scope, null, content, models, []);
      for (const s of library.skillsFor(def, fws ?? tws, user.id)) {
        guard(() => library.copySkill(s.dir, tw, tws, s.name));
        copiedSkills.push(s.name);
      }
    }
    return { ...lib(tws ?? fws, user), copiedSkills };
  });

  // Import .md definitions and .zip bundles (agents/*.md + skills/<name>/…).
  // dryRun reports what would happen without writing.
  app.post('/api/defs/import', { bodyLimit: 30 * 1024 * 1024 }, async req => {
    const user = requireUser(req);
    const b = z.object({
      to: whereSchema, files: z.array(z.object({ name: z.string(), data: z.string() })).min(1).max(200),
      overwrite: z.boolean().optional(), dryRun: z.boolean().optional(),
    }).parse(req.body);
    const [tw, tws] = where(b.to, user, true);
    const agents: { id: string; content: string; notes: string[] }[] = [];
    const skills = new Map<string, { path: string; data: Uint8Array }[]>();
    for (const f of b.files) {
      const bytes = Buffer.from(f.data, 'base64');
      if (/\.zip$/i.test(f.name)) {
        let entries: Record<string, Uint8Array>;
        try {
          entries = unzipBounded(new Uint8Array(bytes), { maxEntries: 500, maxBytes: 32 * 1024 * 1024, label: f.name });
        } catch (e) {
          throw new HttpError(400, e instanceof ZipError ? e.message : `${f.name} 不是有效的 zip 文件`);
        }
        for (const [path, data] of Object.entries(entries)) {
          const p = path.replace(/\\/g, '/').replace(/^\.\//, '');
          if (p.endsWith('/')) continue;
          const sk = p.match(/(?:^|\/)skills\/([^/]+)\/(.+)$/);
          if (sk) { skills.set(sk[1]!, [...(skills.get(sk[1]!) ?? []), { path: sk[2]!, data }]); continue; }
          if (p.endsWith('.md')) agents.push({ id: basename(p, '.md'), content: strFromU8(data), notes: [] });
        }
      } else if (/\.md$/i.test(f.name)) {
        agents.push({ id: basename(f.name, '.md'), content: bytes.toString('utf8'), notes: [] });
      } else {
        throw new HttpError(400, `${f.name}：只支持 .md 和 .zip`);
      }
    }
    const items: { kind: 'agent' | 'skill'; id: string; action: 'create' | 'overwrite' | 'skip'; notes: string[] }[] = [];
    for (const a of agents) {
      const id = ID_RULE.test(a.id) ? a.id : a.id.replace(/[^\p{L}\p{N}_.-]+/gu, '-').slice(0, 64);
      const info = interpret(id, '', tw.scope, null, a.content, models, []);
      const notes = [...a.notes, ...info.problems, ...info.warnings.filter(w => !w.startsWith('找不到技能'))];
      const exists = library.exists(tw, tws, id);
      const action = exists ? (b.overwrite ? 'overwrite' : 'skip') : 'create';
      items.push({ kind: 'agent', id, action, notes });
      if (!b.dryRun && action !== 'skip') guard(() => library.write(tw, tws, id, a.content));
    }
    for (const [name, files] of skills) {
      if (!files.some(f => f.path === 'SKILL.md')) { items.push({ kind: 'skill', id: name, action: 'skip', notes: ['缺少 SKILL.md'] }); continue; }
      const exists = existsSync(join(library.skillDir(tw, tws, name), 'SKILL.md'));
      const action = exists ? (b.overwrite ? 'overwrite' : 'skip') : 'create';
      items.push({ kind: 'skill', id: name, action, notes: [] });
      if (!b.dryRun && action !== 'skip') guard(() => library.writeSkillFiles(tw, tws, name, files));
    }
    return { items, library: b.dryRun ? undefined : lib(tws, user) };
  });

  // Download definitions as a zip: agents/<id>.md plus the skills they use.
  app.get('/api/defs/export', async (req, reply) => {
    const user = requireUser(req);
    const q = z.object({ workspaceId: z.string().optional(), scope: anyScope.optional(), ids: z.string().optional() }).parse(req.query);
    const ws = isOwner(user) ? wsOf(q.workspaceId) : null;
    const all = lib(ws, user).agents.filter(a => (q.scope ? a.scope === q.scope : !a.shadowedBy));
    const wanted = q.ids ? new Set(q.ids.split(',')) : null;
    const picked = all.filter(a => !wanted || wanted.has(a.id));
    if (!picked.length) throw new HttpError(404, '没有可导出的定义');
    const files: Zippable = {};
    for (const a of picked) files[`agents/${a.id}.md`] = strToU8(readFileSync(a.file, 'utf8'));
    for (const s of library.skillsFor({ skills: [...new Set(picked.flatMap(a => a.skills))] }, ws, user.id)) {
      for (const f of walk(s.dir)) files[`skills/${s.name}/${relative(s.dir, f).replace(/\\/g, '/')}`] = new Uint8Array(readFileSync(f));
    }
    const name = picked.length === 1 ? `${picked[0]!.id}.zip` : `agentchat-members-${new Date().toISOString().slice(0, 10)}.zip`;
    reply.header('content-type', 'application/zip');
    reply.header('content-disposition', `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.send(Buffer.from(zipSync(files)));
  });

  // Claude Code subagents on this computer, converted, for importing.
  app.get('/api/defs/claude', async req => {
    // It reads this computer's home folder, so only the creator may.
    if (!isOwner(requireUser(req))) throw new HttpError(403, '只有创建者可以导入这台电脑上的 Claude Code 子代理');
    const { workspaceId } = z.object({ workspaceId: z.string().optional() }).parse(req.query);
    const ws = wsOf(workspaceId);
    const roots = [join(homedir(), '.claude', 'agents'), ...(ws?.dirs ?? []).map(d => join(d.path, '.claude', 'agents'))];
    const out: { source: string; id: string; content: string; notes: string[]; def: AgentDefInfo }[] = [];
    for (const root of roots) {
      let names: string[] = [];
      try { names = readdirSync(root).filter(f => f.endsWith('.md')); } catch { continue; }
      for (const f of names) {
        const id = basename(f, '.md');
        const conv = fromClaudeSubagent(readFileSync(join(root, f), 'utf8'), id);
        out.push({ source: join(root, f), id, content: conv.content, notes: conv.notes, def: interpret(id, '', 'global', null, conv.content, models, []) });
      }
    }
    return { candidates: out };
  });
}

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p)); else out.push(p);
  }
  return out;
}
