import type { AgentRow, Store } from '../store.ts';
import type { UsageLimit } from './adapter.ts';

// Per-(computer, runtime) account usage-limit cooldown tracker.
// One person's laptop hitting a Claude/Codex plan limit pauses only members
// sharing that same computer + runtime, and wakes them automatically on reset.

interface Limited {
  until: number;
  waiting: Set<string>;
  told: Set<string>;
  timer: NodeJS.Timeout;
}

export interface UsageLimitDeps {
  store: Store;
  timings: () => { retryMs: number; marginMs: number };
  fmtAge: (ms: number) => string;
  fmtClock: (t: number) => string;
  tellAgentOwner: (gid: string, memberId: string, text: string) => void;
  countRound: (gid: string) => boolean;
  wake: (memberId: string) => void;
}

export class UsageLimitTracker {
  private limited = new Map<string, Limited>();

  constructor(private deps: UsageLimitDeps) {}

  keyFor(memberId: string, runtime = this.deps.store.getAgent(memberId).runtime ?? 'claude-code'): string {
    return `${this.deps.store.nodeOfMember(memberId) ?? 'hub'}:${runtime}`;
  }

  // Returns true if the member's runtime on its computer is cooling down.
  hold(memberId: string): boolean {
    const l = this.limited.get(this.keyFor(memberId));
    if (!l) return false;
    l.waiting.add(memberId);
    return true;
  }

  record(agent: AgentRow, err: string, limit: UsageLimit): void {
    const runtime = agent.runtime ?? 'claude-code';
    const key = this.keyFor(agent.id, runtime);
    const { retryMs, marginMs } = this.deps.timings();
    const until = limit.resetsAt ? Math.max(limit.resetsAt, Date.now()) + marginMs : Date.now() + retryMs;
    let l = this.limited.get(key);
    if (!l || l.until < until) {
      if (l) clearTimeout(l.timer);
      const timer = setTimeout(() => this.lift(key), until - Date.now());
      timer.unref?.();
      l = { until, waiting: l?.waiting ?? new Set(), told: l?.told ?? new Set(), timer };
      this.limited.set(key, l);
    }
    l.waiting.add(agent.id);
    const gid = agent.groupId;
    if (l.told.has(gid)) return;
    l.told.add(gid);
    const when = limit.resetsAt
      ? `预计 ${this.deps.fmtClock(until)} 恢复，到时自动继续（这期间服务重启的话，发一条消息即可）`
      : `${this.deps.fmtAge(until - Date.now())}后自动再试`;
    // The owner on another account (or another computer) can hand the work to someone else.
    const owner = this.deps.store.owner(gid);
    const ownerElsewhere = owner && owner.id !== agent.id && this.keyFor(owner.id) !== key ? owner : null;
    this.deps.tellAgentOwner(gid, agent.id, `⏸ ${agent.name} 的账号额度用完了（${err.slice(0, 120)}），${when}。想马上再试就发一条消息 @ 它。${ownerElsewhere ? `已请群主 ${ownerElsewhere.name} 看要不要换人接手。` : ''}`);
    if (ownerElsewhere && this.deps.countRound(gid)) this.deps.wake(ownerElsewhere.id);
  }

  // The reset time came, or a person asked again: wake whoever was held
  // (except `wokenAnyway`, about to be woken by the caller).
  lift(key: string, wokenAnyway?: string): void {
    const l = this.limited.get(key);
    if (!l) return;
    clearTimeout(l.timer);
    this.limited.delete(key);
    for (const id of l.waiting) {
      if (id === wokenAnyway) continue;
      try { this.deps.wake(id); } catch { /* left the group meanwhile */ }
    }
  }

  dropMember(memberId: string): void {
    for (const l of this.limited.values()) l.waiting.delete(memberId);
  }

  dropGroup(groupId: string, memberIds: string[]): void {
    for (const l of this.limited.values()) {
      for (const id of memberIds) l.waiting.delete(id);
      l.told.delete(groupId);
    }
  }

  close(): void {
    for (const l of this.limited.values()) clearTimeout(l.timer);
    this.limited.clear();
  }
}
