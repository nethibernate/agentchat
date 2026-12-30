import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { FILE_LIMITS, SAFE_IMAGE_MIMES, type BranchOp, type Group, type GroupDoc, type Member, type PermissionTier, type Runtime, type SkillInfo, type WorktreeInfo } from '@agentchat/shared';
import type { AgentAdapter, ApprovalRequest, GroupTool, TurnImage } from '../agents/adapter.ts';
import { ModelCatalog } from '../agents/catalog.ts';
import type { BranchQuery, DiffQuery, MirroredFiles, PermitHooks, PreparedTurn, RunSpec, SkillBundle, SkillFile, TurnDirSpec, TurnFileRef } from '../agents/host.ts';
import { ID_RULE, mirrorSkillBundle, packSkill, parseFrontmatter, type NodeDefsSnapshot } from '../agents/library.ts';
import { safeBranch, safeRemote } from '../git/worktree.ts';
import { LocalHost } from '../agents/local-host.ts';
import type { GroupToolServer } from '../agents/mcp-http.ts';
import { clampTier } from '../agents/permissions.ts';
import type { SavedWorktree, WorktreeRecords, WorktreeSave } from '../agents/workspace.ts';
import { insideAny } from '../agents/commands.ts';
import type { Triage, TriageInput } from '../agents/triage.ts';
import { checkDir } from '../store.ts';
import { rmDirWritable, rmFileWritable } from '../file-routes.ts';
import { NODE_PROTOCOL, Peer } from './peer.ts';
import type { ToolSpec } from './remote-host.ts';

// The node's side: this computer runs its owner's AIs for the Hub. Turns run
// here with the local CLIs and folders; the Hub keeps the chat, the policy
// and people's approvals, and runs the group tools.

export interface NodeOptions {
  adapters: Record<string, AgentAdapter>;
  dataDir: string;            // skill roots, API sessions
  worktreeRoot: string;       // where this computer keeps AI members' worktrees
  // Local folder holding this computer's own role definitions (agents/*.md) and
  // skills (skills/<name>/SKILL.md). Defaults to <dataDir>/defs (connectNode uses ~/.agentchat).
  defsDir?: string;
  // The folders this computer's owner let AIs use (kept in node.json). The
  // node checks every turn against it: the Hub cannot point it elsewhere.
  allowedDirs: () => string[];
  // Local permission ceiling enforced on this computer (default 'full'):
  // a compromised Hub cannot escalate past this tier, and outside-allowedDirs
  // access is always denied regardless of tier.
  ceiling?: () => PermissionTier;
  mcp?: GroupToolServer;       // group tools for ACP agents, served on this computer
  catalog?: ModelCatalog;      // tests pass one with fake detection; daemon shares one across Hubs
  triage?: () => Triage | null; // runs listening-in triage locally when this node hosts a group's owner
  // Optional direct binary download from Hub (connectNode uses HTTP Bearer stream;
  // when omitted, falls back to bounded chunked RPC over the node Peer).
  fetchFile?: (groupId: string, fileId: string, destTmpPath: string) => Promise<void>;
}

// Worktree records for the members this node runs: a copy sent with each
// turn, saves reported back to the Hub.
class NodeRecords implements WorktreeRecords {
  private trees = new Map<string, SavedWorktree & { groupId: string }>();
  constructor(private report: (w: WorktreeSave) => void) {}
  private key = (memberId: string, repo: string) => `${memberId}\n${repo}`;

  seed(groupId: string, list: SavedWorktree[]) {
    for (const w of list) this.trees.set(this.key(w.memberId, w.repo), { ...w, groupId });
  }

  getWorktree(memberId: string, repo: string): SavedWorktree | null {
    const w = this.trees.get(this.key(memberId, repo));
    return w ? { ...w } : null;
  }

  saveWorktree(w: WorktreeSave): void {
    const cur = this.trees.get(this.key(w.memberId, w.repo));
    const next = {
      ...(cur ?? { state: 'clean', note: '', mergeTarget: 'main', conflictFiles: [], lastMergeSha: null, lastMergeAt: null, lastMergeFiles: 0 }),
      ...Object.fromEntries(Object.entries(w).filter(([, v]) => v !== undefined)),
    } as SavedWorktree & { groupId: string };
    this.trees.set(this.key(w.memberId, w.repo), next);
    this.report(w);
  }

  listWorktrees(groupId: string): WorktreeInfo[] {
    return [...this.trees.values()].filter(w => w.groupId === groupId);
  }
}

interface Live { turn: PreparedTurn; abort: AbortController; memberId: string; filesDir?: string; running: boolean; released: boolean }

function releaseOnce(l: Live): void {
  if (l.released) return;
  l.released = true;
  l.turn.release();
}

const branchName = z.string().max(200).refine(safeBranch, '分支名不对');
const remoteName = z.string().max(64).refine(safeRemote, '远程名不对');
const branchQueries = z.array(z.object({ memberId: z.string(), repo: z.string().min(1), branch: branchName, base: z.string().max(200) })).max(100);
const branchOpSchema = z.union([
  z.object({ op: z.literal('checkout'), to: branchName }),
  z.object({ op: z.literal('merge'), into: branchName }),
  z.object({ op: z.literal('push'), remote: remoteName.optional(), base: branchName.optional() }),
]);
const shaSchema = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/, '提交哈希不对');
const diffQuerySchema = z.object({
  memberId: z.string().min(1),
  repo: z.string().min(1).max(4096),
  base: shaSchema,
  tip: shaSchema,
  path: z.string().min(1).max(4096),
  maxChars: z.number().int().min(1).max(1_000_000),
});
const triageInputSchema = z.object({
  groupName: z.string().max(200),
  ownerName: z.string().max(100),
  people: z.array(z.string().max(100)).max(100),
  agents: z.array(z.object({ name: z.string().max(100), about: z.string().max(500) })).max(50),
  tasks: z.array(z.string().max(300)).max(100),
  earlier: z.array(z.object({ sender: z.string().max(100), ai: z.boolean(), body: z.string().max(2000) })).max(30),
  fresh: z.array(z.object({ sender: z.string().max(100), body: z.string().max(4000) })).min(1).max(100),
});

export class NodeAgent {
  private host: LocalHost;
  private records: NodeRecords;
  private turns = new Map<string, Live>();
  private compacts = new Map<string, AbortController>();
  private triages = new Map<string, AbortController>();
  private peer: Peer | null = null;
  private models: ModelCatalog | null = null;
  private unsubCatalog: (() => void) | null = null;
  private defsDir: string;

  constructor(private opts: NodeOptions) {
    this.defsDir = resolve(opts.defsDir ?? join(opts.dataDir, 'defs'));
    this.records = new NodeRecords(save => this.peer?.notify('worktree.save', { save }));
    const userDataDir = process.env.AGENTCHAT_USER_DATA ? resolve(process.env.AGENTCHAT_USER_DATA) : null;
    const protectedPaths = [
      join(opts.dataDir, 'node.json'),
      join(opts.dataDir, 'api-sessions'),
      join(opts.dataDir, 'updates'),
      join(opts.dataDir, 'updater.json'),
      ...(userDataDir ? [
        join(userDataDir, 'updates'),
        join(userDataDir, 'updater.json'),
        join(userDataDir, 'nodes'),
        join(userDataDir, 'spaces.json'),
      ] : []),
    ];
    this.host = new LocalHost(this.records, opts.adapters, opts.dataDir, {
      worktreeRoot: opts.worktreeRoot, mcp: opts.mcp, restrictOutside: true, protectedPaths,
    });
    if (opts.catalog) this.bindCatalog(opts.catalog);
  }

  private bindCatalog(c: ModelCatalog): ModelCatalog {
    if (this.models === c) return c;
    this.unsubCatalog?.();
    this.models = c;
    this.unsubCatalog = c.onChange(snap => {
      this.peer?.notify('models.updated', snap);
    });
    return c;
  }

  private ensureCatalog(): ModelCatalog {
    return this.models ?? this.bindCatalog(
      this.opts.catalog ?? new ModelCatalog({ detect: true, apiConfigFile: join(this.opts.dataDir, 'api-models.json') }),
    );
  }

  dispose(): void {
    this.unsubCatalog?.();
    this.unsubCatalog = null;
  }

  kinds(): string[] {
    return this.host.kinds();
  }

  compactKinds(): string[] {
    return this.host.compactKinds();
  }

  // Serve the Hub over one connection; returns once said hello.
  async attach(peer: Peer, name?: string): Promise<{ nodeId: string; name: string; user: string }> {
    this.peer = peer;
    peer.onClose(() => {
      for (const l of this.turns.values()) {
        l.abort.abort();
        // If turn.run is not active, release now; otherwise turn.run's finally
        // releases once the aborted stream exits so worktree/MCP locks never leak.
        if (!l.running) releaseOnce(l);
      }
      for (const a of this.compacts.values()) a.abort();
      for (const a of this.triages.values()) a.abort();
      this.turns.clear();
      this.compacts.clear();
      this.triages.clear();
      if (this.peer === peer) this.peer = null;
    });
    this.serve(peer);
    const hello = await peer.request<{ nodeId: string; name: string; user: string }>('hello', { protocol: NODE_PROTOCOL, kinds: this.kinds(), compactKinds: this.compactKinds(), name });
    if (this.models) {
      const snap = this.models.snapshot();
      // Only push immediately when real detection has finished or a runtime is already available;
      // pushing pre-probe placeholder snapshots would short-circuit Hub's ensureModels().
      if (snap.checkedAt || snap.runtimes.some(r => r.available)) {
        peer.notify('models.updated', snap);
      }
    }
    return hello;
  }

  // A folder must be one the owner allowed on this computer (or inside one).
  private allowed(path: string): void {
    const list = this.opts.allowedDirs();
    if (!insideAny(path, list)) {
      throw new Error(`这台电脑没有允许使用 ${path}。在这台电脑上运行 agentchat-node allow "${path}" 后再试`);
    }
  }

  private safeId(v: unknown): v is string {
    return typeof v === 'string' && ID_RULE.test(v) && v !== '.' && v !== '..' && !v.includes('/') && !v.includes('\\');
  }

  private defFile(id: string): string {
    if (!this.safeId(id)) throw new Error('文件名只能用字母、数字、中文、- _ .');
    return join(this.defsDir, 'agents', `${id}.md`);
  }

  private assertDefsWritable(): void {
    if (this.opts.ceiling?.() === 'readonly') {
      throw new Error('这台电脑的节点上限是只读模式，不允许远端修改本机角色或技能');
    }
  }

  private isRegularNoSymlink(path: string, kind: 'file' | 'dir'): boolean {
    try {
      const st = lstatSync(path);
      if (st.isSymbolicLink()) return false;
      return kind === 'file' ? st.isFile() : st.isDirectory();
    } catch {
      return false;
    }
  }

  private findLocalSkillDir(name: string): string | null {
    const skillsDir = join(this.defsDir, 'skills');
    if (!this.isRegularNoSymlink(skillsDir, 'dir')) return null;
    if (this.safeId(name)) {
      const direct = join(skillsDir, name);
      if (this.isRegularNoSymlink(direct, 'dir') && this.isRegularNoSymlink(join(direct, 'SKILL.md'), 'file')) {
        return direct;
      }
    }
    const entries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 100);
    for (const e of entries) {
      if (!this.safeId(e.name) || e.isSymbolicLink() || !e.isDirectory()) continue;
      const dir = join(skillsDir, e.name);
      const file = join(dir, 'SKILL.md');
      if (!this.isRegularNoSymlink(file, 'file')) continue;
      try {
        const { meta } = parseFrontmatter(readFileSync(file, 'utf8'));
        const declared = (typeof meta.name === 'string' && meta.name.trim()) || e.name;
        if (declared === name) return dir;
      } catch { /* skip unreadable skill */ }
    }
    return null;
  }

  private listLocalDefs(): NodeDefsSnapshot {
    const agentsDir = join(this.defsDir, 'agents');
    const agents: NodeDefsSnapshot['agents'] = [];
    if (this.isRegularNoSymlink(agentsDir, 'dir')) {
      const files = readdirSync(agentsDir).filter(f => f.endsWith('.md')).sort().slice(0, 200);
      for (const f of files) {
        const full = join(agentsDir, f);
        try {
          const st = lstatSync(full);
          if (st.isSymbolicLink() || !st.isFile() || st.size > 200_000) continue;
          const id = basename(f, '.md');
          if (!this.safeId(id)) continue;
          agents.push({ id, content: readFileSync(full, 'utf8') });
        } catch { /* skip unreadable file */ }
      }
    }
    const skillsDir = join(this.defsDir, 'skills');
    const skills: NodeDefsSnapshot['skills'] = [];
    if (this.isRegularNoSymlink(skillsDir, 'dir')) {
      const entries = readdirSync(skillsDir, { withFileTypes: true }).filter(e => !e.isSymbolicLink() && e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name)).slice(0, 100);
      for (const e of entries) {
        if (!this.safeId(e.name)) continue;
        const dir = join(skillsDir, e.name);
        const file = join(dir, 'SKILL.md');
        if (!this.isRegularNoSymlink(file, 'file')) continue;
        try {
          const { meta, problems } = parseFrontmatter(readFileSync(file, 'utf8'));
          const name = (typeof meta.name === 'string' && meta.name.trim()) || e.name;
          const desc = typeof meta.description === 'string' ? meta.description.trim() : '';
          skills.push({
            name, dir: '', description: desc,
            problems: [...problems, ...(desc ? [] : ['SKILL.md 缺少 description'])],
          });
        } catch { /* skip unreadable skill */ }
      }
    }
    return { dir: this.defsDir, agents, skills };
  }

  private writeLocalSkill(name: string, files: SkillFile[]): void {
    if (!this.safeId(name)) throw new Error('技能名只能用字母、数字、中文、- _ .');
    if (!Array.isArray(files) || !files.length || files.length > 100) throw new Error('技能文件数量无效');
    const maxBytes = 2 * 1024 * 1024;
    const maxB64 = Math.ceil((maxBytes * 4) / 3) + 16;
    const decoded: { rel: string; buf: Buffer }[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const f of files) {
      if (typeof f?.path !== 'string' || typeof f?.data !== 'string') throw new Error('技能文件格式无效');
      const rel = f.path.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!rel || rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').some(p => !p || p === '.' || p === '..')) {
        throw new Error(`技能文件路径非法：${f.path}`);
      }
      const key = rel.toLowerCase();
      if (key === '.ready' || seen.has(key)) throw new Error(`技能文件路径重复或非法：${rel}`);
      seen.add(key);
      if (f.data.length > maxB64) throw new Error('技能体积超过 2 MB 上限');
      const buf = Buffer.from(f.data, 'base64');
      total += buf.length;
      if (total > maxBytes) throw new Error('技能体积超过 2 MB 上限');
      decoded.push({ rel, buf });
    }
    if (!decoded.some(d => d.rel === 'SKILL.md')) throw new Error('技能缺少 SKILL.md');
    const base = resolve(join(this.defsDir, 'skills', name));
    rmSync(base, { recursive: true, force: true });
    mkdirSync(base, { recursive: true });
    for (const { rel, buf } of decoded) {
      const target = resolve(join(base, rel));
      if (!target.startsWith(base + '\\') && !target.startsWith(base + '/')) throw new Error('技能路径越界');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, buf);
    }
  }

  private checkTrees(trees: WorktreeInfo[] | undefined): WorktreeInfo[] {
    const list = Array.isArray(trees) ? trees : [];
    for (const t of list) {
      this.allowed(t.repo);
      if (!insideAny(t.path, [this.opts.worktreeRoot])) {
        throw new Error(`工作副本路径不在本机 worktree 目录内：${t.path}`);
      }
    }
    return list;
  }

  private hashFile(path: string): Promise<string> {
    return new Promise((res, rej) => {
      const h = createHash('sha256');
      const rs = createReadStream(path);
      rs.on('error', rej);
      rs.on('data', chunk => h.update(chunk));
      rs.on('end', () => res(h.digest('hex')));
    });
  }

  private async downloadFileToTmp(peer: Peer, turnId: string, groupId: string, f: TurnFileRef, tmpPath: string): Promise<void> {
    if (this.opts.fetchFile) {
      await this.opts.fetchFile(groupId, f.id, tmpPath);
      return;
    }
    const ws = createWriteStream(tmpPath);
    let offset = 0;
    try {
      while (true) {
        const res = await peer.request<{ data: string; eof: boolean }>('turn.fileChunk', {
          turnId, fileId: f.id, offset, length: 512 * 1024,
        });
        const buf = res.data ? Buffer.from(res.data, 'base64') : Buffer.alloc(0);
        if (buf.length) {
          offset += buf.length;
          if (offset > FILE_LIMITS.maxBytes) throw new Error('文件超过体积上限');
          if (!ws.write(buf)) await new Promise<void>(r => ws.once('drain', r));
        }
        if (res.eof || !buf.length) break;
      }
      await new Promise<void>((res, rej) => { ws.on('error', rej); ws.on('finish', res); ws.end(); });
    } catch (err) {
      ws.destroy();
      try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
      throw err;
    }
  }

  // Mirror committed Hub chat attachments to `<dataDir>/group-files/<groupId>/`
  // with sha256 cache verification (zero re-download on subsequent turns),
  // locking files read-only (0o444) and cleaning up when all files are deleted.
  private async syncTurnFiles(peer: Peer, turnId: string, groupId: string, rawFiles: TurnFileRef[]): Promise<MirroredFiles | undefined> {
    const dir = join(this.opts.dataDir, 'group-files', groupId);
    if (!rawFiles.length) {
      rmDirWritable(dir);
      return undefined;
    }
    mkdirSync(dir, { recursive: true });
    const paths: Record<string, string> = {};
    const failed: string[] = [];
    const keep = new Set<string>();
    const hex64 = /^[0-9a-f]{64}$/i;
    const safeDisk = (v: string) => !!v && v.length <= 160 && v !== '.' && v !== '..' && !/[\\/\x00-\x1f]/.test(v);
    // Sync required (current-turn history) files first, then newest older files up to a per-turn download cap.
    const ordered = [...rawFiles].sort((a, b) => Number(!!b.required) - Number(!!a.required));
    let downloadedThisTurn = 0;
    const nonRequiredCap = 50 * 1024 * 1024;
    for (const f of ordered) {
      if (!f || !this.safeId(f.id) || !safeDisk(f.diskName) || !hex64.test(String(f.sha256 ?? ''))) {
        if (f?.required) failed.push(String(f?.name ?? f?.id ?? 'file'));
        continue;
      }
      if (!Number.isFinite(f.size) || f.size < 0 || f.size > FILE_LIMITS.maxBytes) {
        if (f.required) failed.push(f.name);
        continue;
      }
      const dest = join(dir, f.diskName);
      if (relative(dir, dest).startsWith('..')) { if (f.required) failed.push(f.name); continue; }
      const metaFile = join(dir, `.sha_${f.id}`);
      keep.add(dest);
      keep.add(metaFile);

      let cached = false;
      try {
        if (existsSync(dest) && existsSync(metaFile)) {
          const st = lstatSync(dest);
          if (!st.isSymbolicLink() && st.isFile() && st.size === f.size && readFileSync(metaFile, 'utf8').trim() === f.sha256) {
            if ((st.mode & 0o222) !== 0) {
              if (await this.hashFile(dest) === f.sha256) {
                try { chmodSync(dest, 0o444); } catch { /* ignore */ }
                cached = true;
              }
            } else {
              cached = true;
            }
          }
        }
      } catch { /* re-download */ }
      if (cached) { paths[f.id] = dest; continue; }

      if (!f.required && downloadedThisTurn + f.size > nonRequiredCap) continue;
      const tmp = join(dir, `.tmp_${randomUUID()}`);
      try {
        await this.downloadFileToTmp(peer, turnId, groupId, f, tmp);
        const st = statSync(tmp);
        if (st.size > FILE_LIMITS.maxBytes || await this.hashFile(tmp) !== f.sha256) {
          throw new Error('文件校验失败');
        }
        rmFileWritable(dest);
        renameSync(tmp, dest);
        try { chmodSync(dest, 0o444); } catch { /* ignore */ }
        writeFileSync(metaFile, f.sha256);
        downloadedThisTurn += st.size;
        paths[f.id] = dest;
      } catch {
        rmFileWritable(tmp);
        if (f.required) failed.push(f.name);
      }
    }
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.name.startsWith('.tmp_')) continue;
        const p = join(dir, e.name);
        if (!keep.has(p)) {
          if (e.isDirectory()) rmDirWritable(p);
          else rmFileWritable(p);
        }
      }
    } catch { /* ignore */ }
    if (!Object.keys(paths).length) rmDirWritable(dir);
    return Object.keys(paths).length || failed.length
      ? { dir, paths, ...(failed.length ? { failed } : {}) }
      : undefined;
  }

  private live(p: { turnId?: unknown }): Live {
    const l = typeof p.turnId === 'string' ? this.turns.get(p.turnId) : undefined;
    if (!l) throw new Error('没有这一轮');
    return l;
  }

  private serve(peer: Peer) {
    peer
      // The models this computer can run. Detected here, asked by the Hub only
      // when someone picks a model for a role — the Hub does not keep the list.
      // Slow runtimes (e.g. Antigravity) also push live updates via `models.updated`.
      .handle('models.list', async (p?: { refresh?: unknown }) => {
        const c = this.ensureCatalog();
        const refresh = !!p?.refresh;
        // Detection can take a while; answer with what is known rather than hang,
        // and let `models.updated` push the rest as slower probes complete.
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, refresh ? 15_000 : 8_000);
          t.unref?.();
          const job = refresh ? c.refresh().catch(() => {}) : c.refreshIfStale();
          void job.finally(() => { clearTimeout(t); resolve(); });
        });
        return c.snapshot();
      })
      // Listening triage for a group whose owner AI runs on this node: runs with
      // this computer's own triage model preference and CLI/API login.
      .handle('triage.run', async (p: { triageId?: unknown; input?: unknown }) => {
        const triageId = typeof p?.triageId === 'string' && p.triageId.length <= 128 ? p.triageId : '';
        const input = triageInputSchema.parse(p?.input) as TriageInput;
        const fn = this.opts.triage?.() ?? null;
        if (!fn) return { join: true, reason: '', costUsd: 0 };
        const abort = new AbortController();
        if (triageId) this.triages.set(triageId, abort);
        try {
          return await fn(input, abort.signal);
        } finally {
          if (triageId && this.triages.get(triageId) === abort) this.triages.delete(triageId);
        }
      })
      .handle('triage.abort', (p: { triageId?: unknown }) => {
        if (typeof p?.triageId === 'string') this.triages.get(p.triageId)?.abort();
      })
      // The folders of a new "my AI" are checked where they are: on this computer.
      .handle('dirs.check', (p: { paths: string[] }) => (p.paths ?? []).map(x => {
        const d = checkDir(String(x));
        this.allowed(d.path);
        return d;
      }))
      .handle('turn.prepare', async (p: {
        turnId: string; group: Group; me: Member; dirs: TurnDirSpec[]; runtime: Runtime; readOnly: boolean;
        skills: SkillInfo[]; skillBundles?: SkillBundle[]; trees: SavedWorktree[]; docs?: GroupDoc[]; files?: TurnFileRef[];
      }) => {
        if (this.turns.has(p.turnId)) throw new Error('这一轮已经开始了');
        if (!this.safeId(p.group?.id)) throw new Error('群组标识无效');
        for (const d of p.dirs ?? []) this.allowed(d.path);
        this.records.seed(p.group.id, p.trees ?? []);
        const turnId = p.turnId;
        let ask = 0;
        const permits: PermitHooks = {
          policy: async () => {
            const p = await peer.request<{ tier: PermissionTier; rules: string[] }>('turn.policy', { turnId });
            const localCeiling = this.opts.ceiling?.() ?? 'full';
            return { tier: clampTier(p.tier, localCeiling), rules: Array.isArray(p.rules) ? p.rules : [] };
          },
          audit: entry => peer.request('turn.audit', { turnId, entry }),
          ask: (req, detail, reason, kind, rule, auditId) => {
            const askId = String(++ask);
            const onAbort = () => peer.notify('turn.askAbort', { turnId, askId });
            req.signal.addEventListener('abort', onAbort, { once: true });
            return peer.request<{ allow: boolean; message?: string }>('turn.ask', {
              turnId, askId, req: { tool: req.tool, input: req.input, blockedPath: req.blockedPath }, detail, reason, kind, rule, auditId,
            }).catch(e => ({ allow: false, message: String((e as Error).message) }))
              .finally(() => req.signal.removeEventListener('abort', onAbort));
          },
        };
        // Skills: check this node's own defsDir/skills first, then trusted
        // allowedDirs, otherwise mirror packed bundles into skill-cache.
        const allowedDirs = this.opts.allowedDirs();
        const bundles = new Map((p.skillBundles ?? []).map(b => [b.name, b]));
        const cacheRoot = join(this.opts.dataDir, 'skill-cache');
        const requestedSkills = Array.isArray(p.skills) ? p.skills.slice(0, 32) : [];
        const skills: SkillInfo[] = [];
        for (const s of requestedSkills) {
          if (typeof s?.name !== 'string' || !s.name.trim()) continue;
          const ownSkillDir = this.findLocalSkillDir(s.name);
          if (ownSkillDir) { skills.push({ ...s, dir: ownSkillDir }); continue; }
          if (!this.safeId(s.name)) continue;
          if (typeof s?.dir === 'string' && s.dir && insideAny(s.dir, allowedDirs) && existsSync(s.dir)) { skills.push(s); continue; }
          const bundle = bundles.get(s.name);
          const mirrored = bundle ? mirrorSkillBundle(cacheRoot, s.name, bundle.files) : null;
          if (mirrored) skills.push({ ...s, dir: mirrored });
        }
        const incomingFiles = Array.isArray(p.files) ? p.files.slice(0, 500) : [];
        const mirroredFiles = (incomingFiles.length || existsSync(join(this.opts.dataDir, 'group-files', p.group.id)))
          ? await this.syncTurnFiles(peer, turnId, p.group.id, incomingFiles)
          : undefined;
        const turn = await this.host.prepare({
          group: p.group, me: p.me, dirs: p.dirs, runtime: p.runtime, readOnly: !!p.readOnly, skills, permits,
          docs: Array.isArray(p.docs) ? p.docs : [],
          mirroredFiles,
        });
        if (peer.closed) {
          turn.release();
          throw new Error('连接已断开');
        }
        this.turns.set(turnId, { turn, abort: new AbortController(), memberId: p.me.id, filesDir: mirroredFiles?.dir, running: false, released: false });
        const missing = requestedSkills.length - skills.length;
        return { ...turn.dirs, skills, warnings: [...turn.dirs.warnings, ...(missing ? [`${missing} 个技能的文件夹不在这台电脑上，这一轮没有加载`] : [])] };
      })
      .handle('turn.approve', (p: { turnId: string; req: Omit<ApprovalRequest, 'signal'> }) =>
        this.live(p).turn.approve({ ...p.req, signal: this.live(p).abort.signal }))
      .handle('turn.lark', (p: { turnId: string; args: string[] }) => {
        const l = this.live(p);
        if (!l.turn.runLark) throw new Error('这台电脑上没有 lark-cli');
        const args = z.array(z.string().max(4000)).min(1).max(80).parse(p.args);
        return l.turn.runLark(args, l.abort.signal);
      })
      .handle('turn.run', async (p: { turnId: string; spec: Omit<RunSpec, 'signal' | 'tools'>; tools: ToolSpec[] }) => {
        const l = this.live(p);
        l.running = true;
        const tools: GroupTool[] = (p.tools ?? []).map(t => ({
          name: t.name, description: t.description,
          shape: (z.fromJSONSchema(t.schema as Parameters<typeof z.fromJSONSchema>[0]) as z.ZodObject).shape,
          run: input => peer.request<string>('turn.tool', { turnId: p.turnId, name: t.name, input }),
        }));
        // Defense-in-depth: a remote Hub may only reference images that were
        // verified & cached inside this turn's read-only `filesDir`.
        const safeImages: TurnImage[] = [];
        if (l.filesDir && Array.isArray(p.spec?.images)) {
          for (const img of p.spec.images.slice(0, FILE_LIMITS.maxImagesPerTurn)) {
            if (!img || typeof img.path !== 'string' || typeof img.mime !== 'string' || !SAFE_IMAGE_MIMES.has(img.mime)) continue;
            if (!insideAny(img.path, [l.filesDir])) continue;
            try {
              const st = lstatSync(img.path);
              if (st.isSymbolicLink() || !st.isFile() || st.size > FILE_LIMITS.maxImagePromptBytes) continue;
              safeImages.push({ path: img.path, mime: img.mime, name: String(img.name ?? basename(img.path)).slice(0, 200) });
            } catch { /* skip unreadable */ }
          }
        }
        try {
          for await (const event of l.turn.run({ ...p.spec, images: safeImages.length ? safeImages : undefined, signal: l.abort.signal, tools })) {
            peer.notify('turn.event', { turnId: p.turnId, event });
          }
        } catch (e) {
          peer.notify('turn.event', { turnId: p.turnId, event: { type: 'error', message: String((e as Error).message) } });
        } finally {
          l.running = false;
          if (!this.turns.has(p.turnId)) releaseOnce(l);
        }
        return null;
      })
      .handle('turn.abort', (p: { turnId: string }) => { this.turns.get(p.turnId)?.abort.abort(); })
      .handle('turn.finish', (p: { turnId: string; reply: string; tasks: string[] }) => this.live(p).turn.finish(String(p.reply ?? ''), p.tasks ?? []))
      .handle('turn.afterFailure', (p: { turnId: string }) => this.live(p).turn.afterFailure())
      .handle('turn.release', (p: { turnId: string }) => {
        const l = this.turns.get(p.turnId);
        if (!l) return;
        this.turns.delete(p.turnId);
        if (!l.running) releaseOnce(l);
      })
      .handle('compact', async (p: { memberId: string; runtime: Runtime; model: string; sessionId: string; cwd: string }) => {
        if (p.cwd) this.allowed(p.cwd);
        const abort = new AbortController();
        this.compacts.set(p.memberId, abort);
        try {
          return await this.host.compact({
            me: { id: p.memberId } as Member, runtime: p.runtime, model: p.model, sessionId: p.sessionId, cwd: p.cwd, signal: abort.signal,
          });
        } finally {
          this.compacts.delete(p.memberId);
        }
      })
      .handle('compact.abort', (p: { memberId: string }) => { this.compacts.get(p.memberId)?.abort(); })
      .handle('group.remove', (p: { groupId: string; trees: WorktreeInfo[] }) => {
        if (!this.safeId(p.groupId)) throw new Error('群组标识无效');
        return this.host.removeGroup(p.groupId, this.checkTrees(p.trees));
      })
      .handle('trees.remove', (p: { groupId: string; trees: WorktreeInfo[] }) => {
        if (!this.safeId(p.groupId)) throw new Error('群组标识无效');
        return this.host.removeTrees(p.groupId, this.checkTrees(p.trees));
      })
      .handle('trees.measure', (p: { trees: WorktreeInfo[] }) => this.host.measure(this.checkTrees(p.trees)))
      // The person's main checkout: only folders this computer allowed, and only real branch names.
      .handle('branches.state', (p: { list: BranchQuery[] }) => {
        const list = branchQueries.parse(p.list ?? []);
        for (const q of list) this.allowed(q.repo);
        return this.host.branches(list);
      })
      .handle('branches.op', (p: { q: BranchQuery; op: BranchOp; by: string; message: string }) => {
        const q = branchQueries.element.parse(p.q);
        this.allowed(q.repo);
        const op = branchOpSchema.parse(p.op);
        if (this.opts.ceiling?.() === 'readonly') return { ok: false, note: '这台电脑的节点上限是只读模式，不允许修改主目录或推送分支' };
        return this.host.branchOp(q, op, String(p.by ?? '').slice(0, 64), String(p.message ?? '').slice(0, 2000));
      })
      .handle('diff.get', (p: DiffQuery) => {
        const q = diffQuerySchema.parse(p);
        this.allowed(q.repo);
        return this.host.fileDiff(q);
      })
      // Personal role definitions & skills live on this computer's own disk;
      // the Hub only forwards reads/writes over these bounded RPCs.
      .handle('defs.list', () => this.listLocalDefs())
      .handle('defs.read', (p: { id?: unknown }) => {
        const f = this.defFile(String(p?.id ?? ''));
        if (!this.isRegularNoSymlink(f, 'file')) throw new Error('定义文件不存在');
        return { content: readFileSync(f, 'utf8') };
      })
      .handle('defs.write', (p: { id?: unknown; content?: unknown; create?: unknown }) => {
        this.assertDefsWritable();
        const id = String(p?.id ?? '');
        const f = this.defFile(id);
        if (typeof p?.content !== 'string' || p.content.length > 200_000) throw new Error('定义内容无效或超过 200 KB');
        if (existsSync(f)) {
          if (!this.isRegularNoSymlink(f, 'file')) throw new Error('不允许写入符号链接目标');
          if (p.create) throw new Error(`这个位置已经有 ${id}.md`);
        }
        const parsed = parseFrontmatter(p.content);
        if (parsed.problems.some(x => x.includes('YAML'))) throw new Error(parsed.problems.join('；'));
        const dir = dirname(f);
        mkdirSync(dir, { recursive: true });
        if (!this.isRegularNoSymlink(dir, 'dir')) throw new Error('角色目录无效');
        writeFileSync(f, p.content.replace(/\r\n/g, '\n'));
        return { ok: true };
      })
      .handle('defs.delete', (p: { id?: unknown }) => {
        this.assertDefsWritable();
        const f = this.defFile(String(p?.id ?? ''));
        if (!this.isRegularNoSymlink(f, 'file')) throw new Error('定义文件不存在');
        rmSync(f);
        return { ok: true };
      })
      .handle('defs.writeSkill', (p: { name?: unknown; files?: SkillFile[] }) => {
        this.assertDefsWritable();
        this.writeLocalSkill(String(p?.name ?? ''), p?.files ?? []);
        return { ok: true };
      })
      .handle('defs.readSkill', (p: { name?: unknown }) => {
        const name = String(p?.name ?? '').trim();
        if (!name || name.length > 128) throw new Error('技能名无效');
        const dir = this.findLocalSkillDir(name);
        const files = dir ? packSkill(dir) : null;
        return { files: files ?? [] };
      });
  }
}
