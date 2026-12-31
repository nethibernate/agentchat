import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DEF_SCOPE_LABEL, FILE_LIMITS, isReservedName, memberDescription, mentionsAll, NAME_RULE, parseExplicitMentionNames, SAFE_IMAGE_MIMES, soleAwaitingAgent, type AgentDefInfo, type AgentModel, type Catalog, type Approval, type GroupDoc, type Member, type MemberDirPlan, type MemberEdits, type MemberSpec, type Message, type OwnerPolicy, type PermissionTier, type SkillInfo, type ToolCall, type WorktreeRemoval, type WorktreeUsage, type BranchOp, type BranchOpResult, type GroupBranch } from '@agentchat/shared';
import { HttpError, type AgentRow, type DefSnapshot, type Store } from '../store.ts';
import type { Hub } from '../hub.ts';
import type { AgentAdapter, ApprovalRequest, TurnImage, UsageLimit } from './adapter.ts';
import { GROUP_TOOL_PREFIX, summarizeTool, toolLabel } from './adapter.ts';
import { groupTools, parseTextTools, READ_ONLY_TOOLS, runTextCall, TOOLS_REV, type AskSpec, type NewMemberSpec, type OwnerActions } from './group-tools.ts';
import { renderPrompt, systemAppend } from './prompt.ts';
import { repoName, type TreeOutcome } from './workspace.ts';
import { runtimeKind } from './catalog.ts';
import type { GroupToolServer } from './mcp-http.ts';
import type { AgentHost, BranchQuery, DiffQuery, PermitHooks, PermitResult, PreparedTurn, TurnFileRef } from './host.ts';
import { samePath } from '../git/worktree.ts';
import { LocalHost } from './local-host.ts';
import { CAPTAIN_DEF, catalogLookup, ID_RULE, type DefinitionLibrary, type LibraryOpts, type ModelLookup, type NodeDefsSnapshot } from './library.ts';
import { describeModel } from './model-meta.ts';
import type { Triage } from './triage.ts';
import { ListenScheduler } from './listen.ts';
import { UsageLimitTracker } from './usage-limits.ts';

// Mutable so tests can shorten the timings.
export const LIMITS = {
  historyOnJoin: 150,               // messages a newly joined agent sees on its first turn (long ones are shortened)
  historyMax: 500,                  // new messages one turn carries at most
  streamFlushMs: 250,               // how often streaming text is pushed to browsers
  streamSaveMs: 5000,               // how often a streaming reply is written to the database
  reportMinChars: 200,              // text before a later tool call this long is a report, kept in the reply (shorter is narration)
  approvalTimeoutMs: 30 * 60_000,
  unclaimedMs: 10_000,              // a reply that hands off to nobody → owner after this
  silentMs: 10 * 60_000,            // a running agent with no output for this long → owner
  remindMs: 30 * 60_000,            // an unanswered question to a person → one reminder
  watchdogMs: 30_000,
  autoRetries: 1,                   // failed turns retried automatically before the owner steps in
  maxAgents: 8,                     // AI members per group the owner may grow it to
  maxCreated: 3,                    // members the owner may create in one group
  listenDebounceMs: 2500,           // wait for people to finish typing before asking whether the owner should join
  triageTimeoutMs: 60_000,
  deleteWaitMs: 20_000,             // how long deleting a group waits for running turns to end
  usageLimitRetryMs: 30 * 60_000,   // out of usage with no reset time given: try again after this
  usageLimitMarginMs: 60_000,       // after the reported reset time, wait this much more
};

interface Running {
  abort: AbortController;
  messageId: number;
  lastEventAt: number;
  waitingApprovals: number;
  silentNotified: boolean;
  stoppedBy: 'human' | 'owner' | null;
}

// A budget of 0 means no limit.
const overBudget = (g: { budgetUsd: number; spentUsd: number }) => g.budgetUsd > 0 && g.spentUsd >= g.budgetUsd;

// The start of a tool's output for the step list: a few lines, never much.
function clipResult(text: string, lines: number): string {
  // Terminal colours (ESC[…m) mean nothing outside a terminal.
  text = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
  const all = text.replace(/\r\n/g, '\n').trim().split('\n');
  let out = all.slice(0, lines).join('\n');
  if (out.length > lines * 120) out = out.slice(0, lines * 120);
  return out.length < text.trim().length ? out + '\n…' : out;
}

const fmtAge = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1000)} 秒`);

// Step names (ToolCall.name holds the display label) of group tools that only read.
const READ_ONLY_LABELS = new Set([...READ_ONLY_TOOLS].map(n => toolLabel(GROUP_TOOL_PREFIX + n)));
const fmtClock = (t: number) => {
  const d = new Date(t);
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
};

export interface RunnerOptions {
  mcp?: GroupToolServer;                                      // group tools over MCP for ACP agents
  defs?: { library: DefinitionLibrary; models: ModelLookup }; // AI member definitions
  nodeModels?: (nodeId: string) => Catalog | undefined;        // what a computer can run, as last reported
  ensureNodeModels?: (nodeId: string) => Promise<Catalog | undefined>;
  nodeDefs?: (nodeId: string) => NodeDefsSnapshot | undefined; // role definitions stored on that node's disk
  refreshNodeDefs?: (nodeId: string) => Promise<NodeDefsSnapshot | undefined>;
  triage?: (owner: Member) => Triage | null;                  // listening in: who decides (null = the owner itself)
  worktreeRoot?: string;                                      // AI members' git worktrees; default <dataDir>/wt
  protectedPaths?: string[];                                  // AgentChat's own data: file tools may not touch it
  host?: AgentHost;                                           // where turns run; default this computer (LocalHost)
}

// Runs agent turns and decides, deterministically, who should act next.
// The owner agent makes the decisions; this class only decides when to ask it.
const TIER_ORDER: PermissionTier[] = ['readonly', 'default', 'full', 'bypass'];

export class AgentRunner {
  private running = new Map<string, Running>();   // memberId → turn in flight
  private starting = new Map<string, symbol>();   // memberIds setting up a turn (git work is async)
  private queued = new Set<string>();             // memberIds woken while busy
  private conflictTries = new Map<string, number>(); // memberId → turns that ended with conflicts left
  private host: AgentHost;
  private nodeModels: (nodeId: string) => Catalog | undefined;
  private ensureNodeModels: (nodeId: string) => Promise<Catalog | undefined>;
  private nodeDefs: (nodeId: string) => NodeDefsSnapshot | undefined;
  private refreshNodeDefs: (nodeId: string) => Promise<NodeDefsSnapshot | undefined>;
  private approvals = new Map<string, (ok: boolean, edits?: MemberEdits) => void>();
  private approvalAudit = new Map<string, number>(); // approval id → audit row
  private unclaimed = new Map<string, { timer: NodeJS.Timeout; names: Set<string> }>(); // groupId →
  private failures = new Map<string, number>();   // memberId → consecutive failed turns
  private budgetNoticed = new Set<string>();      // groupIds told they hit the budget
  private roundNoticed = new Set<string>();       // groupIds told they hit the autonomous round limit
  private capNoticed = new Set<string>();         // personal-AI members told they hit their owner's cap
  private reminded = new Map<string, number>();   // groupId → message id already reminded about
  private watchdog: NodeJS.Timeout;

  private unavailableNoticed = new Map<string, string>(); // memberId → why it was told it cannot run
  private defNoticed = new Map<string, string>();  // memberId → last definition problem reported
  private listen: ListenScheduler;
  private listening = new Map<string, string>();        // owner memberId → why its next turn is a listen-in
  private cleaning = new Set<string>();                 // members whose worktrees are being removed: turns wait
  private closing = new Set<string>();                  // members of a group being deleted: start nothing new
  private limits: UsageLimitTracker;                    // per-(computer, runtime) account cooldown tracker
  private compacting = new Map<string, AbortController>(); // memberId → compaction in progress
  private defs?: { library: DefinitionLibrary; models: ModelLookup };

  constructor(private store: Store, private hub: Hub, adapters: Record<string, AgentAdapter>, dataDir: string,
    opts: RunnerOptions = {}) {
    this.defs = opts.defs;
    this.nodeModels = opts.nodeModels ?? (() => undefined);
    this.ensureNodeModels = opts.ensureNodeModels ?? (async () => undefined);
    this.nodeDefs = opts.nodeDefs ?? (() => undefined);
    this.refreshNodeDefs = opts.refreshNodeDefs ?? (async () => undefined);
    const triage = opts.triage ?? (() => null);
    this.listen = new ListenScheduler({
      store,
      triage,
      timings: () => ({ debounceMs: LIMITS.listenDebounceMs, timeoutMs: LIMITS.triageTimeoutMs }),
      overBudget,
      wakeListening: (ownerId, reason) => this.wakeListening(ownerId, reason),
    });
    this.limits = new UsageLimitTracker({
      store,
      timings: () => ({ retryMs: LIMITS.usageLimitRetryMs, marginMs: LIMITS.usageLimitMarginMs }),
      fmtAge,
      fmtClock,
      tellAgentOwner: (gid, memberId, text) => this.tellAgentOwner(gid, memberId, text),
      countRound: gid => this.countRound(gid),
      wake: id => this.wake(id),
    });
    this.host = opts.host ?? new LocalHost(store, adapters, dataDir, {
      mcp: opts.mcp, worktreeRoot: opts.worktreeRoot ?? join(dataDir, 'wt'), protectedPaths: opts.protectedPaths,
    });
    this.watchdog = setInterval(() => this.check(), LIMITS.watchdogMs);
    this.watchdog.unref();
    store.queuedIn = gid => (this.queued.size ? store.members(gid).filter(m => this.queued.has(m.id)).map(m => m.id) : []);
  }

  // ---- members from definition files ----

  // Read the member's definition again and apply it. Returns null for members
  // added as bare models. A missing or broken file keeps the last snapshot
  // (and says so once); switching to another runtime starts a new session.
  // Directories where a member's project-level definition and skill files are looked up.
  private defDirs(me: Member): string[] {
    const dirs = this.store.memberDirs(me.id).map(d => d.path);
    if (!me.nodeId) {
      const snap = this.store.getAgent(me.id).snapshot;
      if (snap?.scope === 'project' && snap.dir && !dirs.some(p => samePath(p, snap.dir!))) {
        dirs.push(snap.dir);
      }
    }
    return dirs;
  }

  private defOpts(nodeId: string | null | undefined, userId?: string): LibraryOpts {
    const data = nodeId ? this.nodeDefs(nodeId) : undefined;
    const isolateBuiltinsFromGlobal = !!userId && !this.store.isOwnerUser(userId);
    return {
      ...(data && nodeId ? { nodeDefs: { nodeId, nodeName: '', data } } : {}),
      ...(isolateBuiltinsFromGlobal ? { isolateBuiltinsFromGlobal: true } : {}),
    };
  }

  private refreshDefinition(memberId: string, projectDirs: string[]): { snapshot: DefSnapshot; skills: SkillInfo[]; instructionsChanged: boolean } | null {
    const agent = this.store.getAgent(memberId);
    if (!agent.defId || !agent.snapshot) return null;
    const prev = agent.snapshot;
    // Created by the owner and not saved yet: it lives only in this group.
    if (prev.scope === 'group') return { snapshot: prev, skills: [], instructionsChanged: false };
    const lib = this.defs;
    // Resolve ownership consistently with ownerActions so non-owners' built-in
    // roles never inherit the Hub owner's ~/.agentchat global overrides.
    const userId = prev.userId ?? agent.agentOwnerId ?? prev.addedBy
      ?? (this.store.owner(agent.groupId)?.id === memberId ? this.store.ownerBy(agent.groupId) ?? undefined : undefined);
    // An AI on someone's computer is judged by what that computer can run, not by the Hub's list.
    const nodeId = this.store.nodeOfMember(memberId);
    const nodeCatalog = nodeId ? this.nodeModels(nodeId) : undefined;
    const opts = this.defOpts(nodeId, userId);
    if (nodeId && !nodeCatalog) return { snapshot: prev, skills: lib ? lib.library.skillsFor(prev, projectDirs, userId, opts) : [], instructionsChanged: false };
    const lookup = nodeCatalog ? catalogLookup(() => nodeCatalog) : lib?.models;
    const resolveOpts: LibraryOpts = { ...opts, ...(prev.modelPinned ? { lenientModel: true } : {}) };
    let info = lib && lookup ? lib.library.resolve(agent.defId, projectDirs, lookup, userId, resolveOpts) ?? null : null;
    // If an owner saved a personal def on Hub disk before pairing a node, fall back only for Hub owner.
    if (!info && lib && lookup && opts.nodeDefs && userId && this.store.isOwnerUser(userId)) {
      info = lib.library.resolve(agent.defId, projectDirs, lookup, userId, prev.modelPinned ? { lenientModel: true } : {}) ?? null;
    }
    const pinnedModel: AgentModel | undefined = prev.modelPinned
      ? (lookup?.get(prev.model) ?? {
          id: prev.model, model: agent.model ?? prev.model, runtime: agent.runtime ?? 'claude-code',
          provider: '', client: '', efforts: [], defaultEffort: prev.effort ?? '',
        })
      : undefined;
    const model = pinnedModel ?? (info?.model ? lookup!.get(info.model) : undefined);
    const blockingProblems = prev.modelPinned ? (info?.fileProblems ?? []) : (info?.problems ?? []);
    if (!lib || !info || blockingProblems.length || !model) {
      const why = !info ? '定义文件找不到了' : `定义文件有问题：${blockingProblems.join('；')}`;
      if (this.defNoticed.get(memberId) !== why) {
        this.defNoticed.set(memberId, why);
        this.post(agent.groupId, `⚠ ${agent.name} 的${why}，继续使用上次读到的设置（${prev.model}）。`);
      }
      return { snapshot: prev, skills: lib ? lib.library.skillsFor(prev, projectDirs, userId, opts) : [], instructionsChanged: false };
    }
    this.defNoticed.delete(memberId);
    const effectiveEffort = prev.modelPinned ? prev.effort : info.effort;
    const snapshot: DefSnapshot = {
      scope: info.scope, name: agent.name, description: info.description, access: info.access, avatar: info.avatar,
      instructions: info.instructions, skills: info.skills, model: model.id, effort: effectiveEffort,
      ...(prev.modelPinned ? { modelPinned: true } : {}),
      ...(info.scope === 'project' && info.dir ? { dir: info.dir } : {}),
      ...(info.scope === 'personal' && userId ? { userId } : {}),
      ...(prev.addedBy ? { addedBy: prev.addedBy } : {}),
    };
    if (!prev.modelPinned && model.runtime !== agent.runtime && agent.sessionId) {
      // Another program now runs this member: its old conversation cannot be
      // continued, so it starts over with the recent chat history.
      this.store.setAgentSession(memberId, null);
      this.store.resetLastSeen(memberId, 0);
      this.post(agent.groupId, `ℹ ${agent.name} 改用 ${model.id}（${model.client}），开始新的会话。`);
    }
    this.store.updateAgentDef(memberId, snapshot, model, effectiveEffort);
    return { snapshot, skills: lib.library.skillsFor(info, projectDirs, userId, opts), instructionsChanged: prev.instructions !== info.instructions };
  }

  close(): void {
    clearInterval(this.watchdog);
    for (const u of this.unclaimed.values()) clearTimeout(u.timer);
    this.unclaimed.clear();
    this.listen.close();
    for (const r of this.running.values()) r.abort.abort();
    this.limits.close();
  }

  // ---- routing: who acts after a message ----

  // Called after any finished text message is posted to a group.
  onMessage(msg: Message): void {
    if (msg.kind !== 'text' || msg.status !== 'done') return;
    const gid = msg.groupId;
    const members = this.store.members(gid);
    const sender = members.find(m => m.id === msg.senderId);
    if (!sender) return;
    // An AI's @all is an announcement: people are notified, but other AIs are
    // only woken when named explicitly (otherwise every AI would answer it).
    const addressed = sender.kind === 'agent' && mentionsAll(msg.body) ? this.store.parseMentions(gid, msg.body, false) : msg.mentions;
    const mentioned = members.filter(m => addressed.includes(m.id) && m.id !== sender.id);
    const agents = mentioned.filter(m => m.kind === 'agent');

    if (sender.kind === 'human') {
      // A person speaking resets the loop guard, clears "done", and takes over
      // any pending hand-off. No @ at all → sole awaiting AI (1-human), else owner.
      const wasDone = this.store.storedState(gid) === 'done';
      const changed = this.store.getRounds(gid) !== 0 || wasDone;
      this.store.setRounds(gid, 0);
      if (wasDone) this.store.setStoredState(gid, 'idle');
      this.budgetNoticed.delete(gid);
      this.roundNoticed.delete(gid);
      for (const m of members) this.capNoticed.delete(m.id);
      this.cancelUnclaimed(gid);
      const owner = this.store.owner(gid);
      const allHumans = members.filter(m => m.kind === 'human');
      const allAgents = members.filter(m => m.kind === 'agent');
      // With two or more people, a message that @s nobody may be meant for the
      // other people: the owner listens in (or stays out, if switched off).
      if (!msg.mentions.length && owner && allHumans.length >= 2) {
        if (this.store.getGroup(gid, '').listen) this.listen.schedule(gid, msg.id);
        if (changed) this.hub.groupChanged(gid);
        return;
      }
      // Sole-AI auto-response: no owner, only 1 AI, and at most 1 human → un-@ goes straight to it.
      const sole = !owner && allAgents.length === 1 && allHumans.length <= 1 ? allAgents[0]! : null;
      // Direct-reply auto-routing: in a 1-human group, if exactly one idle AI is
      // waiting on this human's reply, route an un-@ reply straight back to it
      // instead of detouring through the owner (or dropping it when ownerless).
      const awaiting = !msg.mentions.length && allHumans.length <= 1 && !wasDone
        ? soleAwaitingAgent({
            members,
            messages: this.store.messagesBefore(gid, msg.id, 200),
            humanMemberId: sender.id,
            groupDone: wasDone,
            busyIds: [...this.running.keys(), ...this.starting.keys(), ...this.queued],
            tasks: this.store.listTasks(gid),
          })
        : null;
      const targets = agents.length ? agents : msg.mentions.length ? [] : awaiting ? [awaiting] : owner ? [owner] : sole ? [sole] : [];
      // The owner reads everything new on its turn, listened-in messages included.
      if (owner && targets.some(t => t.id === owner.id)) this.listen.cancel(gid);
      // A person asking an AI whose account was out of usage: try again now.
      for (const a of targets) this.limits.lift(this.limits.keyFor(a.id), a.id);
      for (const a of targets) this.wake(a.id);
      if (changed && !targets.length) this.hub.groupChanged(gid);
      return;
    }

    if (agents.length) {
      if (this.countRound(gid)) for (const a of agents) this.wake(a.id);
      return;
    }
    if (mentioned.length) return;                    // asked a person: wait for them
    const owner = this.store.owner(gid);
    if (!owner || owner.id === sender.id) return;    // the owner chose to stop here
    if (this.store.storedState(gid) === 'done') return;
    this.scheduleUnclaimed(gid, msg.id, sender.name);
  }

  // A reply that names no next step: give people a moment to step in, then
  // hand it to the owner.
  private scheduleUnclaimed(gid: string, afterId: number, senderName: string): void {
    const prev = this.unclaimed.get(gid);
    if (prev) clearTimeout(prev.timer);
    const names = prev?.names ?? new Set<string>();
    names.add(senderName);
    const timer = setTimeout(() => {
      this.unclaimed.delete(gid);
      if (this.store.lastHumanMessageId(gid) > afterId) return;
      if (this.store.storedState(gid) === 'done') return;
      const owner = this.store.owner(gid);
      if (!owner || !this.countRound(gid)) return;
      this.post(gid, `⚠ ${[...names].join('、')} 交付后没有指定下一位处理者，${fmtAge(LIMITS.unclaimedMs)}内无人接手，已交给群主 ${owner.name} 判断下一步`);
      this.wake(owner.id);
    }, LIMITS.unclaimedMs);
    timer.unref?.();
    this.unclaimed.set(gid, { timer, names });
  }

  private cancelUnclaimed(gid: string): void {
    const u = this.unclaimed.get(gid);
    if (u) { clearTimeout(u.timer); this.unclaimed.delete(gid); }
  }

  // The owner's next turn is a listen-in, unless it is already due for a
  // real request (which shows it the same messages).
  private wakeListening(ownerId: string, reason: string): void {
    if (this.queued.has(ownerId) && !this.listening.has(ownerId)) return;
    this.listening.set(ownerId, reason);
    this.wake(ownerId, true);
  }

  // Count one agent-triggered turn; past the group's limit (0 = unlimited), pause and tell the creators.
  private countRound(gid: string): boolean {
    const rounds = this.store.getRounds(gid) + 1;
    this.store.setRounds(gid, rounds);
    const limit = this.store.getMaxRounds(gid);
    if (limit <= 0 || rounds <= limit) {
      this.roundNoticed.delete(gid);
      return true;
    }
    if (!this.roundNoticed.has(gid)) {
      this.roundNoticed.add(gid);
      const creators = this.store.creatorMembers(gid);
      this.post(gid, `⏸ AI 之间已连续 ${limit} 轮没有人类参与，已自动暂停。${creators.map(c => '@' + c.name).join(' ')} 发一条消息即可继续。`,
        creators.map(c => c.id));
    }
    return false;
  }

  private post(gid: string, body: string, mentions: string[] = []): Message {
    const n = this.store.systemNotice(gid, body, mentions);
    this.hub.groupChanged(gid, [n]);
    return n;
  }

  private tellCreators(gid: string, text: string): void {
    const creators = this.store.creatorMembers(gid);
    this.post(gid, `${text} ${creators.map(c => '@' + c.name).join(' ')}`.trim(), creators.map(c => c.id));
  }

  private tellAgentOwner(gid: string, memberId: string, text: string): void {
    const owners = this.store.agentOwnerMembers(gid, memberId);
    this.post(gid, `${text} ${owners.map(c => '@' + c.name).join(' ')}`.trim(), owners.map(c => c.id));
  }

  // ---- control ----

  wake(memberId: string, listen = false): void {
    if (this.closing.has(memberId)) return;
    if (!listen) this.listening.delete(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId) || this.cleaning.has(memberId)) {
      // People see that it will get to this after its current turn.
      if (!this.queued.has(memberId)) {
        this.queued.add(memberId);
        try { this.hub.groupChanged(this.store.getAgent(memberId).groupId); } catch { /* left the group */ }
      }
      return;
    }
    if (this.limits.hold(memberId)) return;
    const token = Symbol(memberId);
    this.starting.set(memberId, token);
    const settle = () => { if (this.starting.get(memberId) === token) this.starting.delete(memberId); };
    void this.turn(memberId, settle).catch(err => console.error('turn failed:', err)).finally(settle);
  }

  // A shared document got a new revision. A notice goes in the chat. When people
  // had confirmed an earlier revision, the AIs that read an older one are @-ed
  // and woken, so nobody keeps building on the old protocol.
  // For every AI member's roster: whose AI each member is, which computer it runs
  // on, and the folders (with write mode or read-only reference) it works in.
  private whereMembers(members: Member[]): Map<string, string> {
    const out = new Map<string, string>();
    const multiHost = members.some(x => x.kind === 'agent' && x.nodeId);
    const modeLabel = (d: MemberDirPlan) => d.access === 'read' ? '只读参考'
      : d.mode === 'branch' && d.branch ? `分支 ${d.branch}`
      : d.mode === 'worktree' ? 'worktree'
      : '直接';
    for (const m of members) {
      if (m.kind !== 'agent') continue;
      const dirs = m.dirs ?? this.store.memberDirs(m.id);
      const parts: string[] = [];
      if (m.agentOwnerId) {
        const who = members.find(x => x.kind === 'human' && x.userId === m.agentOwnerId)?.name ?? '不在群里的人';
        parts.push(`${who} 的 AI`);
      }
      if (m.node) parts.push(`在 ${m.node.name}${m.node.online ? '' : '，离线'}`);
      else if (multiHost) parts.push('在 Hub 主机');
      if (dirs.length) parts.push('目录 ' + dirs.map(d => `${d.path}（${modeLabel(d)}）`).join('、'));
      else parts.push('未绑目录');
      out.set(m.id, parts.join(' · '));
    }
    return out;
  }

  docChanged(groupId: string, doc: GroupDoc, by: { name: string; memberId?: string; agent: boolean }, created: boolean): void {
    const stale = doc.confirmedRev ? this.store.staleReaders(groupId, doc.path).filter(id => id !== by.memberId) : [];
    const members = this.store.members(groupId);
    const names = stale.map(id => members.find(m => m.id === id)?.name).filter(Boolean) as string[];
    const head = created ? `📄 ${by.name} 新建了资料 ${doc.path}` : `📄 ${by.name} 改了资料 ${doc.path}（v${doc.rev - 1} → v${doc.rev}）`;
    const tail = doc.confirmedRev && doc.confirmedRev < doc.rev ? `。${doc.confirmedBy} 确认的是 v${doc.confirmedRev}，需要重新确认` : '';
    const ask = names.length ? `。${names.map(n => '@' + n).join(' ')} 你们读过旧版本，请用 read_doc 看看改了什么，有影响就调整` : '';
    const n = this.store.systemNotice(groupId, `${head}${doc.note ? `：${doc.note}` : ''}${tail}${ask}`, stale);
    this.hub.groupChanged(groupId, [n]);
    if (!stale.length || (by.agent && !this.countRound(groupId))) return;
    for (const id of stale) this.wake(id);
  }

  stop(memberId: string, by: 'human' | 'owner' = 'human'): boolean {
    const r = this.running.get(memberId);
    this.queued.delete(memberId);
    this.limits.dropMember(memberId);
    const c = this.compacting.get(memberId);
    if (c) { c.abort(); return true; }
    if (!r) return false;
    r.stoppedBy = by;
    r.abort.abort();
    return true;
  }

  // Disk each worktree of the group takes (null: its computer is offline).
  treeUsage(groupId: string): Promise<WorktreeUsage[]> {
    return this.host.measure(this.store.listWorktrees(groupId));
  }

  // The group's own branch in each git folder its members merge into it.
  private branchQueries(groupId: string): BranchQuery[] {
    return this.store.members(groupId).filter(m => m.kind === 'agent').flatMap(m =>
      this.store.memberDirs(m.id).filter(d => d.isGitRepo && d.mode === 'branch' && d.branch)
        .map(d => ({ memberId: m.id, repo: d.path, branch: d.branch, base: d.base })));
  }

  groupBranches(groupId: string): Promise<GroupBranch[]> {
    return this.host.branches(this.branchQueries(groupId));
  }

  // `repo`: one of that member's folders that merges into the group branch.
  async branchOp(groupId: string, memberId: string, repo: string, op: BranchOp, by: string): Promise<BranchOpResult> {
    const q = this.branchQueries(groupId).find(x => x.memberId === memberId && (x.repo === repo || samePath(x.repo, repo)));
    if (!q) return { ok: false, note: '这个目录不在本群分支上' };
    const group = this.store.getGroup(groupId, '');
    const message = op.op === 'merge' ? `合并 ${q.branch} 到 ${op.into}\n\nAgentChat · 群聊「${group.name}」· ${by}` : '';
    return this.host.branchOp(q, op, by, message);
  }

  fileDiff(q: DiffQuery): Promise<{ diff: string; truncated: boolean } | null> {
    return this.host.fileDiff(q);
  }

  // Free the disk a group's worktrees take; the group stays. Only members not
  // in a turn are cleaned, and none starts one meanwhile. Uncommitted changes
  // are committed onto the member's branch first; a branch with unmerged
  // commits stays (its record says so) and the member's next turn checks it
  // out again. `memberIds`: limit to these members (default: everyone).
  async cleanTrees(groupId: string, memberIds?: string[], by?: string): Promise<WorktreeRemoval[]> {
    const all = this.store.listWorktrees(groupId).filter(t => !memberIds || memberIds.includes(t.memberId));
    const busy = (id: string) => this.running.has(id) || this.starting.has(id) || this.closing.has(id) || this.cleaning.has(id);
    const out: WorktreeRemoval[] = all.filter(t => busy(t.memberId))
      .map(t => ({ memberId: t.memberId, repo: t.repo, branch: t.branch, removed: false, branchKept: true, saved: false, note: '正在工作，结束后再清理' }));
    const trees = all.filter(t => !busy(t.memberId));
    const ids = [...new Set(trees.map(t => t.memberId))];
    for (const id of ids) this.cleaning.add(id);
    try {
      const done = await this.host.removeTrees(groupId, trees);
      for (const r of done) {
        if (!r.removed) continue;
        const t = trees.find(x => x.memberId === r.memberId && x.repo === r.repo)!;
        if (r.branchKept) {
          this.store.saveWorktree({ ...t, groupId, state: 'pending', conflictFiles: [],
            note: `工作副本已清理；分支 ${t.branch} 上还有没合并的改动，下一轮会重新检出` });
        } else this.store.deleteWorktree(r.memberId, r.repo);
      }
      out.push(...done);
    } finally {
      for (const id of ids) this.cleaning.delete(id);
    }
    const freed = out.filter(r => r.removed).length;
    if (freed || out.length) {
      const kept = out.filter(r => r.removed && r.branchKept).length;
      const left = out.filter(r => !r.removed).length;
      this.post(groupId, `🧹 ${by ?? '有人'}清理了 ${freed} 个工作副本${kept ? `，其中 ${kept} 个的分支有没合并的改动，已保留` : ''}${left ? `；${left} 个没清理（${[...new Set(out.filter(r => !r.removed).map(r => r.note))].join('；')}）` : ''}。`);
    }
    // Woken while being cleaned: take the turn now.
    for (const id of ids) if (this.queued.delete(id)) this.wake(id);
    return out;
  }

  // Remove one AI member from a group: refuse while busy, expire its pending
  // approvals, remove its worktrees (keeping unmerged branches), then delete the member record.
  async removeMember(groupId: string, memberId: string, actor: Member): Promise<{ notices: Message[]; keptBranches: string[] }> {
    if (this.running.has(memberId) || this.starting.has(memberId) || this.cleaning.has(memberId) || this.compacting.has(memberId)) {
      throw new HttpError(409, '这个 AI 正在工作、压缩或清理中，先停止它再移出');
    }
    this.closing.add(memberId);
    this.queued.delete(memberId);
    this.listening.delete(memberId);
    try {
      for (const card of this.store.pendingApprovalsIn(groupId)) {
        if (card.meta.approval?.memberId !== memberId) continue;
        const id = card.meta.approval.id;
        const answer = this.approvals.get(id);
        this.approvals.delete(id);
        const auditId = this.approvalAudit.get(id);
        this.approvalAudit.delete(id);
        const m = this.store.decideApproval(id, 'expired');
        if (m) {
          if (auditId) this.store.settleAudit(auditId, 'expired', null);
          this.hub.messageChanged(m);
          this.hub.notificationsRead(this.store.markNotificationsRead({ messageId: m.id }));
        }
        answer?.(false);
      }
      const trees = this.store.listWorktrees(groupId).filter(t => t.memberId === memberId);
      const removed = trees.length ? await this.host.removeTrees(groupId, trees) : [];
      const keptBranches = removed.filter(r => r.branchKept || !r.removed).map(r => `${repoName(r.repo)}：${r.branch}`);
      const notices = this.store.removeAgentMember(groupId, memberId, actor);
      return { notices, keptBranches };
    } finally {
      this.closing.delete(memberId);
      this.failures.delete(memberId);
      this.capNoticed.delete(memberId);
      this.unavailableNoticed.delete(memberId);
      this.conflictTries.delete(memberId);
      this.limits.dropMember(memberId);
    }
  }

  // Delete a group: stop its AI members, refuse what waits on a person, let
  // the turns wind down, remove the worktrees, then the group itself.
  async deleteGroup(groupId: string): Promise<{ keptBranches: string[] }> {
    const agents = this.store.members(groupId).filter(m => m.kind === 'agent').map(m => m.id);
    for (const id of agents) { this.closing.add(id); this.listening.delete(id); this.stop(id); }
    try {
      for (const card of this.store.pendingApprovalsIn(groupId)) {
        const id = card.meta.approval!.id;
        const answer = this.approvals.get(id);
        this.approvals.delete(id);
        this.approvalAudit.delete(id);
        answer?.(false);
      }
      this.cancelUnclaimed(groupId);
      this.listen.cancel(groupId, true);
      // A turn writes its last state into the group when it ends: wait for that.
      const end = Date.now() + LIMITS.deleteWaitMs;
      while (agents.some(id => this.running.has(id) || this.starting.has(id))) {
        if (Date.now() > end) throw new HttpError(409, 'AI 还在收尾，请稍后再删除');
        await new Promise(r => setTimeout(r, 50));
      }
      const keptBranches = await this.host.removeGroup(groupId, this.store.listWorktrees(groupId));
      this.store.deleteGroup(groupId);
      this.reminded.delete(groupId);
      this.budgetNoticed.delete(groupId);
      this.roundNoticed.delete(groupId);
      return { keptBranches };
    } finally {
      for (const id of agents) { this.closing.delete(id); this.queued.delete(id); this.failures.delete(id); }
      this.limits.dropGroup(groupId, agents);
    }
  }

  isRunning(memberId: string): boolean {
    return this.running.has(memberId);
  }

  isQuiet(): boolean {
    return this.running.size === 0 && this.starting.size === 0 && this.unclaimed.size === 0 && this.queued.size === 0
      && this.listen.isQuiet();
  }

  budgetChanged(gid: string): void {
    this.budgetNoticed.delete(gid);
    for (const m of this.store.members(gid)) this.capNoticed.delete(m.id);
  }

  roundsChanged(gid: string): void {
    this.roundNoticed.delete(gid);
  }

  // A person decided an approval card. `always` also adds the card's rule to
  // the group, so the same kind of operation is allowed from now on. `edits`:
  // the creator changed a new member's settings before approving.
  decide(approvalId: string, ok: boolean, by: string, always = false, byMember?: Member, edits?: MemberEdits): Message | null {
    const card = this.store.approvalMessage(approvalId);
    const rule = card?.meta.approval?.rule;
    const msg = this.store.decideApproval(approvalId, ok ? 'allowed' : 'denied', by, ok && always && !!rule);
    if (!msg) return null;
    const auditId = this.approvalAudit.get(approvalId);
    if (auditId) this.store.settleAudit(auditId, ok ? 'allowed' : 'denied', by + (ok && always && rule ? `（始终允许「${rule}」）` : ''));
    this.approvalAudit.delete(approvalId);
    this.approvals.get(approvalId)?.(ok, ok ? edits : undefined);
    this.approvals.delete(approvalId);
    this.hub.messageChanged(msg);
    const extra: Message[] = [];
    if (ok && always && rule && byMember) {
      const n = this.store.addRule(msg.groupId, rule, byMember);
      if (n) extra.push(n);
    }
    this.hub.notificationsRead(this.store.markNotificationsRead({ messageId: msg.id }));
    this.hub.groupChanged(msg.groupId, extra);
    return msg;
  }

  // The tier changed: settle pending cards the new tier no longer asks about.
  // Cards about the group's members (kind 'member') follow the owner settings
  // in 🛡, not the tier: a tier change leaves them alone.
  permissionChanged(gid: string, groupTier: PermissionTier, by: string): void {
    for (const card of this.store.pendingApprovalsIn(gid)) {
      const a = card.meta.approval!;
      if (a.kind === 'member') continue;
      // A personal AI never goes past the ceiling its owner set.
      const tier = this.tierFor(gid, a.memberId, groupTier);
      if (tier === 'full' && a.kind !== 'outside') this.decide(a.id, true, `${by}（完全授权）`);
      if (tier === 'bypass') this.decide(a.id, true, `${by}（全部放行）`);
      if (tier === 'readonly') this.decide(a.id, false, `${by}（切换为只读）`);
    }
  }

  // The tier a member works at: the group's, but never looser than the
  // ceiling configured for this AI (inherited from its computer node default or
  // overridden on join). Any AI running directly on the Hub (not a remote node)
  // that belongs to a non-owner user is clamped to 'readonly' as defense-in-depth.
  tierFor(groupId: string, memberId: string, groupTier = this.store.permission(groupId)): PermissionTier {
    const agent = this.store.getAgent(memberId);
    const ceiling = agent.ceiling ?? null;
    let tier = ceiling && TIER_ORDER.indexOf(ceiling) < TIER_ORDER.indexOf(groupTier) ? ceiling : groupTier;
    if (!this.store.nodeOfMember(memberId)) {
      const addedBy = agent.agentOwnerId ?? agent.snapshot?.addedBy ?? (this.store.owner(groupId)?.id === memberId ? this.store.ownerBy(groupId) : null);
      if (addedBy && !this.store.isOwnerUser(addedBy)) tier = 'readonly';
    }
    return tier;
  }

  // What the host needs from the group to settle a member's permission
  // requests: the policy (read live), the audit log, and people's approval.
  private permits(groupId: string, memberId: string): PermitHooks {
    return {
      policy: async () => {
        // Group-wide "always allow" rules are set by Hub creators; they apply
        // only when this AI's approvers are Hub creators (never bypassing
        // another member's personal AI or def-based group owner).
        const approvers = this.store.approversFor(groupId, memberId);
        const rules = approvers.length > 0 && approvers.every(uid => this.store.isOwnerUser(uid)) ? this.store.listRules(groupId) : [];
        return { tier: this.tierFor(groupId, memberId), rules };
      },
      audit: async e => this.store.audit(groupId, e),
      ask: (req, detail, reason, kind, rule, auditId) => this.askApproval(groupId, memberId, req, detail, reason, kind, rule, auditId),
    };
  }

  // ---- a member's session: start over, or compact ----

  resetSession(memberId: string, by: Member): Message {
    const agent = this.store.getAgent(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId)) throw new HttpError(409, `${agent.name} 正在工作，先停止它`);
    this.store.setAgentSession(memberId, null);
    this.store.resetLastSeen(memberId, 0);
    this.store.setContext(memberId, null);
    return this.store.systemNotice(agent.groupId, `${by.name} 让 ${agent.name} 重新开始会话：下一轮从最近的群消息和任务看板开始`);
  }

  async compact(memberId: string, by: Member): Promise<void> {
    const agent = this.store.getAgent(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId)) throw new HttpError(409, `${agent.name} 正在工作，等它这一轮结束`);
    if (!agent.sessionId) throw new HttpError(400, `${agent.name} 还没有会话，不需要压缩`);
    const runtime = agent.runtime ?? 'claude-code';
    if (!this.host.canCompact(runtime, this.store.getMember(agent.groupId, memberId))) throw new HttpError(400, `${agent.name} 的运行方式不支持手动压缩；可以「重开会话」`);
    const me = this.store.getMember(agent.groupId, memberId);
    const memberDirs = this.store.memberDirs(memberId);
    const cwd = memberDirs.find(d => d.access !== 'read')?.path ?? memberDirs[0]?.path ?? process.cwd();
    const before = agent.context;
    // Hold the member like a turn being set up: a wake() meanwhile queues
    // instead of resuming the same session next to the compaction.
    const token = Symbol(memberId);
    this.starting.set(memberId, token);
    const abort = new AbortController();
    this.compacting.set(memberId, abort);
    this.store.setAgentState(memberId, 'busy');
    this.hub.groupChanged(agent.groupId);
    try {
      const r = await this.host.compact({ me, runtime, model: agent.model ?? '', sessionId: agent.sessionId, cwd, signal: abort.signal });
      if (r.window) this.store.setContext(memberId, { used: r.used ?? 0, window: r.window, at: Date.now() });
      this.store.addUnlistedSpend(agent.groupId, r.costUsd ?? 0);
      const fmt = (u: { used: number; window: number } | null | undefined) => (u ? (u.window === 100 ? `${u.used}%` : `${Math.round(u.used / 1000)}k`) : '?');
      this.post(agent.groupId, abort.signal.aborted
        ? `⏹ 已停止压缩 ${agent.name} 的上下文`
        : r.ok
          ? `🗜 ${by.name} 压缩了 ${agent.name} 的上下文（${fmt(before)} → ${fmt(r.window ? { used: r.used ?? 0, window: r.window } : null)}）`
          : `⚠ 压缩 ${agent.name} 的上下文没有成功：${r.message || '未知原因'}。可以改用「重开会话」。`);
    } finally {
      this.compacting.delete(memberId);
      if (this.starting.get(memberId) === token) this.starting.delete(memberId);
      this.store.setAgentState(memberId, 'idle');
      this.hub.groupChanged(agent.groupId);
      if (this.queued.delete(memberId)) this.wake(memberId);
    }
  }

  // ---- the owner changes the group's membership (M9) ----

  private lookupFor(nodeId?: string | null): ModelLookup | undefined {
    if (!this.defs) return undefined;
    if (nodeId) {
      const nodeCatalog = this.nodeModels(nodeId);
      return nodeCatalog ? catalogLookup(() => nodeCatalog) : undefined;
    }
    return this.defs.models;
  }

  // Definitions the owner could pull in: effective, usable, not in the group yet.
  // Built-in specialist roles (server, client, planner, qa, reviewer) are invitable;
  // only the built-in captain orchestrator is excluded (picked by people).
  invitable(groupId: string, projectDirs: string[], nodeId?: string | null, userId?: string): AgentDefInfo[] {
    if (!this.defs) return [];
    const lookup = this.lookupFor(nodeId);
    if (!lookup) return [];
    const names = new Set(this.store.members(groupId).map(m => m.name));
    return this.defs.library.library(projectDirs, lookup, userId, this.defOpts(nodeId, userId)).agents
      .filter(a => !a.shadowedBy && a.id !== CAPTAIN_DEF && !a.problems.length && a.model && !names.has(a.name));
  }

  // Models the owner may create members on: marked "owner may use" and available on its host.
  ownerModels(nodeId?: string | null): AgentModel[] {
    const lookup = this.lookupFor(nodeId);
    if (!lookup) return [];
    return lookup.all().map(m => lookup.get(m.id)!).filter(m => m?.ownerUse && lookup.available(m));
  }

  private ownerActions(groupId: string, owner: Member, projectDirs: string[]): OwnerActions {
    const owners = () => this.store.agentOwnerMembers(groupId, owner.id);
    const mention = () => owners().map(c => '@' + c.name).join(' ');
    const agents = () => this.store.members(groupId).filter(m => m.kind === 'agent');
    const ownerNodeId = this.store.nodeOfMember(owner.id);
    const ownerAgent = this.store.getAgent(owner.id);
    const ownerUserId = ownerAgent.agentOwnerId ?? ownerAgent.snapshot?.addedBy ?? this.store.ownerBy(groupId)
      ?? this.store.getGroup(groupId, '').createdBy ?? undefined;
    const canRecruit = !!ownerNodeId || !ownerUserId || this.store.isOwnerUser(ownerUserId);
    // Do it now, or put a card in front of the creator and do it once approved.
    // `spec`: a new member's settings, which the creator may change on the card.
    const act = (policy: OwnerPolicy, what: string, detail: string, perform: (edits?: MemberEdits) => string, spec?: MemberSpec): string => {
      if (policy === 'deny') throw new Error(`本群不允许群主${what}。需要的话在回复里请人类处理。`);
      if (policy === 'allow') return perform();
      const run = this.running.get(owner.id);
      const card = this.store.createApproval(groupId, { memberId: owner.id, replyId: run?.messageId, tool: what, detail, reason: `群主想${what}`, kind: 'member', rule: null, ...(spec ? { spec } : {}) });
      const id = card.meta.approval!.id;
      this.hub.groupChanged(groupId, [card]);
      const timer = setTimeout(() => {
        this.approvals.delete(id);
        const m = this.store.decideApproval(id, 'expired');
        if (m) { this.hub.messageChanged(m); this.hub.groupChanged(groupId); }
      }, LIMITS.approvalTimeoutMs);
      this.approvals.set(id, (ok, edits) => {
        clearTimeout(timer);
        let note: string, icon = ok ? '✅' : '✖';
        try { note = ok ? perform(edits) : `创建者没有同意${what}。`; } catch (err) { note = `${what}没有成功：${(err as Error).message}`; icon = '⚠'; }
        // Tell the owner how it went, and let it carry on.
        this.post(groupId, `${icon} ${note}`);
        if (this.store.storedState(groupId) !== 'done' && this.countRound(groupId)) this.wake(owner.id);
      });
      return `已请创建者批准${what}。结果会发到群里，到时会叫你；在那之前先做别的。`;
    };
    // Inherit the owner's bound working dirs, computer (nodeId), human owner (addedBy),
    // and personal guardrails (ceiling, shareDiff, groupBudgetUsd).
    const join = (model: AgentModel, def: { id: string; snapshot: DefSnapshot }, notice: string): string => {
      if (agents().length >= LIMITS.maxAgents) throw new Error(`群里已经有 ${LIMITS.maxAgents} 个 AI 成员，不能再加。`);
      if (this.store.members(groupId).some(m => m.name === def.snapshot.name)) throw new Error(`群里已经有叫 ${def.snapshot.name} 的成员。`);
      const ownerDirs = this.store.memberDirs(owner.id);
      const snapshot: DefSnapshot = { ...def.snapshot, ...(ownerUserId ? { addedBy: ownerUserId } : {}) };
      const msgs = this.store.addAgents(groupId, [{
        model,
        def: { id: def.id, snapshot },
        nodeId: ownerNodeId,
        addedBy: ownerUserId ?? null,
        dirs: ownerDirs,
        ceiling: ownerAgent.ceiling ?? null,
        shareDiff: ownerAgent.shareDiff ?? !ownerNodeId,
        groupBudgetUsd: ownerAgent.groupBudgetUsd ?? 0,
      }], owner, true);
      const n = this.store.systemNotice(groupId, `${notice} ${mention()}`.trim(), owners().map(c => c.id));
      this.hub.groupChanged(groupId, [...msgs, n]);
      return `${def.snapshot.name} 已加入群聊，现在可以在回复里 @${def.snapshot.name} 分派任务。`;
    };
    return {
      invite: async (member, reason) => {
        if (!canRecruit) throw new Error('这个群主运行在服务器本机且不属于创建者，不能自行拉入新 AI；请使用你电脑节点上的群主，或由成员从「添加成员」拉入。');
        const g = this.store.getGroup(groupId, '');
        const lookup = this.lookupFor(ownerNodeId);
        const list = this.invitable(groupId, projectDirs, ownerNodeId, ownerUserId);
        const d = list.find(a => a.id === member || a.name === member.replace(/^@/, ''));
        if (!d || !lookup) throw new Error(`没有可拉入的「${member}」。可以拉入：${list.map(a => a.name).join('、') || '（没有）'}。`);
        const model = lookup.get(d.model!)!;
        const snapshot: DefSnapshot = {
          scope: d.scope, name: d.name, description: d.description, access: d.access, avatar: d.avatar,
          instructions: d.instructions, skills: d.skills, model: model.id, effort: d.effort,
          ...(d.scope === 'project' && d.dir ? { dir: d.dir } : {}),
          ...(d.scope === 'personal' && ownerUserId ? { userId: ownerUserId } : {}),
        };
        return act(g.ownerInvite, `拉入 ${d.name}`, `${d.name}（${model.id}${d.effort ? ' · ' + d.effort : ''}${d.access === 'read' ? '，只读' : ''}）：${d.description}\n理由：${reason}`,
          () => join(model, { id: d.id, snapshot }, `👑 ${owner.name} 把 ${d.name} 拉进了群聊：${reason}`));
      },
      create: async (spec, reason) => {
        if (!canRecruit) throw new Error('这个群主运行在服务器本机且不属于创建者，不能自行创建新 AI；请使用你电脑节点上的群主，或由成员从「添加成员」拉入。');
        const g = this.store.getGroup(groupId, '');
        const lookup = this.lookupFor(ownerNodeId);
        // The same checks for what the owner asked and for the creator's changes.
        const check = (s: NewMemberSpec, afterApproval: boolean) => {
          const name = s.name.trim();
          if (!NAME_RULE.test(name) || isReservedName(name)) throw new Error('成员名需要 1–32 个字符，不能有空格或 @，也不能叫 all / 所有人。');
          const taken = [...this.store.members(groupId).map(m => m.name), ...this.invitable(groupId, projectDirs, ownerNodeId, ownerUserId).map(a => a.name)];
          if (taken.includes(name)) throw new Error(`已经有叫 ${name} 的成员或定义；可以直接拉入它，或换个名字。`);
          if (agents().filter(m => m.def?.scope === 'group').length >= LIMITS.maxCreated) throw new Error(`本群已经创建了 ${LIMITS.maxCreated} 个新成员，不能再创建；请人类把需要的保存下来或移出。`);
          // The creator may pick any available model; the owner only those marked "owner may use".
          const allowed = afterApproval ? (lookup?.all() ?? []).map(m => lookup!.get(m.id)!).filter(m => m && lookup!.available(m)) : this.ownerModels(ownerNodeId);
          const model = allowed.find(m => m.id === s.model);
          if (!model) throw new Error(`不能用 ${s.model}。可选：${allowed.map(m => m.id).join('、')}。`);
          const effort = model.efforts.length ? (s.effort && model.efforts.includes(s.effort) ? s.effort : model.defaultEffort) : '';
          const access = s.access === 'read' ? 'read' as const : 'write' as const;
          const id = ID_RULE.test(name) ? name : `member-${Date.now().toString(36)}`;
          const snapshot: DefSnapshot = { scope: 'group', name, description: s.description, access, avatar: '', instructions: s.instructions, skills: [], model: model.id, effort };
          return { name, model, effort, access, id, snapshot, how: `${model.id}${effort ? ' · ' + effort : ''}${access === 'read' ? '，只读' : ''}` };
        };
        const c = check(spec, false);
        const asked: MemberSpec = { name: c.name, description: spec.description, instructions: spec.instructions, model: c.model.id, effort: c.effort, access: c.access };
        return act(g.ownerCreate, `创建 ${c.name}`, `${c.name}（${c.how}）：${spec.description}\n理由：${reason}\n指令：${spec.instructions.slice(0, 400)}${spec.instructions.length > 400 ? '…' : ''}`,
          edits => {
            const changed = edits && Object.entries(edits).some(([k, v]) => v !== undefined && v !== asked[k as keyof MemberSpec]);
            const f = changed ? check({ ...asked, ...edits, name: asked.name }, true) : c;
            return join(f.model, { id: f.id, snapshot: f.snapshot },
              `👑 ${owner.name} 创建了新成员 ${f.name}（${f.how}）：${reason}。${changed ? '创建者批准前改了它的设定。' : ''}它只在本群，需要的话可以在成员列表里保存。`);
          }, asked);
      },
    };
  }

  // ---- watchdog: silent agents and unanswered questions ----

  check(now = Date.now()): void {
    for (const [memberId, r] of this.running) {
      if (r.waitingApprovals > 0 || r.silentNotified || now - r.lastEventAt < LIMITS.silentMs) continue;
      r.silentNotified = true;
      const agent = this.store.getAgent(memberId);
      const owner = this.store.owner(agent.groupId);
      const age = fmtAge(now - r.lastEventAt);
      if (owner && owner.id !== memberId) {
        this.post(agent.groupId, `⏳ ${agent.name} 已经 ${age}没有任何输出，已请群主 ${owner.name} 查看`);
        if (this.countRound(agent.groupId)) this.wake(owner.id);
      } else {
        this.tellAgentOwner(agent.groupId, agent.id, `⏳ ${owner ? '群主 ' : ''}${agent.name} 已经 ${age}没有任何输出，可能卡住了，可以在群顶部停止它。`);
      }
    }
    for (const gid of this.store.allGroupIds()) {
      const w = this.store.waitingOnHuman(gid);
      if (!w || now - w.at < LIMITS.remindMs || this.reminded.get(gid) === w.messageId) continue;
      this.reminded.set(gid, w.messageId);
      // Already reminded before a restart? The reminder is in the history.
      if (this.store.messagesAfter(gid, w.messageId, 50).some(m => m.kind === 'system' && m.body.startsWith('⏰'))) continue;
      const names = this.store.members(gid).filter(m => w.humanIds.includes(m.id)).map(m => '@' + m.name);
      this.post(gid, `⏰ 这里还在等 ${names.join(' ')} 回复，已经 ${fmtAge(now - w.at)}`, w.humanIds);
    }
  }

  // ---- one turn ----

  // `started` is called once the turn is registered as running (or never, if
  // it returns early); until then wake() queues instead of starting a second turn.
  private async turn(memberId: string, started: () => void): Promise<void> {
    // Read before anything async: a later wake() decides the turn after this one.
    const listening = this.listening.get(memberId);
    this.listening.delete(memberId);
    const groupId = this.store.getAgent(memberId).groupId;
    const group = this.store.getGroup(groupId, '');
    const me = this.store.getMember(groupId, memberId);
    const projectDirs = this.defDirs(me);
    // For remote-node members, ensure the node's model catalog is ready and pull
    // fresh personal definitions from the node disk before refreshing or prompting.
    const memberNodeId = this.store.nodeOfMember(memberId);
    if (memberNodeId) {
      await Promise.all([
        this.ensureNodeModels(memberNodeId).catch(() => {}),
        this.store.getAgent(memberId).defId ? this.refreshNodeDefs(memberNodeId).catch(() => {}) : Promise.resolve(),
      ]);
    }
    // A member from a definition file: read the file again (it may have changed).
    const def = this.refreshDefinition(memberId, projectDirs);
    const agent = this.store.getAgent(memberId);
    const runtime = agent.runtime ?? 'claude-code';
    const kind = runtimeKind(runtime);
    const missing = this.host.unavailable(runtime, me);
    if (missing) {
      // Said once per reason: a node going offline and back says it again next time.
      if (this.unavailableNoticed.get(memberId) !== missing) {
        this.unavailableNoticed.set(memberId, missing);
        this.post(groupId, `⚠ ${missing}`);
      }
      return;
    }
    this.unavailableNoticed.delete(memberId);

    const fresh = agent.lastSeenId === 0 || !agent.sessionId;
    const since = fresh ? 0 : agent.lastSeenId;
    const { messages: fetched, maxSeq } = this.store.messagesAfterSeq(groupId, since, fresh ? LIMITS.historyOnJoin : LIMITS.historyMax);
    const omitted = Math.max(0, this.store.countChatAfterSeq(groupId, since) - fetched.length);
    const history = fetched.filter(m => m.senderId !== memberId || fresh);
    if (!history.length) return;
    // Which newer group tools this member can call this turn. Codex threads keep
    // the tools they started with (rev 1 added read_message, rev 2 ask_human);
    // ACP text calls run after the turn, too late for read_message.
    const codexRev = (rev: number) => !agent.sessionId || agent.toolsRev >= rev;
    const canReadFull = kind === 'claude-code' || kind === 'api' || (kind === 'codex' && codexRev(1));
    const canAsk = kind !== 'codex' || codexRev(2);

    if (overBudget(group)) {
      this.queued.delete(memberId);
      if (!this.budgetNoticed.has(groupId)) {
        this.budgetNoticed.add(groupId);
        this.tellCreators(groupId, `⏸ 本群已花费 $${group.spentUsd.toFixed(2)}，达到预算 $${group.budgetUsd}，AI 已暂停。提高预算后发一条消息即可继续。`);
      }
      return;
    }
    // Per-AI spend cap in this group (from node default or join-time override; inherited by spawned helpers).
    const cap = agent.groupBudgetUsd ?? 0;
    const capLeft = cap > 0 ? cap - this.store.memberSpent(memberId) : Infinity;
    if (capLeft <= 0) {
      this.queued.delete(memberId);
      if (!this.capNoticed.has(memberId)) {
        this.capNoticed.add(memberId);
        this.tellAgentOwner(groupId, memberId, `⏸ ${agent.name} 在本群已花费 $${(cap - capLeft).toFixed(2)}，达到它的主人设的上限 $${cap}，暂停回复。在右侧成员列表点「设置」提高上限后再 @ 它即可继续。`);
      }
      return;
    }
    // Where this member works: its own bound dirs (main writable + optional read-only ref dirs).
    // Defense-in-depth: a non-owner AI hosted on the Hub never receives Hub-local folders.
    const nodeId = this.store.nodeOfMember(memberId);
    const nonOwnerOnHub = !nodeId && (() => {
      const uid = agent.agentOwnerId ?? agent.snapshot?.addedBy ?? (group.ownerId === memberId ? this.store.ownerBy(groupId) : null);
      return !!uid && !this.store.isOwnerUser(uid);
    })();
    const plan = nonOwnerOnHub ? [] : this.store.memberDirs(memberId);
    const turnDirs = plan.map(d => ({
      path: d.path, isGitRepo: d.isGitRepo, mode: d.mode, access: d.access ?? 'write', base: d.base, branch: d.branch, sparse: d.sparse ?? [],
    }));
    const skills = def?.skills ?? [];
    const historyFileIds = new Set<string>();
    for (const m of history) {
      for (const a of m.meta.attachments ?? []) historyFileIds.add(a.id);
    }
    const turnFiles: TurnFileRef[] = this.store.listGroupFileRecords(groupId).map(f => ({
      id: f.id,
      name: f.name,
      diskName: f.diskName,
      mime: f.mime,
      size: f.size,
      sha256: f.sha256,
      isImage: f.isImage,
      required: historyFileIds.has(f.id),
    }));
    let prepared: PreparedTurn;
    try {
      prepared = await this.host.prepare({
        group, me, dirs: turnDirs, runtime, readOnly: def?.snapshot.access === 'read', skills, permits: this.permits(groupId, memberId),
        docs: this.store.allDocs(groupId),
        files: turnFiles,
      });
    } catch (e) {
      // e.g. its computer refused a folder, or a worktree could not be made: say so in the group.
      this.post(groupId, `⚠ ${me.name} 没能开始这一轮：${(e as Error).message}`);
      return;
    }
    const dirs = prepared.dirs;
    for (const w of dirs.warnings) this.post(groupId, `⚠ ${w}`);
    if (this.store.storedState(groupId) === 'done') this.store.setStoredState(groupId, 'idle');

    // The group was deleted while this turn was being set up.
    if (this.closing.has(memberId)) { prepared.release(); return; }
    const turnStart = Date.now();
    const abort = new AbortController();
    const reply = this.store.startAgentMessage(groupId, memberId);
    const run: Running = { abort, messageId: reply.id, lastEventAt: Date.now(), waitingApprovals: 0, silentNotified: false, stoppedBy: null };
    this.running.set(memberId, run);
    started();
    this.store.setAgentState(memberId, 'busy');
    this.store.setLastSeen(memberId, maxSeq);
    this.hub.groupChanged(groupId, [reply]);

    const msg: Message = { ...reply };
    const tools: ToolCall[] = [];
    let segment = '';          // text of the current assistant message
    let lastSegment = '';      // text of the last assistant message that had any
    // Only the last assistant message is the runtime's answer. A report the agent
    // wrote before a later tool call (e.g. "mark the task done") would be lost, so
    // earlier messages long enough to be more than narration go in the reply too.
    const reports: string[] = [];
    const compose = (last: string) => {
      const tail = last.trim();
      return [...reports.filter(r => r !== tail && !tail.startsWith(r + '\n\n')), tail]
        .filter((s, i, all) => s && all.indexOf(s) === i).join('\n\n');
    };
    let dirty = false;
    let budgetExceeded = false;
    let usageLimit: UsageLimit | undefined;
    let savedAt = Date.now();
    const flush = () => {
      if (!dirty || msg.status !== 'streaming') return;
      dirty = false;
      msg.body = compose(segment || lastSegment);
      msg.meta = { ...msg.meta, tools: [...tools] };
      this.hub.messageChanged(msg);
      // Browsers get every flush; the database a copy now and then, so a
      // restart keeps what the turn had done so far.
      if (Date.now() - savedAt >= LIMITS.streamSaveMs) { savedAt = Date.now(); this.store.saveStreaming(msg); }
    };
    const timer = setInterval(flush, LIMITS.streamFlushMs);
    const members = this.store.members(groupId);
    const isOwner = group.ownerId === memberId;
    let outcomes: TreeOutcome[] = [];
    // ask_human: one question per turn, attached to this reply when the turn ends.
    let asked = null as AskSpec | null;   // (typed so: set inside a callback)
    const ownTools = groupTools({
      store: this.store, hub: this.hub, groupId, me, isOwner, fixedSet: kind !== 'claude-code',
      stopMember: id => this.stop(id, 'owner'),
      onMarkedDone: () => { this.cancelUnclaimed(groupId); this.queued.delete(memberId); },
      onDocChanged: (doc, created) => this.docChanged(groupId, doc, { name: me.name, memberId, agent: true }, created),
      ask: q => {
        if (asked) throw new Error('本轮已经问过一个问题了；等人类回答后再问下一个。');
        asked = q;
        return '问题会附在你这条回复下面，并通知对方；回答会作为一条新消息 @ 你。现在在回复里说明背景，然后结束本轮。';
      },
      owner: isOwner ? this.ownerActions(groupId, me, projectDirs) : undefined,
      filePaths: dirs.filePaths,
      // Feishu: lark-cli runs on the computer hosting this turn (with that user's login and cwd).
      lark: dirs.lark && prepared.runLark ? {
        cwd: dirs.cwd,
        signal: abort.signal,
        approve: req => prepared.approve({ ...req, signal: abort.signal }),
        exec: args => prepared.runLark!(args, abort.signal),
      } : undefined,
    });
    const skillRoot = dirs.skillRoot;
    const activeSkills = dirs.skills ?? skills;
    const textFailures: string[] = [];
    const ownerNodeId = isOwner ? this.store.nodeOfMember(memberId) : null;
    const ownerUserId = isOwner
      ? (agent.agentOwnerId ?? agent.snapshot?.addedBy ?? this.store.ownerBy(groupId) ?? group.createdBy ?? undefined)
      : undefined;
    const canOwnerRecruit = isOwner && (!!ownerNodeId || !ownerUserId || this.store.isOwnerUser(ownerUserId));

    const effDesc = memberDescription(agent);
    const promptDef = def?.snapshot ? { ...def.snapshot, description: effDesc } : undefined;
    const filePaths = dirs.filePaths ?? {};
    // Collect raster images for native multimodal input (capped at
    // FILE_LIMITS.maxImagesPerTurn, preserving chronological order).
    // On a fresh session (newly joined or reset), only inspect the triggering
    // tail burst so older historical screenshots are not injected as current
    // attachments (their local read-only paths stay in the text history).
    const imageSources: Message[] = (() => {
      if (!fresh) return history;
      let lastIdx = -1;
      for (let i = history.length - 1; i >= 0; i--) {
        if (history[i]!.kind === 'text') { lastIdx = i; break; }
      }
      if (lastIdx < 0) return [];
      const tail = history[lastIdx]!;
      let start = lastIdx;
      while (start > 0) {
        const prev = history[start - 1]!;
        if (prev.kind !== 'text' || prev.senderId !== tail.senderId) break;
        if (tail.createdAt - prev.createdAt > 120_000) break;
        start--;
      }
      return history.slice(start, lastIdx + 1);
    })();
    const turnImages: TurnImage[] = [];
    const seenImgIds = new Set<string>();
    for (let i = imageSources.length - 1; i >= 0 && turnImages.length < FILE_LIMITS.maxImagesPerTurn; i--) {
      const atts = imageSources[i]!.meta.attachments;
      if (!atts?.length) continue;
      for (let j = atts.length - 1; j >= 0 && turnImages.length < FILE_LIMITS.maxImagesPerTurn; j--) {
        const a = atts[j]!;
        if (!a.isImage || !SAFE_IMAGE_MIMES.has(a.mime) || a.size > FILE_LIMITS.maxImagePromptBytes) continue;
        if (seenImgIds.has(a.id)) continue;
        const localPath = filePaths[a.id];
        if (!localPath) continue;
        seenImgIds.add(a.id);
        turnImages.push({ path: localPath, mime: a.mime, name: a.name });
      }
    }
    turnImages.reverse();
    try {
      const events = prepared.run({
        model: agent.model ?? '',
        effort: agent.effort ?? '',
        prompt: renderPrompt({
          me, groupName: group.name, members, ownerId: group.ownerId, creators: this.store.creatorMembers(groupId),
          dirLines: dirs.lines, conflicts: dirs.conflicts, usesWorktrees: dirs.usesWorktrees, permission: this.tierFor(groupId, memberId),
          tasks: group.tasks, history, fresh,
          updatedInstructions: def?.instructionsChanged && !fresh ? def.snapshot.instructions : undefined,
          skillList: activeSkills.length && !skillRoot ? activeSkills : undefined,
          owner: isOwner ? {
            invite: canOwnerRecruit ? group.ownerInvite : 'deny',
            create: canOwnerRecruit ? group.ownerCreate : 'deny',
            invitable: !canOwnerRecruit || group.ownerInvite === 'deny' ? [] : this.invitable(groupId, projectDirs, ownerNodeId, ownerUserId).map(a => `- ${a.name}（${a.id}，${DEF_SCOPE_LABEL[a.scope]}${a.group ? `，${a.group}` : ''}）：${a.description || '（没有说明）'}（${a.model}${a.effort ? ' · ' + a.effort : ''}${a.access === 'read' ? '，只读' : ''}）`),
            models: !canOwnerRecruit || group.ownerCreate === 'deny' ? [] : this.ownerModels(ownerNodeId).map(describeModel),
          } : undefined,
          listening: isOwner ? listening : undefined,
          omitted,
          canReadFull, canAsk, goal: group.goal, decisions: group.decisions,
          docs: group.docs,
          filePaths,
          where: this.whereMembers(members),
          collabFlow: group.collabFlow ? { phase: group.phase } : undefined,
          lark: !dirs.lark ? undefined : kind !== 'codex' || codexRev(4) ? 'tool' : 'restart',
        }),
        ...(turnImages.length ? { images: turnImages } : {}),
        systemAppend: systemAppend(agent.name, promptDef, kind, !promptDef ? effDesc : undefined),
        resumeId: agent.sessionId,
        signal: abort.signal,
        // The runtime stops a turn past this, and Claude Code tells the model how much is left.
        // Infinity: neither the turn, the group, nor the AI's owner set a limit.
        // An instance of a personal AI also respects the cap its owner gave it.
        budgetUsd: Math.min(
          group.turnBudgetUsd > 0 ? group.turnBudgetUsd : Infinity,
          group.budgetUsd > 0 ? group.budgetUsd - group.spentUsd : Infinity,
          capLeft,
        ),
        tools: ownTools,
      });
      for await (const ev of events) {
        run.lastEventAt = Date.now();
        run.silentNotified = false;
        switch (ev.type) {
          case 'context':
            this.store.setContext(memberId, { used: ev.used, window: ev.window, at: Date.now() });
            break;
          case 'session':
            // A new session starts with today's group tools.
            if (!agent.sessionId) this.store.setToolsRev(memberId, TOOLS_REV);
            this.store.setAgentSession(memberId, ev.id);
            break;
          case 'segment':
            if (segment.trim()) {
              lastSegment = segment;
              if (segment.trim().length >= LIMITS.reportMinChars) reports.push(segment.trim());
            }
            segment = '';
            break;
          case 'text_delta':
            segment += ev.text; dirty = true;
            break;
          case 'tool_call': {
            // A runtime may report the same call again once it knows the input.
            const label = toolLabel(ev.name), summary = summarizeTool(ev.name, ev.input);
            const t = tools.find(x => x.id === ev.id);
            if (t) { t.name = label; t.summary = summary; } else tools.push({ id: ev.id, name: label, summary, status: 'running', startedAt: Date.now() });
            dirty = true;
            break;
          }
          case 'tool_result': {
            const t = tools.find(x => x.id === ev.id);
            if (t) {
              t.status = ev.ok ? 'ok' : 'error';
              t.endedAt = Date.now();
              const out = clipResult(ev.text ?? '', ev.ok ? 8 : 20);
              if (out) t.result = out;
              dirty = true;
            }
            break;
          }
          case 'result':
            // The final answer is the result text; fall back to what streamed.
            msg.body = compose((ev.isError ? '' : ev.text) || segment || lastSegment);
            msg.status = ev.isError ? 'error' : 'done';
            msg.meta = { ...msg.meta, costUsd: ev.costUsd, durationMs: ev.durationMs, ...(ev.usageText ? { usageText: ev.usageText } : {}), ...(ev.isError ? { error: ev.text } : {}) };
            budgetExceeded = !!ev.budgetExceeded;
            usageLimit = ev.usageLimit;
            break;
          case 'error':
            if (ev.resumeFailed) this.store.setAgentSession(memberId, null);
            usageLimit = ev.usageLimit;
            msg.status = 'error';
            msg.body = compose(segment || lastSegment);
            msg.meta = { ...msg.meta, error: ev.message };
            break;
        }
      }
      clearInterval(timer);
      if (msg.status === 'streaming') {
        msg.status = abort.signal.aborted ? 'error' : 'done';
        msg.body = compose(segment || lastSegment);
      }
      // Group tools written as text by agents that cannot call them as tools.
      if (msg.status === 'done' && !run.stoppedBy) {
        const parsed = parseTextTools(msg.body);
        if (parsed.calls.length) {
          msg.body = parsed.rest;
          for (const [i, c] of parsed.calls.entries()) {
            const r = await runTextCall(ownTools, c);
            const full = GROUP_TOOL_PREFIX + c.name;
            const at = Date.now();
            tools.push({ id: `text-${i}`, name: toolLabel(full), summary: summarizeTool(full, c.input), status: r.ok ? 'ok' : 'error', startedAt: at, endedAt: at, ...(r.text ? { result: clipResult(r.text, r.ok ? 8 : 20) } : {}) });
            if (!r.ok) textFailures.push(`${c.name}：${r.text}`);
          }
        }
      }
      // Commit and merge the turn's work while the member still counts as busy,
      // so whoever is woken next starts from the merged code.
      if (msg.status === 'done' && !run.stoppedBy && prepared.hasTrees()) {
        const touched = this.store.listTasks(groupId)
          .filter(t => t.assigneeId === memberId && (t.updatedAt >= turnStart || t.status === 'doing'))
          .map(t => `#${t.id} ${t.title}`);
        outcomes = await prepared.finish(msg.body, touched);
      }
    } catch (err) {
      msg.status = 'error';
      msg.meta = { ...msg.meta, error: String((err as Error)?.message ?? err).slice(0, 500) };
    } finally {
      clearInterval(timer);
      for (const t of tools) if (t.status === 'running') t.status = 'error';
      if (run.stoppedBy) {
        msg.status = 'error';
        msg.meta = { ...msg.meta, error: run.stoppedBy === 'owner' ? '已被群主停止' : '已被停止' };
      }
      msg.meta = { ...msg.meta, tools };
      // The question goes with a reply that finished; the reply @s the people asked,
      // so notifications, "needs you" and the reminder work as for any question in words.
      if (asked && msg.status === 'done' && !run.stoppedBy) {
        const q = asked;
        const explicit = parseExplicitMentionNames(members.map(m => m.name), msg.body);
        const missing = members.filter(m => q.toIds.includes(m.id) && !explicit.has(m.name));
        if (missing.length) msg.body = `${msg.body.trimEnd()}\n\n${missing.map(m => '@' + m.name).join(' ')}`;
        msg.meta = { ...msg.meta, question: { id: randomUUID(), askerId: memberId, ...q, state: 'pending' } };
      }
      // The owner, listening in, decided the people did not need it: no message at all.
      // Reading a message in full first does not count as doing something.
      const acted = tools.some(t => !READ_ONLY_LABELS.has(t.name));
      if (msg.status === 'done' && /^\s*\[\[PASS\]\]\s*$/.test(msg.body) && !acted) {
        this.store.addUnlistedSpend(groupId, msg.meta.costUsd ?? 0);
        this.store.deleteMessage(msg.id);
        this.hub.messageDeleted(groupId, msg.id);
        prepared.release();
        this.running.delete(memberId);
        this.store.setAgentState(memberId, 'idle');
        this.hub.groupChanged(groupId);
        if (this.queued.delete(memberId)) this.wake(memberId);
        return;
      }
      if (msg.status === 'done' && !msg.body.trim()) msg.body = '（没有文字回复）';
      const saved = this.store.finishMessage(msg);
      if (saved.status !== 'done') await prepared.afterFailure().catch(() => {});
      prepared.release();
      this.running.delete(memberId);
      this.store.setAgentState(memberId, 'idle');
      // Keep last_seen_id at the watermark read when this turn started (maxSeq):
      // advancing to saved.seq would skip messages that arrived while this turn
      // was running (their seq < saved.seq). Own replies are filtered on read.
      this.hub.messageChanged(saved);
      // The agent sees why next turn.
      if (textFailures.length) this.post(groupId, `⚠ ${agent.name} 的群工具调用没有成功：${textFailures.join('；')}`);
      const routed = this.reportMerges(me.id, me.name, groupId, outcomes);
      this.hub.groupChanged(groupId);
      if (saved.status === 'done') {
        this.failures.delete(memberId);
        if (routed) this.onMessage(saved);
      } else {
        this.onFailure(agent, saved, run.stoppedBy !== null, budgetExceeded, usageLimit);
      }
      if (this.queued.delete(memberId)) this.wake(memberId);
    }
  }

  // Post what happened to each worktree. Returns false when the reply must
  // not be routed yet (its work conflicts and the agent has to fix it first).
  private reportMerges(memberId: string, name: string, gid: string, outcomes: TreeOutcome[]): boolean {
    let routed = true;
    for (const o of outcomes) {
      const repo = repoName(o.tree.repo);
      // A collaboration group collects its work on its own branch; the main
      // checkout is not touched. A solo group merges into the main checkout.
      const into = o.tree.target.kind === 'branch' ? `${repo} 的本群分支 ${o.tree.target.branch}` : repo;
      const base = o.tree.target.kind === 'branch' ? `分支 ${o.tree.target.branch} 的最新改动` : '主目录的最新改动';
      if (o.kind === 'merged') {
        const files = o.files.slice(0, 6).join('、') + (o.files.length > 6 ? ` 等 ${o.files.length} 个文件` : '');
        // The text is what AIs and notifications read; meta.merge lets people open the diff.
        const merge = { repo: o.tree.repo, base: o.base, tip: o.sha, memberId, files: o.stats };
        const n = this.store.systemNotice(gid, `🔀 已把 ${name} 的改动合并到 ${into}：${files}（${o.sha.slice(0, 7)}）`, [], { merge });
        this.hub.groupChanged(gid, [n]);
        this.conflictTries.delete(memberId);
      } else if (o.kind === 'nothing') {
        this.conflictTries.delete(memberId);
      } else if (o.kind === 'conflict' || o.kind === 'unresolved') {
        routed = false;
        const n = (this.conflictTries.get(memberId) ?? 0) + 1;
        this.conflictTries.set(memberId, n);
        const files = o.files.join('、');
        const owner = this.store.owner(gid);
        if (n <= 2) {
          // The agent that wrote the change resolves it, in its own worktree.
          this.post(gid, o.kind === 'conflict'
            ? `⚠ ${name} 的改动和 ${repo} ${base}冲突：${files}。冲突留在 ${name} 的工作副本里，已请 ${name} 解决，解决后自动合并`
            : `⚠ ${name} 的工作副本里还有没解决的冲突：${files}。请 ${name} 继续解决`);
          if (this.countRound(gid)) this.wake(memberId);
        } else if (owner && owner.id !== memberId) {
          this.post(gid, `⚠ ${name} 两次没能解决 ${repo} 的合并冲突（${files}），已交给群主 ${owner.name} 协调`);
          if (this.countRound(gid)) this.wake(owner.id);
        } else {
          this.tellAgentOwner(gid, memberId, `⚠ ${name} 多次没能解决 ${repo} 的合并冲突（${files}），需要你处理。`);
        }
      } else if (o.kind === 'blocked') {
        this.tellAgentOwner(gid, memberId, `⚠ 无法把 ${name} 的改动合并到 ${into}：${o.reason}。改动保留在分支 ${o.tree.branch}。处理好之后，让 ${name} 再完成一轮即可自动重试合并。`);
      }
    }
    return routed;
  }

  // A turn ended in error. Stopped on purpose → nothing. Out of usage → wait
  // for the reset (retrying now would fail the same way). Otherwise retry once,
  // then hand it to the owner; if the owner itself is failing, tell the creators.
  private onFailure(agent: AgentRow, saved: Message, stopped: boolean, noRetry: boolean, usageLimit?: UsageLimit): void {
    if (stopped) return;
    const gid = agent.groupId;
    const err = saved.meta.error ?? '未知错误';
    // Let the next turn see the same messages again, plus the notice below.
    this.store.resetLastSeen(agent.id, agent.lastSeenId);
    if (usageLimit) {
      this.failures.delete(agent.id);
      this.limits.record(agent, err, usageLimit);
      return;
    }
    const n = (this.failures.get(agent.id) ?? 0) + 1;
    if (!noRetry && n <= LIMITS.autoRetries) {
      this.failures.set(agent.id, n);
      this.post(gid, `⚠ ${agent.name} 这一轮出错（${err}），自动重试一次`);
      this.wake(agent.id);
      return;
    }
    this.failures.delete(agent.id);
    const owner = this.store.owner(gid);
    if (owner && owner.id !== agent.id) {
      this.post(gid, `⚠ ${agent.name} 出错：${err}。已交给群主 ${owner.name} 处理`);
      if (this.countRound(gid)) this.wake(owner.id);
    } else {
      this.tellAgentOwner(gid, agent.id, `⚠ ${owner ? '群主 ' : ''}${agent.name} 出错：${err}。需要你处理`);
    }
  }

  private askApproval(groupId: string, memberId: string, req: ApprovalRequest, detail: string, reason: string,
    kind: Approval['kind'], rule: string | null, auditId: number): Promise<PermitResult> {
    const run = this.running.get(memberId);
    const card = this.store.createApproval(groupId, { memberId, replyId: run?.messageId, tool: req.tool, detail, reason, kind, rule });
    const id = card.meta.approval!.id;
    this.approvalAudit.set(id, auditId);
    if (run) run.waitingApprovals++;
    this.hub.groupChanged(groupId, [card]);
    return new Promise<{ allow: boolean }>(resolve => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        req.signal.removeEventListener('abort', onAbort);
        if (run) { run.waitingApprovals--; run.lastEventAt = Date.now(); }
        resolve({ allow: ok });
      };
      const expire = () => {
        this.approvals.delete(id);
        const m = this.store.decideApproval(id, 'expired');
        if (m) {
          this.store.settleAudit(auditId, 'expired', null);
          this.hub.messageChanged(m);
          this.hub.notificationsRead(this.store.markNotificationsRead({ messageId: m.id }));
          this.hub.groupChanged(groupId);
        }
        this.approvalAudit.delete(id);
        done(false);
      };
      const onAbort = () => expire();
      const timer = setTimeout(expire, LIMITS.approvalTimeoutMs);
      req.signal.addEventListener('abort', onAbort);
      this.approvals.set(id, done);
    });
  }
}
