import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { BranchOp, BranchOpResult, Catalog, GroupBranch, Member, Runtime, WorktreeInfo, WorktreeRemoval, WorktreeUsage } from '@agentchat/shared';
import type { AgentEvent, ApprovalRequest, CompactResult, GroupTool } from '../agents/adapter.ts';
import { runtimeKind } from '../agents/catalog.ts';
import type { AgentHost, BranchQuery, CompactSpec, DiffQuery, PermitHooks, PrepareRequest, PreparedTurn, RunSpec, SkillBundle, SkillFile, TurnDirInfo } from '../agents/host.ts';
import { packSkill, sanitizeSkillFiles, type NodeDefsSnapshot } from '../agents/library.ts';
import type { TreeOutcome, WorktreeSave } from '../agents/workspace.ts';
import { HttpError, type Store } from '../store.ts';
import { Peer, PeerError } from './peer.ts';

// The Hub's side of people's computers. A connected node is a Peer; turns of
// an AI that runs there are forwarded to it, and the node calls back for the
// group's policy, the audit log, people's approvals and the group tools.

export interface NodeConn {
  nodeId: string;
  userId: string;
  name: string;
  kinds: string[];             // runtime kinds the node can run
  compactKinds?: string[];     // runtime kinds that support manual compaction
  peer: Peer;
  models?: Catalog;            // its last models.list answer; the node stays the source
  defs?: NodeDefsSnapshot;     // its last defs.list answer; files live on the node's own disk
}

// One turn running on a node, as the Hub tracks it.
interface RemoteTurn {
  nodeId: string;
  memberId: string;
  groupId: string;
  permits: PermitHooks;
  tools: GroupTool[];
  events: Channel<AgentEvent>;
  asks: Map<string, AbortController>;
}

// The group tools as the node needs them: name, description, JSON Schema.
export interface ToolSpec { name: string; description: string; schema: unknown }
export const toolSpecs = (tools: GroupTool[]): ToolSpec[] =>
  tools.map(t => ({ name: t.name, description: t.description, schema: z.toJSONSchema(z.object(t.shape)) }));

export class NodeRegistry {
  private conns = new Map<string, NodeConn>();
  private turns = new Map<string, RemoteTurn>();
  // Someone's computer came online or went offline: the groups showing it update.
  onChange: (nodeId: string) => void = () => {};

  constructor(private store: Store) {
    store.nodeOnline = id => this.conns.has(id);
  }

  get(nodeId: string): NodeConn | undefined {
    return this.conns.get(nodeId);
  }

  onlineForUser(userId: string, preferredNodeId?: string | null): NodeConn | undefined {
    if (preferredNodeId) {
      const c = this.conns.get(preferredNodeId);
      return c && c.userId === userId ? c : undefined;
    }
    for (const c of this.conns.values()) {
      if (c.userId === userId) return c;
    }
    return undefined;
  }

  // What that computer can run, as it last said. Never stored: gone with the connection.
  models(nodeId: string): Catalog | undefined {
    return this.conns.get(nodeId)?.models;
  }
  setModels(nodeId: string, models: Catalog): void {
    const c = this.conns.get(nodeId);
    if (c) c.models = models;
  }
  async ensureModels(nodeId: string): Promise<Catalog | undefined> {
    const c = this.conns.get(nodeId);
    if (!c) return undefined;
    if (c.models?.models.length) return c.models;
    try {
      const data = await this.rpc<Catalog>(c, 'models.list', {}, 15_000);
      if (data && Array.isArray(data.models) && Array.isArray(data.runtimes)) {
        c.models = data;
        return c.models;
      }
    } catch { /* keep cached */ }
    return c.models;
  }

  // Personal role definitions stored on that node's local disk (never persisted on Hub).
  defs(nodeId: string): NodeDefsSnapshot | undefined {
    return this.conns.get(nodeId)?.defs;
  }

  private async rpc<T>(c: NodeConn, method: string, params: unknown = {}, timeoutMs = 10_000): Promise<T> {
    try {
      return await new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new HttpError(409, `「${c.name}」超时未响应`)), timeoutMs);
        t.unref?.();
        c.peer.request<T>(method, params).then(
          v => { clearTimeout(t); resolve(v); },
          e => { clearTimeout(t); reject(e); },
        );
      });
    } catch (e) {
      if (e instanceof HttpError) throw e;
      if (e instanceof PeerError) {
        if (/已经有/.test(e.message)) throw new HttpError(409, e.message);
        if (/不存在/.test(e.message)) throw new HttpError(404, e.message);
        if (/连接已断开/.test(e.message)) throw new HttpError(409, `「${c.name}」断开了连接`);
        throw new HttpError(400, e.message);
      }
      throw new HttpError(400, String((e as Error)?.message ?? e));
    }
  }

  async refreshDefs(nodeId: string): Promise<NodeDefsSnapshot | undefined> {
    const c = this.conns.get(nodeId);
    if (!c) return undefined;
    try {
      const data = await this.rpc<NodeDefsSnapshot>(c, 'defs.list', {}, 10_000);
      if (data && typeof data.dir === 'string' && Array.isArray(data.agents)) {
        // Strip untrusted `dir` paths reported by remote nodes so Hub code can
        // never accidentally read or pack a Hub host path supplied by a malicious node.
        const skills = Array.isArray(data.skills)
          ? data.skills
              .filter(s => s && typeof s.name === 'string' && s.name.trim())
              .slice(0, 100)
              .map(s => ({
                name: s.name.trim(),
                dir: '',
                description: typeof s.description === 'string' ? s.description : '',
                problems: Array.isArray(s.problems) ? s.problems.map(String) : [],
              }))
          : [];
        const agents = data.agents
          .filter(a => a && typeof a.id === 'string' && typeof a.content === 'string')
          .slice(0, 200);
        c.defs = { dir: data.dir, agents, skills };
        return c.defs;
      }
      return undefined;
    } catch {
      return c.defs;
    }
  }

  async readNodeDef(c: NodeConn, id: string): Promise<string> {
    const r = await this.rpc<{ content: string }>(c, 'defs.read', { id });
    return String(r?.content ?? '');
  }

  async writeNodeDef(c: NodeConn, id: string, content: string, create?: boolean): Promise<void> {
    await this.rpc(c, 'defs.write', { id, content, ...(create ? { create: true } : {}) });
    await this.refreshDefs(c.nodeId);
  }

  async deleteNodeDef(c: NodeConn, id: string): Promise<void> {
    await this.rpc(c, 'defs.delete', { id });
    await this.refreshDefs(c.nodeId);
  }

  async writeNodeSkill(c: NodeConn, name: string, files: SkillFile[]): Promise<void> {
    await this.rpc(c, 'defs.writeSkill', { name, files }, 20_000);
    await this.refreshDefs(c.nodeId);
  }

  async readNodeSkill(c: NodeConn, name: string): Promise<SkillFile[]> {
    const r = await this.rpc<{ files?: SkillFile[] }>(c, 'defs.readSkill', { name }, 15_000);
    return sanitizeSkillFiles(r?.files);
  }

  // A node connected and said hello. A second connection of the same node replaces the first.
  add(c: NodeConn): void {
    this.conns.get(c.nodeId)?.peer.close(4409, 'replaced');
    this.conns.set(c.nodeId, c);
    this.store.touchNode(c.nodeId);
    this.serve(c);
    // Ask what it can run and what personal roles live on it soon after hello.
    void c.peer.request<Catalog>('models.list').then(m => this.setModels(c.nodeId, m)).catch(() => {});
    void this.refreshDefs(c.nodeId).catch(() => {});
    c.peer.onClose(() => {
      if (this.conns.get(c.nodeId) !== c) return;
      this.conns.delete(c.nodeId);
      this.store.touchNode(c.nodeId);
      // Turns in flight there end with an error; their asks are withdrawn.
      for (const [id, t] of this.turns) {
        if (t.nodeId !== c.nodeId) continue;
        for (const a of t.asks.values()) a.abort();
        t.events.push({ type: 'error', message: `${c.name} 断开了连接` });
        t.events.end();
        this.turns.delete(id);
      }
      this.onChange(c.nodeId);
    });
    this.onChange(c.nodeId);
  }

  // Disconnect a node that was just removed (its token no longer works).
  drop(nodeId: string): void {
    this.conns.get(nodeId)?.peer.close(4401, 'removed');
  }

  startTurn(t: RemoteTurn): string {
    const id = randomUUID();
    this.turns.set(id, t);
    return id;
  }

  endTurn(id: string): void {
    const t = this.turns.get(id);
    if (!t) return;
    for (const a of t.asks.values()) a.abort();
    this.turns.delete(id);
  }

  // What a node may ask of the Hub, and only about its own turns.
  private serve(c: NodeConn) {
    const turn = (p: { turnId?: unknown }) => {
      const t = typeof p.turnId === 'string' ? this.turns.get(p.turnId) : undefined;
      if (!t || t.nodeId !== c.nodeId) throw new Error('没有这一轮');
      return t;
    };
    c.peer
      .handle('turn.event', (p: { turnId: string; event: AgentEvent }) => {
        const t = this.turns.get(p.turnId);
        if (t?.nodeId === c.nodeId && p.event && typeof p.event === 'object') t.events.push(p.event);
      })
      .handle('turn.policy', p => turn(p).permits.policy())
      .handle('turn.audit', (p: { turnId: string; entry: Parameters<PermitHooks['audit']>[0] }) => {
        const t = turn(p);
        // A node writes audit rows only for the member whose turn it runs.
        return t.permits.audit({ ...p.entry, memberId: t.memberId });
      })
      .handle('turn.ask', async (p: { turnId: string; askId: string; req: Omit<ApprovalRequest, 'signal'>; detail: string; reason: string; kind: Parameters<PermitHooks['ask']>[3]; rule: string | null; auditId: number }) => {
        const t = turn(p);
        const abort = new AbortController();
        t.asks.set(String(p.askId), abort);
        try {
          return await t.permits.ask({ ...p.req, signal: abort.signal }, String(p.detail), String(p.reason), p.kind, p.rule ?? null, Number(p.auditId));
        } finally {
          t.asks.delete(String(p.askId));
        }
      })
      .handle('turn.askAbort', (p: { turnId: string; askId: string }) => {
        this.turns.get(p.turnId)?.asks.get(String(p.askId))?.abort();
      })
      .handle('turn.tool', (p: { turnId: string; name: string; input: Record<string, unknown> }) => {
        const t = turn(p);
        const tool = t.tools.find(x => x.name === p.name);
        if (!tool) throw new Error(`没有这个工具：${p.name}`);
        const input = z.object(tool.shape).parse(p.input ?? {});
        return tool.run(input);
      })
      .handle('worktree.save', (p: { save: WorktreeSave }) => {
        const w = p.save;
        // Only records of members that run on this node.
        if (!w || this.store.nodeOfMember(w.memberId) !== c.nodeId) throw new Error('不是这台电脑上的成员');
        this.store.saveWorktree(w);
      });
  }
}

// Turns of AIs that run on someone's computer.
export class RemoteHost implements AgentHost {
  constructor(private store: Store, private nodes: NodeRegistry) {}

  private conn(me: Member): NodeConn | undefined {
    const id = this.store.nodeOfMember(me.id);
    return id ? this.nodes.get(id) : undefined;
  }

  unavailable(runtime: Runtime, me: Member): string | null {
    const nodeId = this.store.nodeOfMember(me.id);
    const node = nodeId ? this.store.nodeById(nodeId) : null;
    const c = nodeId ? this.nodes.get(nodeId) : undefined;
    if (node?.deleted) return `${me.name} 绑定的电脑「${node.name}」已被移除，它已停用。请在「我的 AI」里重新选择一台电脑或将其移出群聊。`;
    if (!c) return `${me.name} 运行在${node ? `「${node.name}」` : '它主人的电脑'}上，那台电脑现在不在线，它暂时不会回复。`;
    if (!c.kinds.includes(runtimeKind(runtime))) return `${me.name} 的运行方式（${runtime}）在「${c.name}」上不可用，它不会回复。`;
    return null;
  }

  canCompact(runtime: Runtime, me: Member): boolean {
    const c = this.conn(me);
    if (!c) return false;
    const supported = c.compactKinds ?? c.kinds.filter(k => k !== 'acp');
    return supported.includes(runtimeKind(runtime));
  }

  async prepare(req: PrepareRequest): Promise<PreparedTurn> {
    const c = this.conn(req.me);
    if (!c) throw new Error(`${req.me.name} 的电脑不在线`);
    const events = new Channel<AgentEvent>();
    const turn: RemoteTurn = { nodeId: c.nodeId, memberId: req.me.id, groupId: req.group.id, permits: req.permits, tools: [], events, asks: new Map() };
    const turnId = this.nodes.startTurn(turn);
    const peer = c.peer;
    let dirs: TurnDirInfo;
    try {
      const skillBundles: SkillBundle[] = [];
      for (const s of req.skills) {
        // Never pack a skill reported by a remote node on the Hub host filesystem:
        // those skills already live on the node itself (and trusting s.dir would allow
        // a malicious node to exfiltrate arbitrary Hub host directories).
        if (s.nodeId || !s.dir) continue;
        const files = packSkill(s.dir);
        if (files) skillBundles.push({ name: s.name, files });
      }
      dirs = await peer.request<TurnDirInfo>('turn.prepare', {
        turnId, group: req.group, me: req.me, dirs: req.dirs, runtime: req.runtime, readOnly: req.readOnly, docs: req.docs ?? [],
        // Send both Hub paths (fast hit on same machine) and packed bundles
        // so remote computers mirror skills into their local cache.
        skills: req.skills.map(s => (s.nodeId ? { ...s, dir: '' } : s)),
        skillBundles,
        trees: this.store.listWorktrees(req.group.id).filter(w => w.memberId === req.me.id)
          .map(w => this.store.getWorktree(w.memberId, w.repo)!),
      });
    } catch (e) {
      this.nodes.endTurn(turnId);
      throw e;
    }
    let trees = dirs.usesWorktrees;
    return {
      dirs,
      approve: r => peer.request('turn.approve', { turnId, req: { tool: r.tool, input: r.input, blockedPath: r.blockedPath } }),
      runLark: dirs.lark ? (args, _signal) => peer.request<string>('turn.lark', { turnId, args }) : undefined,
      run: async function* (this: void, spec: RunSpec) {
        turn.tools = spec.tools;
        const onAbort = () => peer.notify('turn.abort', { turnId });
        spec.signal.addEventListener('abort', onAbort, { once: true });
        const { signal: _s, tools, ...rest } = spec;
        peer.request('turn.run', { turnId, spec: rest, tools: toolSpecs(tools) })
          .catch(e => events.push({ type: 'error', message: String((e as Error).message) }))
          .finally(() => events.end());
        try {
          yield* events;
        } finally {
          spec.signal.removeEventListener('abort', onAbort);
        }
      },
      hasTrees: () => trees,
      finish: async (reply, tasks) => {
        const out = await peer.request<TreeOutcome[]>('turn.finish', { turnId, reply, tasks });
        trees = trees || out.length > 0;
        return out;
      },
      afterFailure: async () => { await peer.request('turn.afterFailure', { turnId }).catch(() => {}); },
      release: () => {
        peer.notify('turn.release', { turnId });
        this.nodes.endTurn(turnId);
      },
    };
  }

  async compact(spec: CompactSpec): Promise<CompactResult> {
    const c = this.conn(spec.me);
    if (!c) return { ok: false, message: `${spec.me.name} 的电脑不在线` };
    const onAbort = () => c.peer.notify('compact.abort', { memberId: spec.me.id });
    spec.signal.addEventListener('abort', onAbort, { once: true });
    try {
      return await c.peer.request<CompactResult>('compact', {
        memberId: spec.me.id, runtime: spec.runtime, model: spec.model, sessionId: spec.sessionId, cwd: spec.cwd,
      });
    } catch (e) {
      return { ok: false, message: String((e as Error).message) };
    } finally {
      spec.signal.removeEventListener('abort', onAbort);
    }
  }

  // Trees are grouped by computer; an offline one keeps its trees (and says which branches).
  async removeGroup(groupId: string, trees: WorktreeInfo[]): Promise<string[]> {
    const byNode = new Map<string, WorktreeInfo[]>();
    for (const t of trees) {
      const id = this.store.nodeOfMember(t.memberId);
      if (id) byNode.set(id, [...(byNode.get(id) ?? []), t]);
    }
    const kept: string[] = [];
    for (const [id, list] of byNode) {
      const c = this.nodes.get(id);
      if (!c) { kept.push(...list.map(t => `${t.branch}（${this.store.nodeById(id)?.name ?? '电脑'}不在线，工作副本留在那里）`)); continue; }
      kept.push(...await c.peer.request<string[]>('group.remove', { groupId, trees: list }).catch(() => list.map(t => t.branch)));
    }
    return kept;
  }

  private byNode<T extends { memberId: string }>(trees: T[]): Map<string, T[]> {
    const m = new Map<string, T[]>();
    for (const t of trees) {
      const id = this.store.nodeOfMember(t.memberId);
      if (id) m.set(id, [...(m.get(id) ?? []), t]);
    }
    return m;
  }

  // An offline computer keeps its worktrees: they are cleaned once it is back.
  async removeTrees(groupId: string, trees: WorktreeInfo[]): Promise<WorktreeRemoval[]> {
    const out: WorktreeRemoval[] = [];
    for (const [id, list] of this.byNode(trees)) {
      const c = this.nodes.get(id);
      const left = (note: string) => list.map(t => ({ memberId: t.memberId, repo: t.repo, branch: t.branch, removed: false, branchKept: true, saved: false, note }));
      if (!c) { out.push(...left(`${this.store.nodeById(id)?.name ?? '那台电脑'}不在线`)); continue; }
      out.push(...await c.peer.request<WorktreeRemoval[]>('trees.remove', { groupId, trees: list })
        .catch(e => left(String((e as Error).message))));
    }
    return out;
  }

  async measure(trees: WorktreeInfo[]): Promise<WorktreeUsage[]> {
    const out: WorktreeUsage[] = [];
    for (const [id, list] of this.byNode(trees)) {
      const c = this.nodes.get(id);
      const unknown = list.map(t => ({ memberId: t.memberId, repo: t.repo, bytes: null }));
      out.push(...(c ? await c.peer.request<WorktreeUsage[]>('trees.measure', { trees: list }).catch(() => unknown) : unknown));
    }
    return out;
  }

  async branches(list: BranchQuery[]): Promise<GroupBranch[]> {
    const out: GroupBranch[] = [];
    for (const [id, qs] of this.byNode(list)) {
      const c = this.nodes.get(id);
      const away = qs.map(q => ({ memberId: q.memberId, repo: q.repo, branch: q.branch, online: false, exists: true, current: null, dirty: 0, into: q.base, branches: [], remotes: [], ahead: 0, behind: 0 }));
      out.push(...(c ? await c.peer.request<GroupBranch[]>('branches.state', { list: qs }).catch(() => away) : away));
    }
    return out;
  }

  async branchOp(q: BranchQuery, op: BranchOp, by: string, message: string): Promise<BranchOpResult> {
    const id = this.store.nodeOfMember(q.memberId);
    const c = id ? this.nodes.get(id) : undefined;
    if (!c) return { ok: false, note: `${(id && this.store.nodeById(id)?.name) || '那台电脑'}不在线` };
    return c.peer.request<BranchOpResult>('branches.op', { q, op, by, message }).catch(e => ({ ok: false, note: String((e as Error).message) }));
  }

  async fileDiff(q: DiffQuery): Promise<{ diff: string; truncated: boolean } | null> {
    const id = this.store.nodeOfMember(q.memberId);
    const node = id ? this.store.nodeById(id) : null;
    const c = id ? this.nodes.get(id) : undefined;
    if (node?.deleted) throw new HttpError(409, `绑定的电脑「${node.name}」已被移除，无法查看代码改动`);
    if (!c) throw new HttpError(409, `${node?.name || '那台电脑'}现在不在线，暂时无法查看具体代码改动`);
    try {
      return await c.peer.request<{ diff: string; truncated: boolean } | null>('diff.get', q);
    } catch (e) {
      if (e instanceof PeerError) {
        if (/没有允许使用/.test(e.message)) throw new HttpError(403, e.message);
        if (/不支持的请求/.test(e.message)) throw new HttpError(501, '对方电脑的 AgentChat 版本较旧，暂不支持远程查看代码改动，请升级后重试');
        if (/连接已断开/.test(e.message)) throw new HttpError(409, `${c.name}已断开连接，暂时无法查看具体代码改动`);
        throw new HttpError(502, `无法从「${c.name}」读取代码改动：${e.message}`);
      }
      throw e;
    }
  }
}

// Each member to where it runs: this computer, or its owner's.
export class RoutingHost implements AgentHost {
  constructor(private store: Store, private local: AgentHost, private remote: RemoteHost) {}

  private pick(me: Member): AgentHost {
    return this.store.nodeOfMember(me.id) ? this.remote : this.local;
  }

  unavailable(runtime: Runtime, me: Member) { return this.pick(me).unavailable(runtime, me); }
  canCompact(runtime: Runtime, me: Member) { return this.pick(me).canCompact(runtime, me); }
  prepare(req: PrepareRequest) { return this.pick(req.me).prepare(req); }
  compact(spec: CompactSpec) { return this.pick(spec.me).compact(spec); }

  async removeGroup(groupId: string, trees: WorktreeInfo[]): Promise<string[]> {
    const remote = trees.filter(t => this.store.nodeOfMember(t.memberId));
    const local = trees.filter(t => !remote.includes(t));
    return [...await this.local.removeGroup(groupId, local), ...(remote.length ? await this.remote.removeGroup(groupId, remote) : [])];
  }

  private split<T extends { memberId: string }>(trees: T[]) {
    const remote = trees.filter(t => this.store.nodeOfMember(t.memberId));
    return { remote, local: trees.filter(t => !remote.includes(t)) };
  }

  async removeTrees(groupId: string, trees: WorktreeInfo[]): Promise<WorktreeRemoval[]> {
    const { local, remote } = this.split(trees);
    return [...(local.length ? await this.local.removeTrees(groupId, local) : []), ...(remote.length ? await this.remote.removeTrees(groupId, remote) : [])];
  }

  async measure(trees: WorktreeInfo[]): Promise<WorktreeUsage[]> {
    const { local, remote } = this.split(trees);
    return [...(local.length ? await this.local.measure(local) : []), ...(remote.length ? await this.remote.measure(remote) : [])];
  }

  async branches(list: BranchQuery[]): Promise<GroupBranch[]> {
    const { local, remote } = this.split(list);
    return [...(local.length ? await this.local.branches(local) : []), ...(remote.length ? await this.remote.branches(remote) : [])];
  }

  branchOp(q: BranchQuery, op: BranchOp, by: string, message: string) { return (this.store.nodeOfMember(q.memberId) ? this.remote : this.local).branchOp(q, op, by, message); }
  fileDiff(q: DiffQuery) { return (this.store.nodeOfMember(q.memberId) ? this.remote : this.local).fileDiff(q); }
}

// An async queue: push from callbacks, read with for await.
export class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiting: ((r: IteratorResult<T>) => void) | null = null;
  private done = false;

  push(v: T) {
    if (this.done) return;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: v, done: false }); } else this.items.push(v);
  }

  end() {
    this.done = true;
    if (this.waiting) { const w = this.waiting; this.waiting = null; w({ value: undefined as never, done: true }); }
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.done) return;
      const r = await new Promise<IteratorResult<T>>(res => { this.waiting = res; });
      if (r.done) return;
      yield r.value;
    }
  }
}
