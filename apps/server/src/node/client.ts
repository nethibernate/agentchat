import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { BranchOp, Group, GroupDoc, Member, Runtime, SkillInfo, WorktreeInfo } from '@agentchat/shared';
import type { AgentAdapter, ApprovalRequest, GroupTool } from '../agents/adapter.ts';
import { ModelCatalog } from '../agents/catalog.ts';
import type { BranchQuery, PermitHooks, PreparedTurn, RunSpec, TurnDirSpec } from '../agents/host.ts';
import { safeBranch } from '../git/worktree.ts';
import { LocalHost } from '../agents/local-host.ts';
import type { GroupToolServer } from '../agents/mcp-http.ts';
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

interface Live { turn: PreparedTurn; abort: AbortController; memberId: string }

const branchName = z.string().max(200).refine(safeBranch, '分支名不对');
const branchQueries = z.array(z.object({ memberId: z.string(), repo: z.string().min(1), branch: branchName, base: z.string().max(200) })).max(100);
const branchOpSchema = z.union([
  z.object({ op: z.literal('checkout'), to: branchName }),
  z.object({ op: z.literal('merge'), into: branchName }),
]);

export class NodeAgent {
  private host: LocalHost;
  private records: NodeRecords;
  private turns = new Map<string, Live>();
  private compacts = new Map<string, AbortController>();
  private peer: Peer | null = null;
  private models: ModelCatalog | null = null;

  constructor(private opts: NodeOptions) {
    this.records = new NodeRecords(save => this.peer?.notify('worktree.save', { save }));
    this.host = new LocalHost(this.records, opts.adapters, opts.dataDir, { worktreeRoot: opts.worktreeRoot, mcp: opts.mcp });
  }

  kinds(): string[] {
    return this.host.kinds();
  }

  // Serve the Hub over one connection; returns once said hello.
  async attach(peer: Peer, name?: string): Promise<{ nodeId: string; name: string; user: string }> {
    this.peer = peer;
    peer.onClose(() => {
      for (const l of this.turns.values()) l.abort.abort();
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
        turnId: string; group: Group; me: Member; dirs: TurnDirSpec[]; runtime: Runtime; readOnly: boolean; skills: SkillInfo[]; trees: SavedWorktree[]; docs?: GroupDoc[];
      }) => {
        if (this.turns.has(p.turnId)) throw new Error('这一轮已经开始了');
        for (const d of p.dirs ?? []) this.allowed(d.path);
        this.records.seed(p.group.id, p.trees ?? []);
        const turnId = p.turnId;
        let ask = 0;
        const permits: PermitHooks = {
          policy: () => peer.request('turn.policy', { turnId }),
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
        // Skills live in folders on the Hub's computer; use those this computer has too.
        const skills = (p.skills ?? []).filter(s => existsSync(s.dir));
        const turn = await this.host.prepare({
          group: p.group, me: p.me, workspace: null, dirs: p.dirs, runtime: p.runtime, readOnly: !!p.readOnly, skills, permits,
          docs: Array.isArray(p.docs) ? p.docs : [],
        });
        this.turns.set(turnId, { turn, abort: new AbortController(), memberId: p.me.id });
        const missing = (p.skills ?? []).length - skills.length;
        return { ...turn.dirs, warnings: [...turn.dirs.warnings, ...(missing ? [`${missing} 个技能的文件夹不在这台电脑上，这一轮没有加载`] : [])] };
      })
      .handle('turn.approve', (p: { turnId: string; req: Omit<ApprovalRequest, 'signal'> }) =>
        this.live(p).turn.approve({ ...p.req, signal: this.live(p).abort.signal }))
      .handle('turn.run', async (p: { turnId: string; spec: Omit<RunSpec, 'signal' | 'tools'>; tools: ToolSpec[] }) => {
        const l = this.live(p);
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
        }
        return null;
      })
      .handle('turn.abort', (p: { turnId: string }) => { this.turns.get(p.turnId)?.abort.abort(); })
      .handle('turn.finish', (p: { turnId: string; reply: string; tasks: string[] }) => this.live(p).turn.finish(String(p.reply ?? ''), p.tasks ?? []))
      .handle('turn.afterFailure', (p: { turnId: string }) => this.live(p).turn.afterFailure())
      .handle('turn.release', (p: { turnId: string }) => {
        const l = this.turns.get(p.turnId);
        if (!l) return;
        l.turn.release();
        this.turns.delete(p.turnId);
      })
      .handle('compact', async (p: { memberId: string; runtime: Runtime; model: string; sessionId: string; cwd: string }) => {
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
      .handle('group.remove', (p: { groupId: string; trees: WorktreeInfo[] }) => this.host.removeGroup(p.groupId, p.trees ?? []))
      .handle('trees.remove', (p: { groupId: string; trees: WorktreeInfo[] }) => this.host.removeTrees(p.groupId, p.trees ?? []))
      .handle('trees.measure', (p: { trees: WorktreeInfo[] }) => this.host.measure(p.trees ?? []))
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
        return this.host.branchOp(q, op, String(p.by ?? '').slice(0, 64), String(p.message ?? '').slice(0, 2000));
      });
  }
}
