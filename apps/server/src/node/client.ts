import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { BranchOp, Group, GroupDoc, Member, PermissionTier, Runtime, SkillInfo, WorktreeInfo } from '@agentchat/shared';
import type { AgentAdapter, ApprovalRequest, GroupTool } from '../agents/adapter.ts';
import { ModelCatalog } from '../agents/catalog.ts';
import type { BranchQuery, DiffQuery, PermitHooks, PreparedTurn, RunSpec, SkillBundle, TurnDirSpec } from '../agents/host.ts';
import { ID_RULE, mirrorSkillBundle } from '../agents/library.ts';
import { safeBranch, safeRemote } from '../git/worktree.ts';
import { LocalHost } from '../agents/local-host.ts';
import type { GroupToolServer } from '../agents/mcp-http.ts';
import { clampTier } from '../agents/permissions.ts';
import type { SavedWorktree, WorktreeRecords, WorktreeSave } from '../agents/workspace.ts';
import { insideAny } from '../agents/commands.ts';
import { checkDir } from '../store.ts';
import { NODE_PROTOCOL, Peer } from './peer.ts';
import type { ToolSpec } from './remote-host.ts';

// The node's side: this computer runs its owner's AIs for the Hub. Turns run
// here with the local CLIs and folders; the Hub keeps the chat, the policy
// and people's approvals, and runs the group tools.

export interface NodeOptions {
  adapters: Record<string, AgentAdapter>;
  dataDir: string;            // skill roots, API sessions
  worktreeRoot: string;       // where this computer keeps AI members' worktrees
  // The folders this computer's owner let AIs use (kept in node.json). The
  // node checks every turn against it: the Hub cannot point it elsewhere.
  allowedDirs: () => string[];
  // Local permission ceiling enforced on this computer (default 'full'):
  // a compromised Hub cannot escalate past this tier, and outside-allowedDirs
  // access is always denied regardless of tier.
  ceiling?: () => PermissionTier;
  mcp?: GroupToolServer;       // group tools for ACP agents, served on this computer
  catalog?: ModelCatalog;      // tests pass one with fake detection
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

interface Live { turn: PreparedTurn; abort: AbortController; memberId: string; running: boolean; released: boolean }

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

export class NodeAgent {
  private host: LocalHost;
  private records: NodeRecords;
  private turns = new Map<string, Live>();
  private compacts = new Map<string, AbortController>();
  private peer: Peer | null = null;
  private models: ModelCatalog | null = null;

  constructor(private opts: NodeOptions) {
    this.records = new NodeRecords(save => this.peer?.notify('worktree.save', { save }));
    this.host = new LocalHost(this.records, opts.adapters, opts.dataDir, { worktreeRoot: opts.worktreeRoot, mcp: opts.mcp, restrictOutside: true });
  }

  kinds(): string[] {
    return this.host.kinds();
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
      this.turns.clear();
      this.compacts.clear();
      if (this.peer === peer) this.peer = null;
    });
    this.serve(peer);
    return peer.request('hello', { protocol: NODE_PROTOCOL, kinds: this.kinds(), name });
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

  private live(p: { turnId?: unknown }): Live {
    const l = typeof p.turnId === 'string' ? this.turns.get(p.turnId) : undefined;
    if (!l) throw new Error('没有这一轮');
    return l;
  }

  private serve(peer: Peer) {
    peer
      // The models this computer can run. Detected here, asked by the Hub only
      // when someone picks a model for a role — the Hub does not keep the list.
      .handle('models.list', async () => {
        const c = (this.models ??= this.opts.catalog ?? new ModelCatalog({ detect: true, apiConfigFile: join(this.opts.dataDir, 'api-models.json') }));
        // Detection can take a while; answer with what is known after 8 s rather than hang.
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 8000);
          void c.refreshIfStale().finally(() => { clearTimeout(t); resolve(); });
        });
        return c.snapshot();
      })
      // The folders of a new "my AI" are checked where they are: on this computer.
      .handle('dirs.check', (p: { paths: string[] }) => (p.paths ?? []).map(x => {
        const d = checkDir(String(x));
        this.allowed(d.path);
        return d;
      }))
      .handle('turn.prepare', async (p: {
        turnId: string; group: Group; me: Member; dirs: TurnDirSpec[]; runtime: Runtime; readOnly: boolean;
        skills: SkillInfo[]; skillBundles?: SkillBundle[]; trees: SavedWorktree[]; docs?: GroupDoc[];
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
        // Skills: only trust a local Hub path when it sits inside this node's
        // allowedDirs (otherwise a compromised Hub could sneak ~/.ssh into readRoots).
        // Everything else is mirrored safely into this node's skill-cache.
        const allowedDirs = this.opts.allowedDirs();
        const bundles = new Map((p.skillBundles ?? []).map(b => [b.name, b]));
        const cacheRoot = join(this.opts.dataDir, 'skill-cache');
        const requestedSkills = Array.isArray(p.skills) ? p.skills.slice(0, 32) : [];
        const skills: SkillInfo[] = [];
        for (const s of requestedSkills) {
          if (!this.safeId(s?.name)) continue;
          if (typeof s?.dir === 'string' && insideAny(s.dir, allowedDirs) && existsSync(s.dir)) { skills.push(s); continue; }
          const bundle = bundles.get(s.name);
          const mirrored = bundle ? mirrorSkillBundle(cacheRoot, s.name, bundle.files) : null;
          if (mirrored) skills.push({ ...s, dir: mirrored });
        }
        const turn = await this.host.prepare({
          group: p.group, me: p.me, workspace: null, dirs: p.dirs, runtime: p.runtime, readOnly: !!p.readOnly, skills, permits,
          docs: Array.isArray(p.docs) ? p.docs : [],
        });
        if (peer.closed) {
          turn.release();
          throw new Error('连接已断开');
        }
        this.turns.set(turnId, { turn, abort: new AbortController(), memberId: p.me.id, running: false, released: false });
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
        try {
          for await (const event of l.turn.run({ ...p.spec, signal: l.abort.signal, tools })) {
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
            me: { id: p.memberId } as Member, runtime: p.runtime, model: p.model, sessionId: p.sessionId, workspace: null, cwd: p.cwd, signal: abort.signal,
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
      });
  }
}
