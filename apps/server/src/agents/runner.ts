import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEF_SCOPE_LABEL, isReservedName, MAX_AGENT_ROUNDS, mentionsAll, NAME_RULE, type AgentDefInfo, type AgentModel, type Approval, type Member, type MemberEdits, type MemberSpec, type Message, type OwnerPolicy, type PermissionTier, type SkillInfo, type ToolCall, type Workspace } from '@agentchat/shared';
import { HttpError, type AgentRow, type DefSnapshot, type Store } from '../store.ts';
import type { Hub } from '../hub.ts';
import type { AgentAdapter, ApprovalRequest, UsageLimit } from './adapter.ts';
import { GROUP_TOOL_PREFIX, summarizeTool, toolLabel } from './adapter.ts';
import { groupTools, parseTextTools, READ_ONLY_TOOLS, runTextCall, TOOLS_REV, type AskSpec, type NewMemberSpec, type OwnerActions } from './group-tools.ts';
import { renderPrompt, systemAppend } from './prompt.ts';
import { AgentWorkspaces, repoName, type TreeOutcome, type TurnDirs } from './workspace.ts';
import { decide } from './permissions.ts';
import { runtimeKind } from './catalog.ts';
import type { GroupToolServer } from './mcp-http.ts';
import { insideAny } from './commands.ts';
import { ID_RULE, type DefinitionLibrary, type ModelLookup } from './library.ts';
import { describeModel } from './model-meta.ts';
import { larkCli } from './lark.ts';
import type { Triage, TriageInput } from './triage.ts';

// Mutable so tests can shorten the timings.
export const LIMITS = {
  maxAgentRounds: MAX_AGENT_ROUNDS, // agent turns in a row with no human message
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
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Step names (ToolCall.name holds the display label) of group tools that only read.
const READ_ONLY_LABELS = new Set([...READ_ONLY_TOOLS].map(n => toolLabel(GROUP_TOOL_PREFIX + n)));
const fmtClock = (t: number) => {
  const d = new Date(t);
  const hm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`;
};

// A runtime whose account is out of usage: until when its members are not
// woken, who is waiting for it, which groups were told.
interface Limited { until: number; waiting: Set<string>; told: Set<string>; timer: NodeJS.Timeout }

export interface RunnerOptions {
  mcp?: GroupToolServer;                                      // group tools over MCP for ACP agents
  defs?: { library: DefinitionLibrary; models: ModelLookup }; // AI member definitions
  triage?: () => Triage | null;                               // listening in: who decides (null = the owner itself)
  worktreeRoot?: string;                                      // AI members' git worktrees; default <dataDir>/wt
  protectedPaths?: string[];                                  // AgentChat's own data: file tools may not touch it
}

// Runs agent turns and decides, deterministically, who should act next.
// The owner agent makes the decisions; this class only decides when to ask it.
export class AgentRunner {
  private running = new Map<string, Running>();   // memberId → turn in flight
  private starting = new Map<string, symbol>();   // memberIds setting up a turn (git work is async)
  private queued = new Set<string>();             // memberIds woken while busy
  private conflictTries = new Map<string, number>(); // memberId → turns that ended with conflicts left
  private workspaces: AgentWorkspaces;
  private approvals = new Map<string, (ok: boolean, edits?: MemberEdits) => void>();
  private approvalAudit = new Map<string, number>(); // approval id → audit row
  private unclaimed = new Map<string, { timer: NodeJS.Timeout; names: Set<string> }>(); // groupId →
  private failures = new Map<string, number>();   // memberId → consecutive failed turns
  private budgetNoticed = new Set<string>();      // groupIds told they hit the budget
  private reminded = new Map<string, number>();   // groupId → message id already reminded about
  private watchdog: NodeJS.Timeout;

  private unavailableNoticed = new Set<string>(); // memberIds told their runtime is missing
  private defNoticed = new Map<string, string>();  // memberId → last definition problem reported
  // Listening in on people's un-@ messages (groups with 2+ people).
  private listenTimers = new Map<string, { timer: NodeJS.Timeout; fromId: number }>(); // groupId → debounce
  private judging = new Map<string, AbortController>(); // groupId → triage call in flight
  private listening = new Map<string, string>();        // owner memberId → why its next turn is a listen-in
  private closing = new Set<string>();                  // members of a group being deleted: start nothing new
  private limited = new Map<string, Limited>();         // runtime → out of usage (an account limit, not a group budget)
  private compacting = new Map<string, AbortController>(); // memberId → compaction in progress
  private mcp?: GroupToolServer;
  private defs?: { library: DefinitionLibrary; models: ModelLookup };
  private triage: () => Triage | null;

  constructor(private store: Store, private hub: Hub, private adapters: Record<string, AgentAdapter>, private dataDir: string,
    opts: RunnerOptions = {}) {
    this.mcp = opts.mcp;
    this.defs = opts.defs;
    this.triage = opts.triage ?? (() => null);
    this.workspaces = new AgentWorkspaces(store, opts.worktreeRoot ?? join(dataDir, 'wt'), opts.protectedPaths);
    this.watchdog = setInterval(() => this.check(), LIMITS.watchdogMs);
    this.watchdog.unref();
    store.queuedIn = gid => (this.queued.size ? store.members(gid).filter(m => this.queued.has(m.id)).map(m => m.id) : []);
  }

  // ---- members from definition files ----

  // Read the member's definition again and apply it. Returns null for members
  // added as bare models. A missing or broken file keeps the last snapshot
  // (and says so once); switching to another runtime starts a new session.
  private refreshDefinition(memberId: string, workspace: Workspace): { snapshot: DefSnapshot; skills: SkillInfo[]; instructionsChanged: boolean } | null {
    const agent = this.store.getAgent(memberId);
    if (!agent.defId || !agent.snapshot) return null;
    const prev = agent.snapshot;
    // Created by the owner and not saved yet: it lives only in this group.
    if (prev.scope === 'group') return { snapshot: prev, skills: [], instructionsChanged: false };
    const lib = this.defs;
    const info = lib?.library.resolve(agent.defId, workspace, lib.models) ?? null;
    const model = info?.model ? lib!.models.get(info.model) : undefined;
    if (!lib || !info || info.problems.length || !model) {
      const why = !info ? '定义文件找不到了' : `定义文件有问题：${info.problems.join('；')}`;
      if (this.defNoticed.get(memberId) !== why) {
        this.defNoticed.set(memberId, why);
        this.post(agent.groupId, `⚠ ${agent.name} 的${why}，继续使用上次读到的设置（${prev.model}）。`);
      }
      return { snapshot: prev, skills: lib ? lib.library.skillsFor(prev, workspace) : [], instructionsChanged: false };
    }
    this.defNoticed.delete(memberId);
    const snapshot: DefSnapshot = {
      scope: info.scope, name: agent.name, description: info.description, access: info.access, avatar: info.avatar,
      instructions: info.instructions, skills: info.skills, model: model.id, effort: info.effort,
    };
    if (model.runtime !== agent.runtime && agent.sessionId) {
      // Another program now runs this member: its old conversation cannot be
      // continued, so it starts over with the recent chat history.
      this.store.setAgentSession(memberId, null);
      this.store.setLastSeen(memberId, 0);
      this.post(agent.groupId, `ℹ ${agent.name} 改用 ${model.id}（${model.client}），开始新的会话。`);
    }
    this.store.updateAgentDef(memberId, snapshot, model, info.effort);
    return { snapshot, skills: lib.library.skillsFor(info, workspace), instructionsChanged: prev.instructions !== info.instructions };
  }

  // A folder that is both a Claude Code plugin and a Codex skills root,
  // linking to the chosen skill folders (same set → same folder).
  private skillRoot(skills: SkillInfo[]): string {
    const key = createHash('sha1').update(skills.map(s => `${s.name}=${s.dir}`).sort().join('\n')).digest('hex').slice(0, 12);
    const root = join(this.dataDir, 'skill-roots', key);
    if (existsSync(join(root, '.claude-plugin', 'plugin.json'))) return root;
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'skills'), { recursive: true });
    for (const s of skills) {
      const link = join(root, 'skills', s.name);
      if (existsSync(link)) continue;
      try { symlinkSync(s.dir, link, 'junction'); } catch { cpSync(s.dir, link, { recursive: true }); }
    }
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'agentchat-skills', version: '0.1.0', description: 'Skills chosen for this AgentChat member',
    }, null, 2));
    return root;
  }

  close(): void {
    clearInterval(this.watchdog);
    for (const u of this.unclaimed.values()) clearTimeout(u.timer);
    this.unclaimed.clear();
    for (const l of this.listenTimers.values()) clearTimeout(l.timer);
    this.listenTimers.clear();
    for (const a of this.judging.values()) a.abort();
    for (const r of this.running.values()) r.abort.abort();
    for (const l of this.limited.values()) clearTimeout(l.timer);
    this.limited.clear();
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
      // any pending hand-off. No @ at all → the owner handles it.
      const changed = this.store.getRounds(gid) !== 0 || this.store.storedState(gid) === 'done';
      this.store.setRounds(gid, 0);
      if (this.store.storedState(gid) === 'done') this.store.setStoredState(gid, 'idle');
      this.budgetNoticed.delete(gid);
      this.cancelUnclaimed(gid);
      const owner = this.store.owner(gid);
      // With two or more people, a message that @s nobody may be meant for the
      // other people: the owner listens in (or stays out, if switched off).
      if (!msg.mentions.length && owner && members.filter(m => m.kind === 'human').length >= 2) {
        if (this.store.getGroup(gid, '').listen) this.listenIn(gid, msg.id);
        if (changed) this.hub.groupChanged(gid);
        return;
      }
      const targets = agents.length ? agents : msg.mentions.length ? [] : owner ? [owner] : [];
      // The owner reads everything new on its turn, listened-in messages included.
      if (owner && targets.some(t => t.id === owner.id)) this.cancelListen(gid);
      // A person asking an AI whose account was out of usage: try again now.
      for (const a of targets) this.liftLimit(this.runtimeOf(a.id), a.id);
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

  // ---- listening in ----

  // People may still be typing: judge a burst of messages once it settles.
  private listenIn(gid: string, msgId: number): void {
    const prev = this.listenTimers.get(gid);
    if (prev) clearTimeout(prev.timer);
    const fromId = prev?.fromId ?? msgId;
    const timer = setTimeout(() => {
      this.listenTimers.delete(gid);
      void this.judge(gid, fromId).catch(err => console.error('listening:', err));
    }, LIMITS.listenDebounceMs);
    timer.unref?.();
    this.listenTimers.set(gid, { timer, fromId });
  }

  private cancelListen(gid: string): void {
    const l = this.listenTimers.get(gid);
    if (l) { clearTimeout(l.timer); this.listenTimers.delete(gid); }
  }

  // Ask the triage model whether the owner should look at people's un-@
  // messages; without one, the owner looks and decides itself.
  private async judge(gid: string, fromId: number): Promise<void> {
    const owner = this.store.owner(gid);
    if (!owner) return;
    const members = this.store.members(gid);
    const byId = new Map(members.map(m => [m.id, m]));
    const fresh = this.store.messagesAfter(gid, fromId - 1, 200)
      .filter(m => m.kind === 'text' && m.status === 'done' && byId.get(m.senderId ?? '')?.kind === 'human' && !m.mentions.length);
    const last = fresh[fresh.length - 1];
    if (!last) return;
    const seen = () => this.store.getAgent(owner.id).lastSeenId >= last.id;
    if (seen()) return;                              // woken for something else since: it read them
    const group = this.store.getGroup(gid, '');
    if (!group.listen || overBudget(group)) return;
    const triage = this.triage();
    if (!triage) { this.wakeListening(owner.id, ''); return; }

    const name = (id: string | null) => byId.get(id ?? '')?.name ?? '（已离开的成员）';
    const input: TriageInput = {
      groupName: group.name,
      ownerName: owner.name,
      people: members.filter(m => m.kind === 'human').map(m => m.name),
      agents: members.filter(m => m.kind === 'agent' && m.id !== owner.id).map(m => ({ name: m.name, about: m.def?.description ?? m.model ?? '' })),
      tasks: group.tasks.filter(t => t.status !== 'done').map(t => `#${t.id} ${t.title}（${t.assigneeId ? name(t.assigneeId) : '未分配'}，${t.status}）`),
      earlier: this.store.messagesBefore(gid, fromId, 12).filter(m => m.kind === 'text' && m.status === 'done')
        .map(m => ({ sender: name(m.senderId), ai: byId.get(m.senderId ?? '')?.kind === 'agent', body: m.body })),
      fresh: fresh.map(m => ({ sender: name(m.senderId), body: m.body })),
    };
    this.judging.get(gid)?.abort();
    const abort = new AbortController();
    this.judging.set(gid, abort);
    const timer = setTimeout(() => abort.abort(), LIMITS.triageTimeoutMs);
    let verdict: { join: boolean; reason: string };
    try {
      const r = await triage(input, abort.signal);
      this.store.addUnlistedSpend(gid, r.costUsd);
      verdict = r;
    } catch (err) {
      if (this.judging.get(gid) !== abort) return;   // a newer burst replaced this one
      // Better a short owner turn than a missed request.
      verdict = { join: true, reason: '' };
      console.error('listening triage failed:', String((err as Error)?.message ?? err).slice(0, 200));
    } finally {
      clearTimeout(timer);
      if (this.judging.get(gid) === abort) this.judging.delete(gid);
    }
    if (verdict.join && !seen()) this.wakeListening(owner.id, verdict.reason);
  }

  // The owner's next turn is a listen-in, unless it is already due for a
  // real request (which shows it the same messages).
  private wakeListening(ownerId: string, reason: string): void {
    if (this.queued.has(ownerId) && !this.listening.has(ownerId)) return;
    this.listening.set(ownerId, reason);
    this.wake(ownerId, true);
  }

  // Count one agent-triggered turn; past the limit, pause and tell the creators.
  private countRound(gid: string): boolean {
    const rounds = this.store.getRounds(gid) + 1;
    this.store.setRounds(gid, rounds);
    if (rounds <= LIMITS.maxAgentRounds) return true;
    if (rounds === LIMITS.maxAgentRounds + 1) {
      const creators = this.store.creatorMembers(gid);
      this.post(gid, `⏸ AI 之间已连续 ${LIMITS.maxAgentRounds} 轮没有人类参与，已自动暂停。${creators.map(c => '@' + c.name).join(' ')} 发一条消息即可继续。`,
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

  // ---- control ----

  wake(memberId: string, listen = false): void {
    if (this.closing.has(memberId)) return;
    if (!listen) this.listening.delete(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId)) {
      // People see that it will get to this after its current turn.
      if (!this.queued.has(memberId)) {
        this.queued.add(memberId);
        try { this.hub.groupChanged(this.store.getAgent(memberId).groupId); } catch { /* left the group */ }
      }
      return;
    }
    if (this.holdForLimit(memberId)) return;
    const token = Symbol(memberId);
    this.starting.set(memberId, token);
    const settle = () => { if (this.starting.get(memberId) === token) this.starting.delete(memberId); };
    void this.turn(memberId, settle).catch(err => console.error('turn failed:', err)).finally(settle);
  }

  stop(memberId: string, by: 'human' | 'owner' = 'human'): boolean {
    const r = this.running.get(memberId);
    this.queued.delete(memberId);
    for (const l of this.limited.values()) l.waiting.delete(memberId);
    const c = this.compacting.get(memberId);
    if (c) { c.abort(); return true; }
    if (!r) return false;
    r.stoppedBy = by;
    r.abort.abort();
    return true;
  }

  // ---- out of usage ----

  private runtimeOf(memberId: string): string {
    return this.store.getAgent(memberId).runtime ?? 'claude-code';
  }

  // Its runtime is out of usage: wait for the reset instead of failing again.
  private holdForLimit(memberId: string): boolean {
    const l = this.limited.get(this.runtimeOf(memberId));
    if (!l) return false;
    l.waiting.add(memberId);
    return true;
  }

  // A turn ended because the account behind its runtime is out of usage. Hold
  // every member on that runtime until the reset (keyed by the runtime string:
  // claude-code:deepseek is another account than claude-code), tell each group once.
  private limitReached(agent: AgentRow, err: string, limit: UsageLimit): void {
    const runtime = agent.runtime ?? 'claude-code';
    const until = limit.resetsAt ? Math.max(limit.resetsAt, Date.now()) + LIMITS.usageLimitMarginMs : Date.now() + LIMITS.usageLimitRetryMs;
    let l = this.limited.get(runtime);
    if (!l || l.until < until) {
      if (l) clearTimeout(l.timer);
      const timer = setTimeout(() => this.liftLimit(runtime), until - Date.now());
      timer.unref?.();
      l = { until, waiting: l?.waiting ?? new Set(), told: l?.told ?? new Set(), timer };
      this.limited.set(runtime, l);
    }
    l.waiting.add(agent.id);
    const gid = agent.groupId;
    if (l.told.has(gid)) return;
    l.told.add(gid);
    const when = limit.resetsAt
      ? `预计 ${fmtClock(until)} 恢复，到时自动继续（这期间服务重启的话，发一条消息即可）`
      : `${fmtAge(until - Date.now())}后自动再试`;
    // The owner on another account can hand the work to someone else.
    const owner = this.store.owner(gid);
    const ownerElsewhere = owner && owner.id !== agent.id && this.runtimeOf(owner.id) !== runtime ? owner : null;
    this.tellCreators(gid, `⏸ ${agent.name} 的账号额度用完了（${err.slice(0, 120)}），${when}。想马上再试就发一条消息 @ 它。${ownerElsewhere ? `已请群主 ${ownerElsewhere.name} 看要不要换人接手。` : ''}`);
    if (ownerElsewhere && this.countRound(gid)) this.wake(ownerElsewhere.id);
  }

  // The reset time came, or a person asked again: wake whoever was held
  // (except `wokenAnyway`, about to be woken by the caller).
  private liftLimit(runtime: string, wokenAnyway?: string): void {
    const l = this.limited.get(runtime);
    if (!l) return;
    clearTimeout(l.timer);
    this.limited.delete(runtime);
    for (const id of l.waiting) {
      if (id === wokenAnyway) continue;
      try { this.wake(id); } catch { /* left the group meanwhile */ }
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
      this.cancelListen(groupId);
      this.judging.get(groupId)?.abort();
      this.judging.delete(groupId);
      // A turn writes its last state into the group when it ends: wait for that.
      const end = Date.now() + LIMITS.deleteWaitMs;
      while (agents.some(id => this.running.has(id) || this.starting.has(id))) {
        if (Date.now() > end) throw new HttpError(409, 'AI 还在收尾，请稍后再删除');
        await new Promise(r => setTimeout(r, 50));
      }
      const keptBranches = await this.workspaces.removeAll(groupId, this.store.listWorktrees(groupId));
      this.store.deleteGroup(groupId);
      this.reminded.delete(groupId);
      this.budgetNoticed.delete(groupId);
      return { keptBranches };
    } finally {
      for (const id of agents) { this.closing.delete(id); this.queued.delete(id); this.failures.delete(id); }
      for (const l of this.limited.values()) { for (const id of agents) l.waiting.delete(id); l.told.delete(groupId); }
    }
  }

  isRunning(memberId: string): boolean {
    return this.running.has(memberId);
  }

  isQuiet(): boolean {
    return this.running.size === 0 && this.starting.size === 0 && this.unclaimed.size === 0 && this.queued.size === 0
      && this.listenTimers.size === 0 && this.judging.size === 0;
  }

  budgetChanged(gid: string): void {
    this.budgetNoticed.delete(gid);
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
  permissionChanged(gid: string, tier: PermissionTier, by: string): void {
    for (const card of this.store.pendingApprovalsIn(gid)) {
      const a = card.meta.approval!;
      if (a.kind === 'member') continue;
      if (tier === 'full' && a.kind !== 'outside') this.decide(a.id, true, `${by}（完全授权）`);
      if (tier === 'bypass') this.decide(a.id, true, `${by}（全部放行）`);
      if (tier === 'readonly') this.decide(a.id, false, `${by}（切换为只读）`);
    }
  }

  // Settle a permission request: workspace rules first (reads, worktree
  // redirects, dir locks), then the group's tier and rules. Every decision
  // except routine workspace reads is written to the audit log.
  private permit(groupId: string, memberId: string, workspace: Workspace, dirs: TurnDirs, req0: ApprovalRequest): Promise<{ allow: boolean; message?: string }> {
    const roots = [...workspace.dirs.map(d => d.path), ...this.store.listWorktrees(groupId).map(w => w.path), ...(dirs.readRoots ?? [])];
    // Claude Code reports a "blocked path" for file commands even inside the
    // working dirs; only a path outside every workspace dir is really outside.
    const req = req0.blockedPath && insideAny(req0.blockedPath, roots) ? { ...req0, blockedPath: undefined } : req0;
    const detail = req.blockedPath ? `${summarizeTool(req.tool, req.input)}（工作区外：${req.blockedPath}）` : summarizeTool(req.tool, req.input);
    const canEdit = dirs.editsAllowed && this.store.permission(groupId) !== 'readonly';
    const auto = this.workspaces.autoDecide(groupId, workspace, dirs, req, canEdit);
    if (auto) {
      if (!auto.allow) this.store.audit(groupId, { memberId, tool: req.tool, detail, level: 'workspace', reason: auto.message ?? '', decision: 'auto-deny', decidedBy: null });
      return Promise.resolve(auto);
    }
    const d = decide(this.store.permission(groupId), this.store.listRules(groupId), req, roots);
    if (d.kind === 'allow') {
      this.store.audit(groupId, { memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: d.byRule ? 'rule' : 'auto-allow', decidedBy: d.byRule ? `规则「${d.byRule}」` : null });
      return Promise.resolve({ allow: true });
    }
    if (d.kind === 'deny') {
      this.store.audit(groupId, { memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'auto-deny', decidedBy: null });
      return Promise.resolve({ allow: false, message: d.message });
    }
    const auditId = this.store.audit(groupId, { memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'pending', decidedBy: null });
    return this.askApproval(groupId, memberId, req, detail, d.reason, d.approvalKind, d.rule, auditId);
  }

  // ---- a member's session: start over, or compact ----

  resetSession(memberId: string, by: Member): Message {
    const agent = this.store.getAgent(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId)) throw new HttpError(409, `${agent.name} 正在工作，先停止它`);
    this.store.setAgentSession(memberId, null);
    this.store.setLastSeen(memberId, 0);
    this.store.setContext(memberId, null);
    return this.store.systemNotice(agent.groupId, `${by.name} 让 ${agent.name} 重新开始会话：下一轮从最近的群消息和任务看板开始`);
  }

  async compact(memberId: string, by: Member): Promise<void> {
    const agent = this.store.getAgent(memberId);
    if (this.running.has(memberId) || this.starting.has(memberId)) throw new HttpError(409, `${agent.name} 正在工作，等它这一轮结束`);
    if (!agent.sessionId) throw new HttpError(400, `${agent.name} 还没有会话，不需要压缩`);
    const adapter = this.adapters[runtimeKind(agent.runtime ?? 'claude-code')];
    if (!adapter?.compact) throw new HttpError(400, `${agent.name} 的运行方式不支持手动压缩；可以「重开会话」`);
    const group = this.store.getGroup(agent.groupId, '');
    const cwd = this.store.getWorkspace(group.workspaceId).dirs[0]?.path ?? process.cwd();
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
      const r = await adapter.compact({ runtime: agent.runtime ?? 'claude-code', model: agent.model ?? '', sessionId: agent.sessionId, cwd, signal: abort.signal });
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

  // Definitions the owner could pull in: effective, usable, not in the group yet.
  // Built-in roles are not offered (the built-in one is the captain, picked by people).
  invitable(groupId: string, workspace: Workspace): AgentDefInfo[] {
    if (!this.defs) return [];
    const names = new Set(this.store.members(groupId).map(m => m.name));
    return this.defs.library.library(workspace, this.defs.models).agents
      .filter(a => !a.shadowedBy && a.scope !== 'builtin' && !a.problems.length && a.model && !names.has(a.name));
  }

  // Models the owner may create members on: marked "owner may use" and available here.
  ownerModels(): AgentModel[] {
    if (!this.defs) return [];
    return this.defs.models.all().map(m => this.defs!.models.get(m.id)!).filter(m => m?.ownerUse && this.defs!.models.available(m));
  }

  private ownerActions(groupId: string, owner: Member, workspace: Workspace): OwnerActions {
    const creators = () => this.store.creatorMembers(groupId);
    const mention = () => creators().map(c => '@' + c.name).join(' ');
    const agents = () => this.store.members(groupId).filter(m => m.kind === 'agent');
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
    const join = (model: AgentModel, def: { id: string; snapshot: DefSnapshot }, notice: string): string => {
      if (agents().length >= LIMITS.maxAgents) throw new Error(`群里已经有 ${LIMITS.maxAgents} 个 AI 成员，不能再加。`);
      if (this.store.members(groupId).some(m => m.name === def.snapshot.name)) throw new Error(`群里已经有叫 ${def.snapshot.name} 的成员。`);
      const msgs = this.store.addAgents(groupId, [{ model, def }], owner, true);
      const n = this.store.systemNotice(groupId, `${notice} ${mention()}`.trim(), creators().map(c => c.id));
      this.hub.groupChanged(groupId, [...msgs, n]);
      return `${def.snapshot.name} 已加入群聊，现在可以在回复里 @${def.snapshot.name} 分派任务。`;
    };
    return {
      invite: async (member, reason) => {
        const g = this.store.getGroup(groupId, '');
        const list = this.invitable(groupId, workspace);
        const d = list.find(a => a.id === member || a.name === member.replace(/^@/, ''));
        if (!d) throw new Error(`没有可拉入的「${member}」。可以拉入：${list.map(a => a.name).join('、') || '（没有）'}。`);
        const model = this.defs!.models.get(d.model!)!;
        const snapshot: DefSnapshot = { scope: d.scope, name: d.name, description: d.description, access: d.access, avatar: d.avatar, instructions: d.instructions, skills: d.skills, model: model.id, effort: d.effort };
        return act(g.ownerInvite, `拉入 ${d.name}`, `${d.name}（${model.id}${d.effort ? ' · ' + d.effort : ''}${d.access === 'read' ? '，只读' : ''}）：${d.description}\n理由：${reason}`,
          () => join(model, { id: d.id, snapshot }, `👑 ${owner.name} 把 ${d.name} 拉进了群聊：${reason}`));
      },
      create: async (spec, reason) => {
        const g = this.store.getGroup(groupId, '');
        // The same checks for what the owner asked and for the creator's changes.
        const check = (s: NewMemberSpec, afterApproval: boolean) => {
          const name = s.name.trim();
          if (!NAME_RULE.test(name) || isReservedName(name)) throw new Error('成员名需要 1–32 个字符，不能有空格或 @，也不能叫 all / 所有人。');
          const taken = [...this.store.members(groupId).map(m => m.name), ...this.invitable(groupId, workspace).map(a => a.name)];
          if (taken.includes(name)) throw new Error(`已经有叫 ${name} 的成员或定义；可以直接拉入它，或换个名字。`);
          if (agents().filter(m => m.def?.scope === 'group').length >= LIMITS.maxCreated) throw new Error(`本群已经创建了 ${LIMITS.maxCreated} 个新成员，不能再创建；请人类把需要的保存下来或移出。`);
          // The creator may pick any available model; the owner only those marked "owner may use".
          const allowed = afterApproval ? (this.defs?.models.all() ?? []).map(m => this.defs!.models.get(m.id)!).filter(m => m && this.defs!.models.available(m)) : this.ownerModels();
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
        this.tellCreators(agent.groupId, `⏳ 群主 ${agent.name} 已经 ${age}没有任何输出，可能卡住了，可以在群顶部停止它。`);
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
    const workspace = this.store.getWorkspace(group.workspaceId);
    // A member from a definition file: read the file again (it may have changed).
    const def = this.refreshDefinition(memberId, workspace);
    const agent = this.store.getAgent(memberId);
    const runtime = agent.runtime ?? 'claude-code';
    const kind = runtimeKind(runtime);
    const adapter = this.adapters[kind];
    if (!adapter) {
      if (!this.unavailableNoticed.has(memberId)) {
        this.unavailableNoticed.add(memberId);
        this.post(groupId, `⚠ ${agent.name} 的运行方式（${runtime}）在这台电脑上不可用，它不会回复。`);
      }
      return;
    }

    const fresh = agent.lastSeenId === 0 || !agent.sessionId;
    const since = fresh ? 0 : agent.lastSeenId;
    const fetched = this.store.messagesAfter(groupId, since, fresh ? LIMITS.historyOnJoin : LIMITS.historyMax);
    const omitted = Math.max(0, this.store.countChatAfter(groupId, since) - fetched.length);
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
    const me = this.store.getMember(groupId, memberId);
    const dirs = await this.workspaces.prepare(group, me, workspace, { readOnly: def?.snapshot.access === 'read' });
    for (const w of dirs.warnings) this.post(groupId, `⚠ ${w}`);
    // Skills: Claude Code and Codex load them natively from a generated folder;
    // other runtimes get a list in the prompt and read SKILL.md themselves.
    const skills = def?.skills ?? [];
    const skillRoot = skills.length && (kind === 'claude-code' || kind === 'codex') ? this.skillRoot(skills) : undefined;
    dirs.readRoots = [...skills.map(s => s.dir), ...(skillRoot ? [skillRoot] : [])];
    if (this.store.storedState(groupId) === 'done') this.store.setStoredState(groupId, 'idle');

    // The group was deleted while this turn was being set up.
    if (this.closing.has(memberId)) { this.workspaces.release(memberId); return; }
    const lastId = history[history.length - 1]!.id;
    const turnStart = Date.now();
    const abort = new AbortController();
    const reply = this.store.startAgentMessage(groupId, memberId);
    const run: Running = { abort, messageId: reply.id, lastEventAt: Date.now(), waitingApprovals: 0, silentNotified: false, stoppedBy: null };
    this.running.set(memberId, run);
    started();
    this.store.setAgentState(memberId, 'busy');
    this.store.setLastSeen(memberId, lastId);
    this.hub.groupChanged(groupId, [reply]);

    const msg: Message = { ...reply };
    const tools: ToolCall[] = [];
    let segment = '';          // text of the current assistant message
    let lastSegment = '';      // text of the last assistant message that had any
    // Only the last assistant message is the runtime's answer. A report the agent
    // wrote before a later tool call (e.g. "mark the task done") would be lost, so
    // earlier messages long enough to be more than narration go in the reply too.
    const reports: string[] = [];
    const compose = (last: string) => [...reports, last.trim()]
      .filter((s, i, all) => s && all.indexOf(s) === i).join('\n\n');
    let dirty = false;
    let budgetExceeded = false;
    let usageLimit: UsageLimit | undefined;
    let savedAt = Date.now();
    const flush = () => {
      if (!dirty) return;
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
      ask: q => {
        if (asked) throw new Error('本轮已经问过一个问题了；等人类回答后再问下一个。');
        asked = q;
        return '问题会附在你这条回复下面，并通知对方；回答会作为一条新消息 @ 你。现在在回复里说明背景，然后结束本轮。';
      },
      owner: isOwner ? this.ownerActions(groupId, me, workspace) : undefined,
      // Feishu: lark-cli run here, as the user (see lark.ts), after the usual command approval.
      lark: {
        cwd: dirs.cwds[0] ?? process.cwd(),
        signal: abort.signal,
        approve: req => this.permit(groupId, memberId, workspace, dirs, { ...req, signal: abort.signal }),
      },
    });
    // ACP agents reach the group tools over MCP at a per-turn URL.
    const toolsReg = kind === 'acp' ? this.mcp?.register(ownTools) : undefined;
    const textFailures: string[] = [];

    try {
      const editsAllowed = dirs.editsAllowed && this.store.permission(groupId) !== 'readonly';
      const events = adapter.run({
        runtime,
        model: agent.model ?? '',
        effort: agent.effort ?? '',
        cwds: dirs.cwds,
        editsAllowed,
        writableDirs: editsAllowed ? [...dirs.trees.map(t => t.path), ...dirs.owned] : [],
        fullAccess: editsAllowed && this.store.permission(groupId) === 'bypass',
        prompt: renderPrompt({
          me, groupName: group.name, members, ownerId: group.ownerId, creators: this.store.creatorMembers(groupId),
          dirLines: dirs.lines, conflicts: dirs.conflicts, usesWorktrees: dirs.trees.length > 0, permission: this.store.permission(groupId),
          tasks: group.tasks, history, fresh,
          updatedInstructions: def?.instructionsChanged && !fresh ? def.snapshot.instructions : undefined,
          skillList: skills.length && !skillRoot ? skills : undefined,
          owner: isOwner ? {
            invite: group.ownerInvite, create: group.ownerCreate,
            invitable: group.ownerInvite === 'deny' ? [] : this.invitable(groupId, workspace).map(a => `- ${a.name}（${a.id}，${DEF_SCOPE_LABEL[a.scope]}）：${a.description || '（没有说明）'}（${a.model}${a.effort ? ' · ' + a.effort : ''}${a.access === 'read' ? '，只读' : ''}）`),
            models: group.ownerCreate === 'deny' ? [] : this.ownerModels().map(describeModel),
          } : undefined,
          listening: isOwner ? listening : undefined,
          omitted,
          canReadFull, canAsk, goal: group.goal, decisions: group.decisions,
          lark: !larkCli() ? undefined : kind !== 'codex' || codexRev(4) ? 'tool' : 'restart',
        }),
        systemAppend: systemAppend(agent.name, def?.snapshot, kind),
        skillRoot,
        resumeId: agent.sessionId,
        signal: abort.signal,
        // The runtime stops a turn past this, and Claude Code tells the model how much is left.
        // Infinity: neither the turn nor the group has a limit.
        budgetUsd: Math.min(group.turnBudgetUsd > 0 ? group.turnBudgetUsd : Infinity, group.budgetUsd > 0 ? group.budgetUsd - group.spentUsd : Infinity),
        tools: ownTools,
        toolsUrl: toolsReg?.url,
        approve: req => this.permit(groupId, memberId, workspace, dirs, req),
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
      if (msg.status === 'done' && !run.stoppedBy && dirs.trees.length) {
        const touched = this.store.listTasks(groupId)
          .filter(t => t.assigneeId === memberId && (t.updatedAt >= turnStart || t.status === 'doing'))
          .map(t => `#${t.id} ${t.title}`);
        outcomes = await this.workspaces.finish(group, me, dirs, msg.body, touched);
      }
    } catch (err) {
      msg.status = 'error';
      msg.meta = { ...msg.meta, error: String((err as Error)?.message ?? err).slice(0, 500) };
    } finally {
      clearInterval(timer);
      toolsReg?.release();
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
        const missing = members.filter(m => q.toIds.includes(m.id) && !new RegExp(`@${escapeRe(m.name)}(?=$|[^\\w.\\-])`, 'u').test(msg.body));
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
        this.workspaces.release(memberId);
        this.running.delete(memberId);
        this.store.setAgentState(memberId, 'idle');
        this.hub.groupChanged(groupId);
        if (this.queued.delete(memberId)) this.wake(memberId);
        return;
      }
      if (msg.status === 'done' && !msg.body.trim()) msg.body = '（没有文字回复）';
      const saved = this.store.finishMessage(msg);
      if (saved.status !== 'done') await this.workspaces.afterFailure(group, me, dirs).catch(() => {});
      this.workspaces.release(memberId);
      this.running.delete(memberId);
      this.store.setAgentState(memberId, 'idle');
      this.store.setLastSeen(memberId, saved.id);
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
      if (o.kind === 'merged') {
        const files = o.files.slice(0, 6).join('、') + (o.files.length > 6 ? ` 等 ${o.files.length} 个文件` : '');
        // The text is what AIs and notifications read; meta.merge lets people open the diff.
        const merge = { repo: o.tree.repo, base: o.base, tip: o.sha, memberId, files: o.stats };
        const n = this.store.systemNotice(gid, `🔀 已把 ${name} 的改动合并到 ${repo}：${files}（${o.sha.slice(0, 7)}）`, [], { merge });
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
            ? `⚠ ${name} 的改动和 ${repo} 主目录的最新改动冲突：${files}。冲突留在 ${name} 的工作副本里，已请 ${name} 解决，解决后自动合并`
            : `⚠ ${name} 的工作副本里还有没解决的冲突：${files}。请 ${name} 继续解决`);
          if (this.countRound(gid)) this.wake(memberId);
        } else if (owner && owner.id !== memberId) {
          this.post(gid, `⚠ ${name} 两次没能解决 ${repo} 的合并冲突（${files}），已交给群主 ${owner.name} 协调`);
          if (this.countRound(gid)) this.wake(owner.id);
        } else {
          this.tellCreators(gid, `⚠ ${name} 多次没能解决 ${repo} 的合并冲突（${files}），需要你处理。`);
        }
      } else if (o.kind === 'blocked') {
        this.tellCreators(gid, `⚠ 无法把 ${name} 的改动合并到 ${o.tree.repo}：${o.reason}。改动保留在分支 ${o.tree.branch}。处理好主目录后，让 ${name} 再完成一轮即可自动重试合并。`);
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
      this.limitReached(agent, err, usageLimit);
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
      this.tellCreators(gid, `⚠ ${owner ? '群主 ' : ''}${agent.name} 出错：${err}。需要你处理`);
    }
  }

  private askApproval(groupId: string, memberId: string, req: ApprovalRequest, detail: string, reason: string,
    kind: Approval['kind'], rule: string | null, auditId: number): Promise<{ allow: boolean; message?: string }> {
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
