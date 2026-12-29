import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { strFromU8, strToU8, zipSync, type Zippable } from 'fflate';
import { z } from 'zod';
import type { AgentDefInfo, DefLibrary, User } from '@agentchat/shared';
import { HttpError, type Store } from './store.ts';
import { catalogLookup, composeDef, DefinitionLibrary, fromClaudeSubagent, ID_RULE, interpret, packSkill, parseFrontmatter, patchDefGroup, safeSkillRelPath, type LibraryOpts, type ModelLookup, type Where } from './agents/library.ts';
import { samePath } from './git/worktree.ts';
import type { NodeConn, NodeRegistry } from './node/remote-host.ts';
import { unzipBounded, ZipError } from './zip.ts';

// The AI member library: definition files and skills in the project /
// personal (stored on the user's paired node disk — Hub only forwards!) /
// global folders. Built-in roles are read-only defaults; editing one in the UI
// writes an override to the user's own personal/node location and never affects others.

const scope = z.enum(['project', 'personal', 'global']);
const anyScope = z.enum(['project', 'personal', 'global', 'builtin']);
const whereSchema = z.object({ scope, dir: z.string().nullable().optional(), nodeId: z.string().nullable().optional() });
const readWhere = whereSchema.extend({ scope: anyScope });
const tierSchema = z.enum(['top', 'strong', 'standard', 'light']);
const fieldsSchema = z.object({
  name: z.string().trim().min(1).max(32),
  group: z.string().trim().max(32, '分组名最多 32 个字符').optional(),
  description: z.string().trim().max(500),
  models: z.array(z.string().trim().min(1)).max(5),
  tier: tierSchema.optional(),
  effort: z.string().trim().max(20),
  skills: z.array(z.string().trim().min(1)).max(30),
  access: z.enum(['read', 'write']),
  avatar: z.string().trim().max(32),   // a library avatar id, or up to 4 characters of text
});

export interface DefRouteDeps {
  store: Store;
  library: DefinitionLibrary;
  models: ModelLookup;
  nodes: NodeRegistry;
  requireUser(req: FastifyRequest): User;
}

type PersonalTarget =
  | { kind: 'node'; conn: NodeConn }
  | { kind: 'offline'; nodeId: string; nodeName: string }
  | { kind: 'hub' };

export function registerDefRoutes(app: FastifyInstance, { store, library, models, nodes, requireUser }: DefRouteDeps) {
  const isOwner = (u: User) => u.role === 'owner';

  // Node-first resolution for a user's personal definitions:
  //   - Explicit nodeId → that paired node (404 if not owned, offline if disconnected).
  //   - Non-owner with paired node(s) → their paired node (never stored on Hub).
  //   - Hub owner without explicit nodeId → Hub machine itself (local disk).
  //   - Non-owner with zero paired nodes (pure web browser) → isolated per-user fallback.
  const personalTarget = (user: User, preferredNodeId?: string | null): PersonalTarget => {
    if (preferredNodeId) {
      const node = store.getNode(user.id, preferredNodeId);
      const conn = nodes.get(node.id);
      return conn ? { kind: 'node', conn } : { kind: 'offline', nodeId: node.id, nodeName: node.name };
    }
    if (!isOwner(user)) {
      const list = store.listNodes(user.id);
      if (list.length > 0) {
        const conn = nodes.onlineForUser(user.id);
        if (conn) return { kind: 'node', conn };
        return { kind: 'offline', nodeId: list[0]!.id, nodeName: list[0]!.name };
      }
    }
    return { kind: 'hub' };
  };

  // Collect local project directories visible to the Hub owner: explicit dir,
  // bound local dirs of a group, and recent dirs on this machine (never mixed into remote node queries).
  const projectDirs = (user: User, q?: { groupId?: string; dir?: string | null; nodeId?: string | null }): string[] => {
    if (!isOwner(user) || q?.nodeId) return [];
    const raw: string[] = [];
    if (q?.dir) raw.push(q.dir);
    if (q?.groupId) {
      try {
        for (const m of store.members(q.groupId)) {
          if (m.kind !== 'agent' || store.nodeOfMember(m.id)) continue;
          for (const d of store.memberDirs(m.id)) raw.push(d.path);
        }
      } catch { /* group not found */ }
    }
    for (const r of store.listRecentDirs(user.id)) raw.push(r.path);
    const out: string[] = [];
    for (const p of raw) {
      if (!p || !existsSync(p)) continue;
      if (!out.some(x => samePath(x, p))) out.push(p);
    }
    return out;
  };

  const where = (w: z.infer<typeof readWhere>, user: User, write = false, q?: { groupId?: string }): [Where, string[]] => {
    if (w.scope === 'personal') return [{ scope: 'personal', userId: user.id }, projectDirs(user, q)];
    if (!isOwner(user) && (write || w.scope === 'project')) throw new HttpError(403, '只能管理自己的个人角色');
    const dirs = projectDirs(user, { ...q, dir: w.dir });
    if (w.scope === 'project') {
      if (!w.dir || !existsSync(w.dir)) throw new HttpError(400, '需要指定一个有效的本机项目目录');
      return [{ scope: 'project', dir: w.dir }, dirs];
    }
    return [{ scope: w.scope, dir: null }, dirs];
  };

  const guard = <T>(fn: () => T): T => {
    try { return fn(); } catch (err) { if (err instanceof HttpError) throw err; throw new HttpError(400, String((err as Error).message)); }
  };

  // Non-owners cannot read/copy the Hub creator's global (~/.agentchat) override of a built-in role.
  const assertReadableDef = (user: User, w: Where, id: string) => {
    if (!isOwner(user) && w.scope === 'global' && ID_RULE.test(id) && library.exists({ scope: 'builtin' }, [], id)) {
      throw new HttpError(403, '不能读取创建者的内置角色自定义副本');
    }
  };

  const buildLib = async (dirs: string[], user: User, nodeId?: string | null, strictModel = false): Promise<{ lib: DefLibrary; target: PersonalTarget }> => {
    const target = personalTarget(user, nodeId);
    const opts: LibraryOpts = {
      lenientModel: strictModel ? false : 'personal',
      isolateBuiltinsFromGlobal: !isOwner(user),
    };
    let lookup = models;
    if (target.kind === 'node') {
      const data = await nodes.refreshDefs(target.conn.nodeId);
      if (data) opts.nodeDefs = { nodeId: target.conn.nodeId, nodeName: target.conn.name, data };
      else opts.nodeOffline = { nodeId: target.conn.nodeId, nodeName: target.conn.name };
      // Resolve role models against the node's own catalog when available so
      // built-in and personal roles honestly flag unavailable default models.
      const nodeCat = await nodes.ensureModels(target.conn.nodeId);
      if (nodeCat?.models.length) {
        lookup = catalogLookup(() => nodeCat);
        opts.lenientModel = false;
      }
    } else if (target.kind === 'offline') {
      opts.nodeOffline = { nodeId: target.nodeId, nodeName: target.nodeName };
    }
    const l = library.library(isOwner(user) ? dirs : [], lookup, user.id, opts);
    const out = isOwner(user) ? l : { ...l, locations: l.locations.filter(x => x.scope === 'personal') };
    return { lib: out, target };
  };

  const requireOnlinePersonal = (target: PersonalTarget): NodeConn | null => {
    if (target.kind === 'offline') {
      throw new HttpError(409, `「${target.nodeName}」当前不在线，请先在你的电脑上启动 AgentChat 后再修改角色`);
    }
    return target.kind === 'node' ? target.conn : null;
  };

  app.get('/api/defs', async req => {
    const user = requireUser(req);
    const q = z.object({ groupId: z.string().optional(), dir: z.string().optional(), nodeId: z.string().optional(), strictModel: z.string().optional() }).parse(req.query);
    const strict = q.strictModel === '1' || q.strictModel === 'true';
    return (await buildLib(projectDirs(user, q), user, q.nodeId, strict)).lib;
  });

  app.get('/api/defs/file', async req => {
    const user = requireUser(req);
    const q = readWhere.extend({ id: z.string(), groupId: z.string().optional() }).parse(req.query);
    const [w, dirs] = where(q, user, false, q);
    if (w.scope === 'personal') {
      const target = personalTarget(user, q.nodeId);
      const conn = requireOnlinePersonal(target);
      if (conn) return { content: await nodes.readNodeDef(conn, q.id) };
    }
    assertReadableDef(user, w, q.id);
    return { content: guard(() => library.read(w, dirs, q.id)) };
  });

  // Save a definition: raw `content`, lossless `patchGroup` (updates only `group`
  // without touching effort/model/comments/body), or the editor's `fields` +
  // `instructions` (merged into the existing file so unknown frontmatter keys survive).
  app.put('/api/defs/file', async req => {
    const user = requireUser(req);
    const b = z.object({
      where: whereSchema, id: z.string().regex(ID_RULE, '文件名只能用字母、数字、中文、- _ .'), create: z.boolean().optional(),
      groupId: z.string().optional(),
      content: z.string().max(200_000).optional(),
      patchGroup: z.string().trim().max(32, '分组名最多 32 个字符').optional(),
      fields: fieldsSchema.optional(),
      instructions: z.string().max(200_000).optional(),
    }).parse(req.body);
    if (b.create && b.patchGroup !== undefined) throw new HttpError(400, '新建文件不能仅修改分组');
    const [w, dirs] = where(b.where, user, true, b);
    const builtinSeed = () => (w.scope !== 'project' && library.exists({ scope: 'builtin' }, [], b.id) ? library.read({ scope: 'builtin' }, [], b.id) : null);
    if (w.scope === 'personal') {
      const target = personalTarget(user, b.where.nodeId);
      const conn = requireOnlinePersonal(target);
      if (conn) {
        let existing: string | null = null;
        if (!b.create && b.content === undefined) {
          const fromNode = await nodes.readNodeDef(conn, b.id).catch(err => {
            if (String((err as Error)?.message ?? '').includes('不存在')) return null;
            throw err;
          });
          existing = fromNode ?? builtinSeed();
        }
        let content = b.content;
        if (b.patchGroup !== undefined) {
          if (!existing) throw new HttpError(404, '定义文件不存在');
          content = guard(() => patchDefGroup(existing!, b.patchGroup!));
        } else if (content === undefined) {
          if (!b.fields) throw new HttpError(400, '缺少内容');
          content = composeDef(existing, b.fields, b.instructions ?? '');
        }
        const parsed = parseFrontmatter(content);
        if (parsed.problems.some(p => p.includes('YAML'))) throw new HttpError(400, parsed.problems.join('；'));
        await nodes.writeNodeDef(conn, b.id, content, b.create);
        return (await buildLib(dirs, user, b.where.nodeId)).lib;
      }
    }
    const exists = library.exists(w, dirs, b.id);
    if (b.create && exists) throw new HttpError(409, `这个位置已经有 ${b.id}.md`);
    let content = b.content;
    if (b.patchGroup !== undefined) {
      const base = exists ? library.read(w, dirs, b.id) : builtinSeed();
      if (!base) throw new HttpError(404, '定义文件不存在');
      content = guard(() => patchDefGroup(base, b.patchGroup!));
    } else if (content === undefined) {
      if (!b.fields) throw new HttpError(400, '缺少内容');
      const base = exists ? library.read(w, dirs, b.id) : (!b.create ? builtinSeed() : null);
      content = composeDef(base, b.fields, b.instructions ?? '');
    }
    const parsed = parseFrontmatter(content);
    if (parsed.problems.some(p => p.includes('YAML'))) throw new HttpError(400, parsed.problems.join('；'));
    guard(() => library.write(w, dirs, b.id, content!));
    return (await buildLib(dirs, user, b.where.nodeId)).lib;
  });

  app.delete('/api/defs/file', async req => {
    const user = requireUser(req);
    const q = whereSchema.extend({ id: z.string(), groupId: z.string().optional() }).parse(req.query);
    const [w, dirs] = where(q, user, true, q);
    if (w.scope === 'personal') {
      const target = personalTarget(user, q.nodeId);
      const conn = requireOnlinePersonal(target);
      if (conn) {
        await nodes.deleteNodeDef(conn, q.id);
        return (await buildLib(dirs, user, q.nodeId)).lib;
      }
    }
    guard(() => library.remove(w, dirs, q.id));
    return (await buildLib(dirs, user, q.nodeId)).lib;
  });

  // Copy a definition (and, if asked, the skills it uses) to another place.
  app.post('/api/defs/copy', async req => {
    const user = requireUser(req);
    const b = z.object({
      from: readWhere.extend({ id: z.string() }), to: whereSchema, newId: z.string().regex(ID_RULE).optional(),
      groupId: z.string().optional(), overwrite: z.boolean().optional(), withSkills: z.boolean().optional(),
    }).parse(req.body);
    const [fw, fdirs] = where(b.from, user, false, b);
    const [tw, tdirs] = where(b.to, user, true, b);
    const id = b.newId ?? b.from.id;

    let content: string;
    const fromConn = fw.scope === 'personal' ? requireOnlinePersonal(personalTarget(user, b.from.nodeId)) : null;
    if (fromConn) {
      content = await nodes.readNodeDef(fromConn, b.from.id);
    } else {
      assertReadableDef(user, fw, b.from.id);
      content = guard(() => library.read(fw, fdirs, b.from.id));
    }

    const toConn = tw.scope === 'personal' ? requireOnlinePersonal(personalTarget(user, b.to.nodeId)) : null;
    const copiedSkills: string[] = [];
    if (toConn) {
      await nodes.writeNodeDef(toConn, id, content, !b.overwrite);
      if (b.withSkills) {
        const def = interpret(id, '', b.from.scope, null, content, models, []);
        if (fromConn) {
          for (const name of def.skills) {
            const files = await nodes.readNodeSkill(fromConn, name);
            if (files.length) {
              await nodes.writeNodeSkill(toConn, name, files);
              copiedSkills.push(name);
            }
          }
        } else {
          const skillDirs = b.from.scope === 'project' ? fdirs : [];
          for (const s of library.skillsFor(def, skillDirs, user.id)) {
            if (s.nodeId || !s.dir) continue;
            const packed = packSkill(s.dir);
            if (packed?.length) {
              await nodes.writeNodeSkill(toConn, s.name, packed);
              copiedSkills.push(s.name);
            }
          }
        }
      }
      return { ...(await buildLib(tdirs, user, b.to.nodeId)).lib, copiedSkills };
    }

    if (!b.overwrite && library.exists(tw, tdirs, id)) throw new HttpError(409, `目标位置已经有 ${id}.md`);
    guard(() => library.write(tw, tdirs, id, content));
    if (b.withSkills) {
      const def = interpret(id, '', b.from.scope, null, content, models, []);
      const skillDirs = b.from.scope === 'project' ? fdirs : [];
      if (fromConn) {
        for (const name of def.skills) {
          const files = await nodes.readNodeSkill(fromConn, name);
          if (files.length) {
            guard(() => library.writeSkillFiles(tw, tdirs, name, files.map(f => ({ path: f.path, data: Buffer.from(f.data, 'base64') }))));
            copiedSkills.push(name);
          }
        }
      } else {
        for (const s of library.skillsFor(def, skillDirs, user.id)) {
          guard(() => library.copySkill(s.dir, tw, tdirs, s.name));
          copiedSkills.push(s.name);
        }
      }
    }
    return { ...(await buildLib(tdirs, user, b.to.nodeId)).lib, copiedSkills };
  });

  // Import .md definitions and .zip bundles (agents/*.md + skills/<name>/…).
  // dryRun reports what would happen without writing.
  app.post('/api/defs/import', { bodyLimit: 30 * 1024 * 1024 }, async req => {
    const user = requireUser(req);
    const b = z.object({
      to: whereSchema, groupId: z.string().optional(),
      files: z.array(z.object({ name: z.string(), data: z.string() })).min(1).max(200),
      overwrite: z.boolean().optional(), dryRun: z.boolean().optional(),
    }).parse(req.body);
    const [tw, tdirs] = where(b.to, user, true, b);
    const toConn = tw.scope === 'personal' ? requireOnlinePersonal(personalTarget(user, b.to.nodeId)) : null;
    const nodeExisting = toConn ? await nodes.refreshDefs(toConn.nodeId) : undefined;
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
          if (sk) {
            if (!ID_RULE.test(sk[1]!)) throw new HttpError(400, `技能名称不对：${sk[1]}`);
            const rel = safeSkillRelPath(sk[2]!);
            if (!rel) continue;
            skills.set(sk[1]!, [...(skills.get(sk[1]!) ?? []), { path: rel, data }]);
            continue;
          }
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
      if (!ID_RULE.test(id)) throw new HttpError(400, `文件名不对：${a.id}`);
      const info = interpret(id, '', tw.scope, null, a.content, models, [], { lenientModel: tw.scope === 'personal' });
      const notes = [...a.notes, ...info.problems, ...info.warnings.filter(w => !w.startsWith('找不到技能'))];
      const exists = toConn ? !!nodeExisting?.agents.some(x => x.id === id) : guard(() => library.exists(tw, tdirs, id));
      const action = exists ? (b.overwrite ? 'overwrite' : 'skip') : 'create';
      items.push({ kind: 'agent', id, action, notes });
      if (!b.dryRun && action !== 'skip') {
        if (toConn) await nodes.writeNodeDef(toConn, id, a.content, false);
        else guard(() => library.write(tw, tdirs, id, a.content));
      }
    }
    for (const [name, files] of skills) {
      if (!files.some(f => f.path === 'SKILL.md')) { items.push({ kind: 'skill', id: name, action: 'skip', notes: ['缺少 SKILL.md'] }); continue; }
      const exists = toConn
        ? !!nodeExisting?.skills.some(x => x.name === name)
        : existsSync(join(library.skillDir(tw, tdirs, name), 'SKILL.md'));
      const action = exists ? (b.overwrite ? 'overwrite' : 'skip') : 'create';
      items.push({ kind: 'skill', id: name, action, notes: [] });
      if (!b.dryRun && action !== 'skip') {
        if (toConn) {
          await nodes.writeNodeSkill(toConn, name, files.map(f => ({ path: f.path, data: Buffer.from(f.data).toString('base64') })));
        } else {
          guard(() => library.writeSkillFiles(tw, tdirs, name, files));
        }
      }
    }
    return { items, library: b.dryRun ? undefined : (await buildLib(tdirs, user, b.to.nodeId)).lib };
  });

  // Download definitions as a zip: agents/<id>.md plus the skills they use.
  app.get('/api/defs/export', async (req, reply) => {
    const user = requireUser(req);
    const q = z.object({ groupId: z.string().optional(), dir: z.string().optional(), nodeId: z.string().optional(), scope: anyScope.optional(), ids: z.string().optional() }).parse(req.query);
    const dirs = projectDirs(user, q);
    const { lib: built, target } = await buildLib(dirs, user, q.nodeId);
    const nodeConn = target.kind === 'node' ? target.conn : null;
    const nodeSnap = nodeConn ? nodes.defs(nodeConn.nodeId) : undefined;
    const all = built.agents.filter(a => (q.scope ? a.scope === q.scope : !a.shadowedBy));
    const wanted = q.ids ? new Set(q.ids.split(',')) : null;
    const picked = all.filter(a => !wanted || wanted.has(a.id));
    if (!picked.length) throw new HttpError(404, '没有可导出的定义');
    const files: Zippable = {};
    for (const a of picked) {
      if (a.scope === 'personal' && nodeConn) {
        const hit = nodeSnap?.agents.find(x => x.id === a.id);
        const text = hit ? hit.content : await nodes.readNodeDef(nodeConn, a.id);
        files[`agents/${a.id}.md`] = strToU8(text);
      } else {
        files[`agents/${a.id}.md`] = strToU8(readFileSync(a.file, 'utf8'));
      }
    }
    const skillNames = [...new Set(picked.flatMap(a => a.skills))];
    const nodeOpts = nodeConn && nodeSnap ? { nodeDefs: { nodeId: nodeConn.nodeId, nodeName: nodeConn.name, data: nodeSnap } } : {};
    for (const s of library.skillsFor({ skills: skillNames }, dirs, user.id, nodeOpts)) {
      if (!ID_RULE.test(s.name)) continue;
      if ((s.nodeId || s.scope === 'personal') && nodeConn) {
        for (const f of await nodes.readNodeSkill(nodeConn, s.name)) {
          const rel = safeSkillRelPath(f.path);
          if (!rel) continue;
          files[`skills/${s.name}/${rel}`] = new Uint8Array(Buffer.from(f.data, 'base64'));
        }
      } else if (!s.nodeId && s.dir) {
        for (const f of walk(s.dir)) {
          const rel = safeSkillRelPath(relative(s.dir, f).replace(/\\/g, '/'));
          if (rel) files[`skills/${s.name}/${rel}`] = new Uint8Array(readFileSync(f));
        }
      }
    }
    const name = picked.length === 1 ? `${picked[0]!.id}.zip` : `agentchat-members-${new Date().toISOString().slice(0, 10)}.zip`;
    reply.header('content-type', 'application/zip');
    reply.header('content-disposition', `attachment; filename="${encodeURIComponent(name)}"; filename*=UTF-8''${encodeURIComponent(name)}`);
    return reply.send(Buffer.from(zipSync(files)));
  });

  // Claude Code subagents on this computer, converted, for importing.
  app.get('/api/defs/claude', async req => {
    // It reads this computer's home folder, so only the creator may.
    const user = requireUser(req);
    if (!isOwner(user)) throw new HttpError(403, '只有创建者可以导入这台电脑上的 Claude Code 子代理');
    const q = z.object({ groupId: z.string().optional(), dir: z.string().optional() }).parse(req.query);
    const dirs = projectDirs(user, q);
    const roots = [join(homedir(), '.claude', 'agents'), ...dirs.map(d => join(d, '.claude', 'agents'))];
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
