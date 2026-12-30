import { attachmentSummary, memberDescription, type Member, type Message } from '@agentchat/shared';
import type { Store } from '../store.ts';
import type { Triage, TriageInput } from './triage.ts';

// Debounces bursts of un-@ human chat in multi-person groups and asks the
// triage model (or the owner directly) whether the owner should join in.

export interface ListenDeps {
  store: Store;
  triage: (owner: Member) => Triage | null;
  timings: () => { debounceMs: number; timeoutMs: number };
  overBudget: (g: { budgetUsd: number; spentUsd: number }) => boolean;
  wakeListening: (ownerId: string, reason: string) => void;
}

export class ListenScheduler {
  private timers = new Map<string, { timer: NodeJS.Timeout; fromId: number }>();
  private judging = new Map<string, AbortController>();

  constructor(private deps: ListenDeps) {}

  schedule(gid: string, msgId: number): void {
    const prev = this.timers.get(gid);
    if (prev) clearTimeout(prev.timer);
    const fromId = prev?.fromId ?? msgId;
    const timer = setTimeout(() => {
      this.timers.delete(gid);
      void this.judge(gid, fromId).catch(err => console.error('listening:', err));
    }, this.deps.timings().debounceMs);
    timer.unref?.();
    this.timers.set(gid, { timer, fromId });
  }

  cancel(gid: string, abortInFlight = false): void {
    const l = this.timers.get(gid);
    if (l) { clearTimeout(l.timer); this.timers.delete(gid); }
    if (abortInFlight) {
      this.judging.get(gid)?.abort();
      this.judging.delete(gid);
    }
  }

  isQuiet(): boolean {
    return this.timers.size === 0 && this.judging.size === 0;
  }

  close(): void {
    for (const l of this.timers.values()) clearTimeout(l.timer);
    this.timers.clear();
    for (const a of this.judging.values()) a.abort();
    this.judging.clear();
  }

  private async judge(gid: string, fromId: number): Promise<void> {
    const { store } = this.deps;
    const owner = store.owner(gid);
    if (!owner) return;
    const members = store.members(gid);
    const byId = new Map(members.map(m => [m.id, m]));
    const fresh = store.messagesAfter(gid, fromId - 1, 200)
      .filter(m => m.kind === 'text' && m.status === 'done' && byId.get(m.senderId ?? '')?.kind === 'human' && !m.mentions.length);
    const last = fresh[fresh.length - 1];
    if (!last) return;
    const seen = () => store.getAgent(owner.id).lastSeenId >= store.messageSeq(last.id);
    if (seen()) return;                              // woken for something else since: it read them
    const group = store.getGroup(gid, '');
    if (!group.listen || this.deps.overBudget(group)) return;
    // Also stop triaging when the owner AI itself has exhausted its per-group cap.
    const ownerCap = owner.groupBudgetUsd ?? 0;
    if (ownerCap > 0 && store.memberSpent(owner.id) >= ownerCap) return;
    const triage = this.deps.triage(owner);
    if (!triage) { this.deps.wakeListening(owner.id, ''); return; }

    const name = (id: string | null) => byId.get(id ?? '')?.name ?? '（已离开的成员）';
    const bodyOf = (m: Message) => {
      const att = m.meta.attachments?.length ? attachmentSummary(m.meta.attachments) : '';
      return [m.body.trim(), att].filter(Boolean).join('\n');
    };
    const input: TriageInput = {
      groupName: group.name,
      ownerName: owner.name,
      people: members.filter(m => m.kind === 'human').map(m => {
        const d = memberDescription(m).replace(/\s+/g, ' ').trim().slice(0, 40);
        return d ? `${m.name}（${d}）` : m.name;
      }),
      agents: members.filter(m => m.kind === 'agent' && m.id !== owner.id).map(m => ({
        name: m.name,
        about: (memberDescription(m) || m.model || '').replace(/\s+/g, ' ').trim().slice(0, 200),
      })),
      tasks: group.tasks.filter(t => t.status !== 'done').map(t => `#${t.id} ${t.title}（${t.assigneeId ? name(t.assigneeId) : '未分配'}，${t.status}）`),
      earlier: store.messagesBefore(gid, fromId, 12).filter(m => m.kind === 'text' && m.status === 'done')
        .map(m => ({ sender: name(m.senderId), ai: byId.get(m.senderId ?? '')?.kind === 'agent', body: bodyOf(m) })),
      fresh: fresh.map(m => ({ sender: name(m.senderId), body: bodyOf(m) })),
    };
    this.judging.get(gid)?.abort();
    const abort = new AbortController();
    this.judging.set(gid, abort);
    const timer = setTimeout(() => abort.abort(), this.deps.timings().timeoutMs);
    let verdict: { join: boolean; reason: string };
    try {
      const r = await triage(input, abort.signal);
      store.addUnlistedSpend(gid, r.costUsd);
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
    if (verdict.join && store.owner(gid)?.id === owner.id && !seen()) this.deps.wakeListening(owner.id, verdict.reason);
  }
}
