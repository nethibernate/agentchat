import { useEffect, useState } from 'react';
import type { Group, Member, Question } from '@agentchat/shared';
import { COLLAB_PHASES, phaseName } from '@agentchat/shared';
import { api } from './api.ts';
import { getState, useStore } from './store.ts';
import { Icon } from './Icon.tsx';

// People and AIs working together: questions AIs ask people (ask_human), the
// group's goal and what has been decided, and what each AI member is up to.

// ---- questions ----

export function activeQuestionTargets(q: Question, g: Group, users: { id: string; disabled?: boolean }[]): Member[] {
  return g.members.filter(m => q.toIds.includes(m.id) && (!m.userId || !users.find(u => u.id === m.userId)?.disabled));
}

export function canAnswerQuestion(
  q: Question,
  g: Group,
  me: { id: string } | null | undefined,
  users: { id: string; disabled?: boolean }[],
): boolean {
  if (!me) return false;
  const active = activeQuestionTargets(q, g, users);
  if (active.length === 0) return true;
  const myMember = g.members.find(m => m.userId === me.id);
  return !!myMember && q.toIds.includes(myMember.id);
}

// Options to click (one, or several when the AI allows it), and words of one's own.
export function QuestionCard({ q, messageId, g, compact }: { q: Question; messageId: number; g: Group; compact?: boolean }) {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const [picked, setPicked] = useState<number[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const asker = g.members.find(m => m.id === q.askerId)?.name ?? 'AI';
  // Keep original target name(s) in the card header even if an account was later disabled.
  const to = q.toIds.map(id => g.members.find(m => m.id === id)?.name).filter(Boolean).join('、');
  const activeTargets = activeQuestionTargets(q, g, users);
  const waitTo = activeTargets.map(m => m.name).join('、') || to || '指定成员';
  const canAnswer = canAnswerQuestion(q, g, me, users);
  const send = async (skip = false) => {
    setBusy(true);
    try { await api('POST', `/api/messages/${messageId}/answer`, skip ? { skip: true } : { choices: picked, text }); }
    catch (e) { alert((e as Error).message); }
    finally { setBusy(false); }
  };
  const toggle = (i: number) => setPicked(p => (q.multi ? (p.includes(i) ? p.filter(x => x !== i) : [...p, i]) : p[0] === i ? [] : [i]));

  if (q.state !== 'pending') {
    const a = q.answer;
    return (
      <div className={`question done ${compact ? 'compact' : ''}`}>
        <div className="q-head"><Icon name="help" /><span>{q.question}</span></div>
        <div className="q-res">{q.state === 'skipped' ? '已选择不回答' : a && <><Icon name="check" />{a.by} 回答：{[...a.choices.map(i => q.options[i]?.label ?? '?'), a.text].filter(Boolean).join('；')}</>}</div>
      </div>
    );
  }
  return (
    <div className={`question ${compact ? 'compact' : ''}`}>
      <div className="q-head">
        <Icon name="help" /><span><b>{asker}</b> 问{to ? ` ${to}` : ''}</span>
        {q.multi && <span className="tag">可多选</span>}
      </div>
      <div className="q-text">{q.question}</div>
      {q.options.length > 0 && (
        <div className="q-opts" role={canAnswer ? (q.multi ? 'group' : 'radiogroup') : undefined}>
          {q.options.map((o, i) => canAnswer ? (
            <button key={i} className={`q-opt ${picked.includes(i) ? 'on' : ''}`} role={q.multi ? 'checkbox' : 'radio'} aria-checked={picked.includes(i)} onClick={() => toggle(i)}>
              <span className={`q-mark ${q.multi ? 'multi' : ''} ${picked.includes(i) ? 'on' : ''}`} />
              <span><b>{o.label}</b>{o.description && <small>{o.description}</small>}</span>
            </button>
          ) : (
            <div key={i} className="q-opt readonly">
              <span className={`q-mark ${q.multi ? 'multi' : ''}`} />
              <span><b>{o.label}</b>{o.description && <small>{o.description}</small>}</span>
            </div>
          ))}
        </div>
      )}
      {canAnswer ? (
        <>
          <textarea className="q-input" rows={1} value={text} maxLength={2000}
            placeholder={q.options.length ? '补充说明，或者不选、直接写你的回答（可不填）' : '写下你的回答'} onChange={e => setText(e.target.value)} />
          <div className="btns">
            <button className="btn primary" disabled={busy || (!picked.length && !text.trim())} onClick={() => send()}>回答</button>
            <button className="link-btn" disabled={busy} title="不回答这个问题；它会从「待回答」里移走" onClick={() => send(true)}>不回答</button>
          </div>
        </>
      ) : (
        <div className="q-wait">等待 {waitTo} 回答</div>
      )}
    </div>
  );
}

// ---- goal and decisions ----

export function GoalSection({ g, part = 'both' }: { g: Group; part?: 'goal' | 'decisions' | 'both' }) {
  const [editing, setEditing] = useState(false);
  const [goal, setGoal] = useState(g.goal ?? '');
  const [decision, setDecision] = useState('');
  const [all, setAll] = useState(false);
  useEffect(() => { if (!editing) setGoal(g.goal ?? ''); }, [g.goal, g.id, editing]);
  const saveGoal = async () => {
    try { await api('PATCH', `/api/groups/${g.id}`, { goal: goal.trim() }); setEditing(false); } catch (e) { alert((e as Error).message); }
  };
  const addDecision = async () => {
    if (!decision.trim()) return;
    try { await api('POST', `/api/groups/${g.id}/decisions`, { text: decision.trim() }); setDecision(''); } catch (e) { alert((e as Error).message); }
  };
  const decisions = g.decisions ?? [];
  const shown = all ? decisions : decisions.slice(-5);
  return (
    <div className="goal-sec">
      {part !== 'decisions' && <>
      <h4>群目标 <small>每轮都给 AI 看</small></h4>
      {editing ? (
        <div className="goal-edit">
          <textarea rows={3} value={goal} maxLength={1000} autoFocus placeholder="要做成什么、做到什么程度算完成" onChange={e => setGoal(e.target.value)} />
          <div className="btns"><button className="btn primary" onClick={saveGoal}>保存</button><button className="btn ghost" onClick={() => setEditing(false)}>取消</button></div>
        </div>
      ) : (
        <button className={`goal-text ${g.goal ? '' : 'muted'}`} title="点击修改" onClick={() => setEditing(true)}>{g.goal || '还没有目标，点击写一个（群主也可以写）'}</button>
      )}
      </>}
      {part !== 'goal' && <>
      {part === 'both' && <h4 className="dec-h">已定的事 <small>新加入或重新开始的 AI 会看到</small></h4>}
      {!decisions.length && <div className="muted small">定下方案、口径时，群主会记在这里；你也可以自己记。</div>}
      {decisions.length > shown.length && <button className="link-btn" onClick={() => setAll(true)}>还有 {decisions.length - shown.length} 条更早的</button>}
      <ul className="decisions">
        {shown.map(d => <li key={d.messageId}><span>{d.text}</span><small>{d.by}</small></li>)}
      </ul>
      <div className="dec-add">
        <input value={decision} maxLength={500} placeholder="记一条已经定下来的事" onChange={e => setDecision(e.target.value)} onKeyDown={e => e.key === 'Enter' && !e.nativeEvent.isComposing && addDecision()} />
        <button className="btn ghost" disabled={!decision.trim()} onClick={addDecision}>记下</button>
      </div>
      </>}
    </div>
  );
}

// ---- the phases a collaboration group goes through ----

// The four phases as steps; anyone in the group may move it on or back (the
// owner AI usually does, with set_goal).
export function PhaseSection({ g }: { g: Group }) {
  const [busy, setBusy] = useState(false);
  const go = async (phase: number) => {
    setBusy(true);
    try { await api('PATCH', `/api/groups/${g.id}`, { phase }); } catch (e) { alert((e as Error).message); } finally { setBusy(false); }
  };
  const cur = g.phase ?? 0;
  const now = cur ? COLLAB_PHASES[cur - 1]! : null;
  return (
    <div className="phase-sec">
      <ol className="phases">
        {COLLAB_PHASES.map((p, i) => {
          const n = i + 1;
          return (
            <li key={p.name} className={n < cur ? 'past' : n === cur ? 'on' : ''}>
              <button disabled={busy || n === cur} title={`${n === cur ? '当前阶段' : `进入阶段 ${n}`}——完成条件：${p.exit}`}
                onClick={() => confirm(`把本群${n < cur ? '退回' : '推进'}到阶段 ${phaseName(n)}？群里会有一条通知。`) && go(n)}>
                <i>{n < cur ? <Icon name="check" /> : n}</i><span>{p.name}</span>
              </button>
            </li>
          );
        })}
      </ol>
      <div className="phase-exit">
        {now ? <>完成条件：{now.exit}{cur < COLLAB_PHASES.length && <button className="link-btn" disabled={busy} onClick={() => go(cur + 1)}>进入下一阶段</button>}</>
          : <>还没开始。群主会在弄清需求时进入阶段 1；也可以<button className="link-btn" disabled={busy} onClick={() => go(1)}>现在开始</button></>}
      </div>
    </div>
  );
}

export function PhaseChip({ g }: { g: Group }) {
  if (!g.collabFlow || !g.phase) return null;
  return <span className="phase-chip" title={`完成条件：${COLLAB_PHASES[g.phase - 1]!.exit}`}>阶段 {phaseName(g.phase)}</span>;
}

// ---- what an AI member is up to ----

export function memberStatus(m: Member, g: Group): { text: string; cls: string } {
  if (m.kind !== 'agent') return { text: '', cls: '' };
  const queued = (g.queued ?? []).includes(m.id);
  if ((g.approvals ?? []).some(a => a.memberId === m.id)) return { text: '等批准', cls: 'c-warn' };
  if (m.state === 'busy') return { text: queued ? '处理中，之后还有消息' : '处理中', cls: 'c-run' };
  if (queued) return { text: '排队中', cls: 'c-run' };
  if (m.node && !m.node.online) return { text: `${m.node.name} 离线`, cls: 'c-err' };
  const rtList = m.nodeId ? getState().nodeCatalogs[m.nodeId]?.runtimes : getState().catalog.runtimes;
  const rt = rtList?.find(r => r.runtime === (m.runtime ?? 'claude-code'));
  if (rt && !rt.available) return { text: '不可用', cls: 'c-err' };
  if ((g.questions ?? []).some(q => q.askerId === m.id)) return { text: '等人回答', cls: 'c-warn' };
  return { text: '空闲', cls: '' };
}
