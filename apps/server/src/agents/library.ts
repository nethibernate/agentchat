import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { SkillFile } from './host.ts';
import { samePath } from '../git/worktree.ts';
import { fileURLToPath } from 'node:url';
import { Document, isMap, parseDocument } from 'yaml';
import {
  DEF_SCOPE_LABEL, isReservedName, NAME_RULE, normalizeAvatar, type Access, type AgentDefFields, type AgentDefInfo, type AgentModel, type Catalog, type DefLibrary,
  type DefLocation, type DefScope, type SkillInfo,
} from '@agentchat/shared';

// AI member definitions and skills on disk (see docs/custom-agents.md).
//
//   project   <bound dir>/.agentchat/agents/<id>.md      skills: .agentchat/skills/<name>/SKILL.md
//   personal  <data>/users/<userId>/agents/<id>.md               skills/<name>/SKILL.md
//   global    ~/.agentchat/agents/<id>.md                        skills/<name>/SKILL.md
//   builtin   apps/server/builtin/agents/<id>.md   roles that ship with AgentChat; read-only,
//             lowest priority (copy one elsewhere and edit it to change it)
//
// Files are read when asked (picker, library, every AI turn); nothing watches them.

export const CAPTAIN_DEF = 'captain';

export interface ModelLookup {
  get(id: string): AgentModel | undefined;
  available(m: AgentModel): boolean;
  all(): AgentModel[];
}

// A lookup over one computer's own list (a node's answer to models.list).
export const catalogLookup = (catalog: () => Catalog | undefined): ModelLookup => ({
  get: id => catalog()?.models.find(m => m.id === id),
  all: () => catalog()?.models ?? [],
  available: m => catalog()?.runtimes.find(r => r.runtime === m.runtime)?.available ?? true,
});

export const ID_RULE = /^[\p{L}\p{N}_.-]{1,64}$/u;
const SCOPE_ORDER: DefScope[] = ['project', 'personal', 'global', 'builtin'];
// AGENTCHAT_BUILTIN_DIR: the desktop app's bundled server keeps these elsewhere.
export const BUILTIN_DIR = process.env.AGENTCHAT_BUILTIN_DIR ?? fileURLToPath(new URL('../../builtin', import.meta.url));

// userId: whose personal roles (scope 'personal').
export interface Where { scope: DefScope; dir?: string | null; userId?: string }

export class DefinitionLibrary {
  constructor(
    private dataDir: string,
    private globalDir = process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'),
    private builtinDir = BUILTIN_DIR,
  ) {}

  // Folders that hold definitions for a set of project dirs, highest priority first.
  // These are the places one can write to; the built-in folder is not among them.
  locations(projectDirs: string[] = [], userId?: string): DefLocation[] {
    const out: DefLocation[] = [];
    const seen = new Set<string>();
    for (const raw of projectDirs) {
      const k = process.platform === 'win32' ? resolve(raw).toLowerCase() : resolve(raw);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ scope: 'project', dir: raw, path: join(raw, '.agentchat') });
    }
    if (userId) out.push({ scope: 'personal', dir: null, path: this.personalDir(userId) });
    out.push({ scope: 'global', dir: null, path: this.globalDir });
    return out;
  }

  personalDir(userId: string): string {
    if (!/^[\w-]+$/.test(userId)) throw new Error('用户 id 不对');
    return join(this.dataDir, 'users', userId);
  }

  rootFor(where: Where, projectDirs: string[] = []): string {
    if (where.scope === 'builtin') return this.builtinDir;
    if (where.scope === 'personal') {
      if (!where.userId) throw new Error('需要指定用户');
      return this.personalDir(where.userId);
    }
    if (where.scope === 'global') return this.globalDir;
    const match = (a: string, b: string) => (process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));
    const dir = where.dir ? projectDirs.find(d => match(d, where.dir!)) : projectDirs[0];
    if (!dir) throw new Error('指定的项目目录不可用');
    return join(dir, '.agentchat');
  }

  // Everything visible from these project dirs (or global + personal + builtin), with shadowing marked.
  library(projectDirs: string[] = [], models: ModelLookup, userId?: string, opts: { lenientModel?: boolean } = {}): DefLibrary {
    const skills = this.skills(projectDirs, userId);
    const agents: AgentDefInfo[] = [];
    for (const loc of [...this.locations(projectDirs, userId), { scope: 'builtin' as const, dir: null, path: this.builtinDir }]) {
      const dir = join(loc.path, 'agents');
      const lenient = !!opts.lenientModel && loc.scope === 'personal';
      for (const f of listFiles(dir, '.md')) {
        agents.push(readDef(join(dir, f), loc, models, skills, lenient));
      }
    }
    markShadowed(agents, a => a.id);
    // Two effective definitions with the same member name cannot share a group.
    const live = agents.filter(a => !a.shadowedBy);
    for (const a of live) {
      const twin = live.find(b => b !== a && b.name === a.name);
      if (twin) a.warnings.push(`和 ${twin.id}（${scopeLabel(twin.scope)}）同名，不能进同一个群`);
    }
    return { agents, skills, locations: this.locations(projectDirs, userId) };
  }

  // The definition that wins for an id.
  resolve(id: string, projectDirs: string[] = [], models: ModelLookup, userId?: string, opts: { lenientModel?: boolean } = {}): AgentDefInfo | null {
    return this.library(projectDirs, models, userId, opts).agents.find(a => a.id === id && !a.shadowedBy) ?? null;
  }

  skills(projectDirs: string[] = [], userId?: string): SkillInfo[] {
    const out: SkillInfo[] = [];
    for (const loc of this.locations(projectDirs, userId)) {
      const root = join(loc.path, 'skills');
      for (const name of listDirs(root)) {
        const dir = join(root, name);
        const file = join(dir, 'SKILL.md');
        if (!existsSync(file)) continue;
        const { meta, problems } = parseFrontmatter(readFileSync(file, 'utf8'));
        out.push({
          name: str(meta.name) || name, description: str(meta.description), scope: loc.scope, dir,
          problems: [...problems, ...(str(meta.description) ? [] : ['SKILL.md 缺少 description'])], shadowedBy: null,
        });
      }
    }
    markShadowed(out, s => s.name);
    return out;
  }

  // The skill folders a definition asks for (winning ones only).
  skillsFor(def: Pick<AgentDefInfo, 'skills'>, projectDirs: string[] = [], userId?: string): SkillInfo[] {
    const all = this.skills(projectDirs, userId).filter(s => !s.shadowedBy && !s.problems.length);
    return def.skills.map(n => all.find(s => s.name === n)).filter((s): s is SkillInfo => !!s);
  }

  // ---- files ----

  fileFor(where: Where, projectDirs: string[], id: string): string {
    if (!ID_RULE.test(id)) throw new Error('文件名只能用字母、数字、中文、- _ .');
    return join(this.rootFor(where, projectDirs), 'agents', `${id}.md`);
  }

  read(where: Where, projectDirs: string[], id: string): string {
    const f = this.fileFor(where, projectDirs, id);
    if (!existsSync(f)) throw new Error('定义文件不存在');
    return readFileSync(f, 'utf8');
  }

  write(where: Where, projectDirs: string[], id: string, content: string): string {
    readOnly(where);
    const f = this.fileFor(where, projectDirs, id);
    mkdirSync(join(f, '..'), { recursive: true });
    writeFileSync(f, content.replace(/\r\n/g, '\n'));
    return f;
  }

  remove(where: Where, projectDirs: string[], id: string): void {
    readOnly(where);
    const f = this.fileFor(where, projectDirs, id);
    if (!existsSync(f)) throw new Error('定义文件不存在');
    rmSync(f);
  }

  exists(where: Where, projectDirs: string[], id: string): boolean {
    return existsSync(this.fileFor(where, projectDirs, id));
  }

  skillDir(where: Where, projectDirs: string[], name: string): string {
    if (!ID_RULE.test(name)) throw new Error('技能名只能用字母、数字、中文、- _ .');
    return join(this.rootFor(where, projectDirs), 'skills', name);
  }

  copySkill(fromDir: string, where: Where, projectDirs: string[], name: string): string {
    readOnly(where);
    const to = this.skillDir(where, projectDirs, name);
    if (samePath(fromDir, to)) return to;
    mkdirSync(join(to, '..'), { recursive: true });
    cpSync(fromDir, to, { recursive: true, force: true });
    return to;
  }

  writeSkillFiles(where: Where, projectDirs: string[], name: string, files: { path: string; data: Uint8Array }[]): string {
    readOnly(where);
    const root = this.skillDir(where, projectDirs, name);
    for (const f of files) {
      const rel = f.path.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..');
      if (!rel.length) continue;
      const target = join(root, ...rel);
      mkdirSync(join(target, '..'), { recursive: true });
      writeFileSync(target, f.data);
    }
    return root;
  }
}

function readOnly(where: Where): void {
  if (where.scope === 'builtin') throw new Error('内置角色不能修改；复制到项目、个人或全局后再改，同名文件会替代内置的');
}

// ---- parsing ----

export function parseFrontmatter(content: string): { meta: Record<string, unknown>; body: string; problems: string[] } {
  const text = content.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const m = text.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/);
  if (!m) return { meta: {}, body: text.trim(), problems: ['文件开头缺少 --- 包起来的设置（frontmatter）'] };
  const doc = parseDocument(m[1]!);
  if (doc.errors.length) return { meta: {}, body: m[2]!.trim(), problems: [`设置部分不是合法的 YAML：${doc.errors[0]!.message.split('\n')[0]}`] };
  const meta = doc.toJS() as unknown;
  return { meta: meta && typeof meta === 'object' && !Array.isArray(meta) ? meta as Record<string, unknown> : {}, body: m[2]!.trim(), problems: [] };
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '');
const list = (v: unknown): string[] =>
  Array.isArray(v) ? v.map(str).filter(Boolean) : typeof v === 'string' ? v.split(',').map(s => s.trim()).filter(Boolean) : [];
export const scopeLabel = (s: DefScope) => DEF_SCOPE_LABEL[s];

function readDef(file: string, loc: DefLocation, models: ModelLookup, skills: SkillInfo[], lenientModel = false): AgentDefInfo {
  const id = basename(file, '.md');
  let content = '';
  try { content = readFileSync(file, 'utf8'); } catch (err) { content = ''; }
  return interpret(id, file, loc.scope, loc.dir, content, models, skills, { lenientModel });
}

// Read a definition's text into what AgentChat uses, listing everything wrong with it.
// `lenientModel`: the Hub cannot know the owner's computer's models, so a model
// missing here is a warning (it is checked against that computer when the AI joins a group).
export function interpret(id: string, file: string, scope: DefScope, dir: string | null, content: string, models: ModelLookup, skills: SkillInfo[], opts: { lenientModel?: boolean } = {}): AgentDefInfo {
  const { meta, body, problems } = parseFrontmatter(content);
  const warnings: string[] = [];
  const name = str(meta.name) || id;
  if (!NAME_RULE.test(name)) problems.push('名字需要 1–32 个字符，不能有空格或 @');
  else if (isReservedName(name)) problems.push('「all」「所有人」是保留名');
  const description = str(meta.description);
  if (!description) warnings.push('没有 description，群主不知道它擅长什么');

  const wanted = list(meta.model);
  const lenient = !!opts.lenientModel;
  const known = wanted.map(w => models.get(w) ?? models.all().find(m => m.model === w)).filter((m): m is AgentModel => !!m);
  if (!lenient) for (const w of wanted) if (!known.some(m => m.id === w || m.model === w)) warnings.push(`模型目录里没有 ${w}`);
  const chosen = known.find(m => models.available(m)) ?? null;
  if (!wanted.length) problems.push('没有写 model');
  else if (!chosen && lenient) warnings.push(`模型 ${wanted.join('、')} 要在这台电脑上确认`);
  else if (!chosen) problems.push(known.length ? `${known.map(m => m.id).join('、')} 在这台电脑上不可用` : `写的模型都不认识：${wanted.join('、')}`);

  let effort = str(meta.effort);
  if (chosen) {
    if (!chosen.efforts.length) {
      if (effort) warnings.push(`${chosen.id} 不能设置 effort，已忽略`);
      effort = '';
    } else if (!effort) effort = chosen.defaultEffort;
    else if (!chosen.efforts.includes(effort)) {
      warnings.push(`${chosen.id} 不支持 effort ${effort}，改用 ${chosen.defaultEffort}（可选：${chosen.efforts.join('、')}）`);
      effort = chosen.defaultEffort;
    }
  }

  const skillNames = list(meta.skills);
  const live = skills.filter(s => !s.shadowedBy);
  for (const s of skillNames) if (!live.some(x => x.name === s)) warnings.push(`找不到技能 ${s}`);

  let access: Access = 'write';
  const a = str(meta.access);
  if (a === 'read') access = 'read';
  else if (a && a !== 'write') warnings.push(`access 只能是 read 或 write（现在是 ${a}），按 write 处理`);
  if (!body) warnings.push('没有写指令（正文为空）');

  return {
    id, scope, dir, file, name, description, models: wanted, model: chosen?.id ?? (lenient ? wanted[0] ?? null : null), effort, skills: skillNames, access,
    avatar: normalizeAvatar(str(meta.avatar)), instructions: body, problems, warnings, shadowedBy: null,
  };
}

// Write the editor's fields into a definition, keeping comments and any
// frontmatter keys the editor does not know about.
export function composeDef(existing: string | null, f: AgentDefFields, instructions: string): string {
  let yamlText = '';
  if (existing) {
    const m = existing.replace(/\r\n/g, '\n').match(/^---\n([\s\S]*?)\n---/);
    if (m) yamlText = m[1]!;
  }
  // A new file gets a block mapping (one key per line), not {...}.
  const doc = yamlText.trim() ? parseDocument(yamlText) : new Document({});
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as never;
  (doc.contents as unknown as { flow: boolean }).flow = false; // frontmatter is always one key per line
  // Lists stay on one line: `skills: [a, b]`.
  const set = (k: string, v: unknown, keep: boolean) => {
    if (!keep) { doc.delete(k); return; }
    doc.set(k, Array.isArray(v) ? doc.createNode(v, { flow: true }) : v);
  };
  set('name', f.name, true);
  set('description', f.description, true);
  set('model', f.models.length === 1 ? f.models[0] : f.models, true);
  set('effort', f.effort, !!f.effort);
  set('skills', f.skills, f.skills.length > 0);
  set('access', f.access, f.access === 'read');
  set('avatar', f.avatar, !!f.avatar);
  return `---\n${doc.toString({ flowCollectionPadding: false }).trimEnd()}\n---\n\n${instructions.trim()}\n`;
}

export function fieldsOf(d: AgentDefInfo): AgentDefFields {
  return { name: d.name, description: d.description, models: d.models, effort: d.effort, skills: d.skills, access: d.access, avatar: d.avatar };
}

function markShadowed<T extends { scope: DefScope; shadowedBy: DefScope | null }>(items: T[], key: (t: T) => string): void {
  const winner = new Map<string, T>();
  for (const scope of SCOPE_ORDER) {
    for (const it of items.filter(i => i.scope === scope)) {
      const k = key(it);
      const w = winner.get(k);
      if (w) it.shadowedBy = w.scope; else winner.set(k, it);
    }
  }
}

function listFiles(dir: string, ext: string): string[] {
  try { return readdirSync(dir).filter(f => f.endsWith(ext) && statSync(join(dir, f)).isFile()).sort(); } catch { return []; }
}

function listDirs(dir: string): string[] {
  try { return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch { return []; }
}

// ---- Claude Code subagents (.claude/agents/*.md) → AgentChat definitions ----

const CLAUDE_ALIAS: Record<string, string> = { opus: 'claude-opus-5.5', sonnet: 'claude-sonnet-5.5', haiku: 'claude-haiku-5.5', fable: 'claude-fable-5.2' };
const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'NotebookRead', 'TodoWrite']);

export function fromClaudeSubagent(content: string, fallbackName: string): { content: string; notes: string[] } {
  const { meta, body } = parseFrontmatter(content);
  const notes: string[] = [];
  const name = (str(meta.name) || fallbackName).replace(/\s+/g, '-').slice(0, 32);
  const rawModel = str(meta.model);
  let model = CLAUDE_ALIAS[rawModel] ?? (rawModel && rawModel !== 'inherit' ? rawModel : '');
  if (!model) { model = 'claude-sonnet-5.5'; notes.push('原文件没有指定模型（或是 inherit），先用 claude-sonnet-5.5，可以再改'); }
  const tools = list(meta.tools);
  const access: Access = tools.length && tools.every(t => READ_ONLY_TOOLS.has(t)) ? 'read' : 'write';
  if (tools.length) notes.push(access === 'read' ? '原文件只允许只读工具，转成 access: read' : '原文件的 tools 列表没有保留（AgentChat 用群的权限档位控制工具）');
  if (meta.color) notes.push('color 已忽略');
  return {
    content: composeDef(null, { name, description: str(meta.description), models: [model], effort: '', skills: [], access, avatar: '' }, body),
    notes,
  };
}

// ---- packing & mirroring skills for remote nodes ----

const SKILL_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
const SKILL_BUNDLE_MAX_FILES = 100;
const SKILL_SKIP_DIRS = new Set(['.git', 'node_modules']);

// Pack a skill folder on the Hub into a bounded array of base64 files so a
// remote node that does not share the Hub's filesystem can mirror it locally.
export function packSkill(dir: string, maxBytes = SKILL_BUNDLE_MAX_BYTES, maxFiles = SKILL_BUNDLE_MAX_FILES): SkillFile[] | null {
  if (!existsSync(dir)) return null;
  const files: SkillFile[] = [];
  let total = 0;
  let exceeded = false;
  const walk = (cur: string, rel: string) => {
    if (exceeded) return;
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (exceeded) return;
      const full = join(cur, e.name);
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      const nextRel = rel ? `${rel}/${e.name}` : e.name;
      if (st.isDirectory()) {
        if (SKILL_SKIP_DIRS.has(e.name)) continue;
        walk(full, nextRel);
      } else if (st.isFile()) {
        if (files.length >= maxFiles || total + st.size > maxBytes) { exceeded = true; return; }
        const buf = readFileSync(full);
        if (total + buf.length > maxBytes) { exceeded = true; return; }
        total += buf.length;
        files.push({ path: nextRel, data: buf.toString('base64') });
      }
    }
  };
  walk(dir, '');
  if (exceeded || !files.length) return null;
  return files;
}

function safeSkillRelPath(raw: string): string | null {
  if (!raw || raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\0') || /^[A-Za-z]:/.test(raw)) return null;
  const norm = raw.replace(/\\/g, '/');
  const parts = norm.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || p === '.git')) return null;
  return parts.join('/');
}

// Mirror a packed skill bundle into a content-addressed cache folder on a node.
// Validates paths and total size defensively against an untrusted Hub.
export function mirrorSkillBundle(cacheRoot: string, name: string, files: SkillFile[]): string | null {
  if (!ID_RULE.test(name) || name === '.' || name === '..' || name.includes('/') || name.includes('\\')) return null;
  if (!Array.isArray(files) || !files.length || files.length > SKILL_BUNDLE_MAX_FILES) return null;
  const decoded: { rel: string; buf: Buffer }[] = [];
  const seenLower = new Set<string>();
  const maxB64 = Math.ceil(SKILL_BUNDLE_MAX_BYTES * 4 / 3) + 16;
  let totalB64 = 0;
  let total = 0;
  const hash = createHash('sha256').update(name).update('\0');
  const sorted = [...files].sort((a, b) => String(a.path).localeCompare(String(b.path)));
  for (const f of sorted) {
    if (typeof f?.path !== 'string' || typeof f?.data !== 'string') return null;
    const rel = safeSkillRelPath(f.path);
    if (!rel) return null;
    const low = rel.toLowerCase();
    if (low === '.ready' || seenLower.has(low)) return null;
    seenLower.add(low);
    // Bound raw base64 string size before decoding so oversized payloads cannot spike heap.
    totalB64 += f.data.length;
    if (f.data.length > maxB64 || totalB64 > maxB64 + SKILL_BUNDLE_MAX_FILES * 4) return null;
    const buf = Buffer.from(f.data, 'base64');
    total += buf.length;
    if (total > SKILL_BUNDLE_MAX_BYTES) return null;
    decoded.push({ rel, buf });
    hash.update(rel).update('\0').update(buf).update('\0');
  }
  const digest = hash.digest('hex').slice(0, 16);
  const target = resolve(cacheRoot, `${name}-${digest}`);
  const rootAbs = resolve(cacheRoot);
  if (!target.startsWith(rootAbs + '/') && !target.startsWith(rootAbs + '\\')) return null;
  if (existsSync(join(target, '.ready'))) return target;

  mkdirSync(rootAbs, { recursive: true });
  const tmp = `${target}.tmp-${randomUUID().slice(0, 8)}`;
  try {
    mkdirSync(tmp, { recursive: true });
    for (const { rel, buf } of decoded) {
      const dest = join(tmp, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, buf);
    }
    writeFileSync(join(tmp, '.ready'), '');
    try {
      renameSync(tmp, target);
    } catch {
      // Another turn on this node may have finished writing the exact same hash.
      if (!existsSync(join(target, '.ready'))) {
        cpSync(tmp, target, { recursive: true, force: true });
      }
      rmSync(tmp, { recursive: true, force: true });
    }
    return target;
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return null;
  }
}
