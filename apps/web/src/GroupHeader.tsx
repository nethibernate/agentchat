import { useEffect, useRef, useState } from 'react';
import { canManageGroup, MAX_AGENT_ROUNDS, memberDescription, PERMISSION_TIERS, type Group, type Member, type Message } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { liveStep } from './Process.tsx';
import { PhaseChip, memberStatus } from './Collab.tsx';
import { ApprovalCard, PinBar, needsMe, useMineItems } from './Attention.tsx';
import { Avatar, Mosaic, deleteGroup, stopAgent, useOutside, working } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { useLayout } from './theme/ThemeProvider.tsx';

// The top of a group, in the shape the theme picks:
//   title  name, goal, budget and who is working (A)
//   tabs   open groups as editor tabs + a breadcrumb with the goal (B)
//   crew   a bar with one card per AI: what it is doing, approvals on it (C, E)
//   im     an IM header + a pinned "things wait for you" line (D)

export const STATE_TEXT: Record<Group['state'], string> = { idle: '空闲', running: '处理中', 'need-user': '需要你处理', done: '已完成' };

export function GroupHeader({ g, messages, onDrawer }: { g: Group; messages: Message[] | undefined; onDrawer: () => void }) {
  const { groupHeader } = useLayout();
  if (groupHeader === 'tabs') return <TabsHeader g={g} />;
  if (groupHeader === 'crew') return <CrewHeader g={g} messages={messages} />;
  if (groupHeader === 'im') return <ImHeader g={g} messages={messages} onDrawer={onDrawer} />;
  return <TitleHeader g={g} messages={messages} />;
}

// ---- shared bits ----

function TitleEditor({ group }: { group: Group }) {
  const [v, setV] = useState(group.name);
  useEffect(() => setV(group.name), [group.name, group.id]);
  const save = async () => {
    const name = v.trim();
    if (!name || name === group.name) return setV(group.name);
    try { await api('PATCH', `/api/groups/${group.id}`, { name }); }
    catch (e) { alert((e as Error).message); setV(group.name); }
  };
  // The input is as wide as its text: a hidden copy of the text in the same
  // grid cell sets the width, so what comes after the name sits right after it.
  return (
    <span className="title-fit">
      <span className="group-title title-sizer" aria-hidden="true">{v || ' '}</span>
      <input className="group-title" value={v} title="点击修改群名" maxLength={60} aria-label="群名"
        onChange={e => setV(e.target.value)} onBlur={save} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} />
    </span>
  );
}

export function StatePill({ g }: { g: Group }) {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const mine = useMineItems(g).length;
  const forMe = needsMe(g, me, users);
  const label = g.state === 'need-user'
    ? (mine ? `${mine} 件等你处理` : forMe ? STATE_TEXT[g.state] : '等待成员处理')
    : STATE_TEXT[g.state];
  return (
    <span className={`state-pill ${g.state}`}>
      {g.state === 'running' && <span className="spin" />}<i className="dot" />
      {label}
    </span>
  );
}

export function PermissionButton({ g }: { g: Group }) {
  return (
    <button className={`perm-btn ${g.permission}`} title="群权限：权限档位、始终允许、群主能做什么、操作记录" onClick={() => actions.openModal('permissions')}>
      <Icon name="shield" />{PERMISSION_TIERS[g.permission].label}
    </button>
  );
}

// Rounds and spend, with the budget button for the creator.
export function Meters({ g, variant }: { g: Group; variant?: 'stats' }) {
  const me = useStore(s => s.me)!;
  const canManage = canManageGroup(g, me);
  const maxR = g.maxRounds ?? MAX_AGENT_ROUNDS;
  const roundsWarn = maxR > 0 && g.rounds >= maxR;
  const spentWarn = g.budgetUsd > 0 && g.spentUsd >= g.budgetUsd;
  const budget = g.budgetUsd > 0 ? `$${g.budgetUsd}` : '不限';
  const roundsShown = maxR > 0 ? Math.min(g.rounds, maxR) : g.rounds;
  const roundsCap = maxR > 0 ? `/${maxR}` : '/不限';
  const roundsTip = maxR > 0 ? '没有人类发言时 AI 连续的轮次，达到上限自动暂停' : '没有人类发言时 AI 连续的轮次；未设轮次上限';
  if (variant === 'stats') {
    return (
      <>
        <div className={`stat ${roundsWarn ? 'warn' : ''}`} title={roundsTip}><b>{roundsShown}<small>{roundsCap}</small></b><span>自主轮次</span></div>
        <span className="stat-sep" />
        <div className={`stat ${spentWarn ? 'warn' : ''}`} title={g.budgetUsd > 0 ? '本群累计花费 / 预算，达到预算自动暂停' : '本群累计花费；没有预算上限'}>
          <b>${g.spentUsd.toFixed(2)}<small>/{budget}</small></b>
          <span>花费{canManage && <> · <button className="link-btn" onClick={() => actions.openModal('budget')}>调整</button></>}</span>
        </div>
      </>
    );
  }
  return (
    <span className="meters">
      <span className={roundsWarn ? 'c-warn' : ''} title={roundsTip}><Icon name="activity" />自主轮次 {roundsShown}{roundsCap}</span>
      <span className={spentWarn ? 'c-warn' : ''} title={g.budgetUsd > 0 ? '本群累计花费 / 预算' : '本群累计花费；没有预算上限'}><Icon name="coins" />${g.spentUsd.toFixed(2)} / {budget}</span>
      {canManage && <button className="link-btn" onClick={() => actions.openModal('budget')}>调整</button>}
    </span>
  );
}

// "前端开发 改 ReportPage.tsx · 第 6 步 [■]" for each AI at work.
export function LiveChips({ g, messages }: { g: Group; messages: Message[] | undefined }) {
  const busy = g.members.filter(m => m.state === 'busy');
  if (!busy.length) return null;
  return (
    <span className="live-chips">
      {busy.map(m => {
        const wait = (g.approvals ?? []).find(a => a.memberId === m.id);
        const text = liveStep(working(messages, m.id), wait) ?? '处理中';
        return (
          <span key={m.id} className={`live-chip ${wait ? 'wait' : ''}`} title={text}>
            <span className="spin" /><b>{m.name}</b><span className="live-text">{text}</span>
            <button className="stop" title={`停止 ${m.name}`} onClick={() => stopAgent(g.id, m.id)}><Icon name="stop" /></button>
          </span>
        );
      })}
    </span>
  );
}

// Add member, delete group, … for the creator.
export function HeaderActions({ g, extra }: { g: Group; extra?: React.ReactNode }) {
  const me = useStore(s => s.me)!;
  const canManage = canManageGroup(g, me);
  const searching = useStore(s => s.side?.kind === 'search');
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  useOutside(box, open, () => setOpen(false));
  const toggleCollabFlow = async () => {
    setOpen(false);
    try { await api('PATCH', `/api/groups/${g.id}`, { collabFlow: !g.collabFlow }); }
    catch (e) { alert((e as Error).message); }
  };
  return (
    <span className="head-actions">
      {extra}
      <button className={`icon-btn${searching ? ' on' : ''}`} title="搜索本群消息" onClick={() => actions.showSide(searching ? null : { kind: 'search' })}><Icon name="search" /></button>
      <button className="icon-btn narrow-only" title="任务、成员与目标" onClick={() => actions.toggleInspector()}><Icon name="sidebar" /></button>
      <button className="icon-btn" title={canManage ? '添加成员（拉 AI 或邀请同事）' : '拉 AI 进群'} onClick={() => actions.openModal('members')}><Icon name="userplus" /></button>
      <span className="more-wrap" ref={box}>
        <button className="icon-btn" title="更多" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="more" /></button>
        {open && (
          <div className="menu">
            <button onClick={() => { setOpen(false); actions.openModal('permissions'); }}><Icon name="shield" />群权限与操作记录</button>
            {canManage && <button onClick={() => { setOpen(false); actions.openModal('budget'); }}><Icon name="coins" />预算与轮次</button>}
            <button onClick={() => { setOpen(false); actions.openModal('move-folder'); }}><Icon name="folder" />移动到分组…</button>
            {canManage && <button onClick={toggleCollabFlow}><Icon name="flag" />{g.collabFlow ? '关闭四阶段流程' : '开启四阶段流程'}</button>}
            {canManage && <button className="danger" onClick={() => { setOpen(false); deleteGroup(g); }}><Icon name="trash" />删除群聊</button>}
          </div>
        )}
      </span>
    </span>
  );
}

function Goal({ g }: { g: Group }) {
  if (!g.goal) return null;
  return <p className="group-goal" title={g.goal}><Icon name="target" /><span>{g.goal}</span></p>;
}

function Faces({ g }: { g: Group }) {
  const users = useStore(s => s.users);
  const online = new Set(users.filter(u => u.online).map(u => u.id));
  return (
    <span className="faces">
      {g.members.slice(0, 7).map(m => <Avatar key={m.id} m={m} size="sm" owner={m.id === g.ownerId}
        online={m.kind === 'human' ? !!m.userId && online.has(m.userId) : undefined} />)}
      {g.members.length > 7 && <span className="faces-more">+{g.members.length - 7}</span>}
    </span>
  );
}

// ---- title (A) ----

function TitleHeader({ g, messages }: { g: Group; messages: Message[] | undefined }) {
  return (
    <header className="group-head head-title">
      <div className="head-row">
        <TitleEditor group={g} /><StatePill g={g} /><PhaseChip g={g} />
        <span className="head-right"><Faces g={g} /><HeaderActions g={g} /></span>
      </div>
      <Goal g={g} />
      <div className="head-meta"><PermissionButton g={g} /><Meters g={g} /><LiveChips g={g} messages={messages} /></div>
    </header>
  );
}

// ---- tabs (B) ----

function TabsHeader({ g }: { g: Group }) {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const tabs = useStore(s => s.tabs);
  const groups = useStore(s => s.groups);
  const folder = useStore(s => s.folders.find(f => f.id === g.folderId));
  const open = tabs.map(id => groups.find(x => x.id === id)).filter((x): x is Group => !!x);
  return (
    <header className="group-head head-tabs">
      <nav className="tab-strip" role="tablist">
        {open.map(t => {
          const need = needsMe(t, me, users);
          return (
            <div key={t.id} role="tab" aria-selected={t.id === g.id} className={`tab ${t.id === g.id ? 'on' : ''} ${t.state}`} onClick={() => actions.openGroup(t.id)}>
              <Icon name="hash" /><span className="tab-name">{t.name}</span>
              {(need || t.unread > 0) && <i className="tab-dot" title={need ? '需要你处理' : '有新消息'} />}
              <button className="tab-x" title="关闭标签" onClick={e => { e.stopPropagation(); actions.closeTab(t.id); }}><Icon name="x" /></button>
            </div>
          );
        })}
      </nav>
      <div className="crumbs">
        <span className="crumb">{folder ? `${folder.icon ? `${folder.icon} ` : ''}${folder.name}` : '全部群聊'}</span><Icon name="right" /><TitleEditor group={g} />
        {g.goal && <span className="crumb-goal" title={g.goal}><b>目标</b>{g.goal}</span>}
        <HeaderActions g={g} />
      </div>
    </header>
  );
}

// ---- crew (C, E) ----

function CrewHeader({ g, messages }: { g: Group; messages: Message[] | undefined }) {
  const agents = g.members.filter(m => m.kind === 'agent').sort((a, b) => (a.id === g.ownerId ? -1 : b.id === g.ownerId ? 1 : 0));
  const humans = g.members.filter(m => m.kind === 'human');
  const users = useStore(s => s.users);
  const me = useStore(s => s.me)!;
  const canManage = canManageGroup(g, me);
  const { attention } = useLayout();
  const asksHere = attention.includes('crew');
  return (
    <header className="group-head head-crew band">
      <div className="band-top">
        <Mosaic g={g} />
        <div className="band-title">
          <div className="band-name"><TitleEditor group={g} /><StatePill g={g} /><PhaseChip g={g} /></div>
          <Goal g={g} />
        </div>
        <div className="band-stats"><Meters g={g} variant="stats" /><PermissionButton g={g} /><HeaderActions g={g} /></div>
      </div>
      <div className="crew">
        {agents.map(m => <CrewCard key={m.id} g={g} m={m} messages={messages} asks={asksHere} />)}
        {!agents.length && <div className="crew-card empty">群里还没有 AI。<button className="link-btn" onClick={() => actions.openModal('members')}>添加 AI 成员</button></div>}
        <div className="crew-card humans">
          {humans.map(h => {
            const u = users.find(x => x.id === h.userId);
            const desc = memberDescription(h);
            return <div key={h.id} className="human-row" title={desc ? `${h.name}：${desc}` : h.name}><Avatar m={h} size="xs" /><span>{h.name}</span><i className={`presence ${u?.online ? 'on' : ''}`} /></div>;
          })}
          <button className="crew-add" onClick={() => actions.openModal('members')}><Icon name="userplus" />{canManage ? '添加成员' : '拉 AI 进群'}</button>
        </div>
      </div>
    </header>
  );
}

function CrewCard({ g, m, messages, asks }: { g: Group; m: Member; messages: Message[] | undefined; asks: boolean }) {
  const owner = m.id === g.ownerId;
  const ask = asks ? (g.approvals ?? []).find(a => a.memberId === m.id) : undefined;
  const st = memberStatus(m, g);
  const live = m.state === 'busy' ? liveStep(working(messages, m.id), ask) : null;
  const c = m.context;
  const pct = c ? (c.window === 100 ? c.used : Math.round((c.used / c.window) * 100)) : null;
  const sub = [m.def?.modelId ?? m.model ?? m.name, m.effort, m.def?.access === 'read' ? '只读' : null].filter(Boolean).join(' · ');
  const now = live ?? st.text;
  const about = m.duty || memberDescription(m);
  return (
    <div className={`crew-card ${ask ? 'ask' : ''} ${m.state === 'busy' ? 'busy' : ''}`}>
      {owner && <span className="crew-crown"><Icon name="crown" />群主</span>}
      <div className="crew-top">
        <Avatar m={m} size="sm" />
        <div className="crew-id" title={about ? `${m.name}：${about}` : m.name}><b>{m.name}</b><small>{sub}</small></div>
        {m.state === 'busy' && !ask && <button className="icon-btn crew-stop" title={`停止 ${m.name}`} onClick={() => stopAgent(g.id, m.id)}><Icon name="stop" /></button>}
      </div>
      {ask ? <>
        <div className="crew-now hot"><i className="lamp" /><span>{ask.kind === 'member' ? `想${ask.tool}` : ask.reason ? `想${ask.reason}` : '请求批准'}</span></div>
        <ApprovalCard a={ask} g={g} compact />
      </> : (
        <div className={`crew-now ${m.state === 'busy' ? 'run' : st.cls === 'c-warn' ? 'hot' : ''}`}>
          <i className="lamp" /><span title={m.duty && !live ? `${now}
职责：${m.duty}` : now}>{now}</span>
          <button className="link-btn crew-log" title={`它每一轮做了什么${pct === null ? '' : ` · 上下文已用 ${pct}%`}`} onClick={() => actions.showSide({ kind: 'member', id: m.id })}>
            {pct !== null && <span className={`crew-ctx ${pct >= 80 ? 'hi' : ''}`}>{pct}%</span>}记录
          </button>
        </div>
      )}
      {!ask && pct !== null && <span className="crew-ctx-line" aria-hidden="true"><i style={{ width: `${Math.min(100, pct)}%` }} /></span>}
    </div>
  );
}

// ---- im (D) ----

function ImHeader({ g, messages, onDrawer }: { g: Group; messages: Message[] | undefined; onDrawer: () => void }) {
  const agents = g.members.filter(m => m.kind === 'agent').length;
  const owner = g.members.find(m => m.id === g.ownerId);
  return (
    <header className="group-head head-im">
      <div className="head-row">
        <Mosaic g={g} />
        <div className="im-title">
          <div className="im-name"><TitleEditor group={g} /><StatePill g={g} /><PhaseChip g={g} /></div>
          <small>{g.members.length} 位成员 · {agents} 个 AI{owner ? ` · 群主 ${owner.name}` : ''}</small>
        </div>
        <HeaderActions g={g} />
      </div>
      <PinBar g={g} onOpen={onDrawer} />
      <div className="head-meta"><LiveChips g={g} messages={messages} /><PermissionButton g={g} /><Meters g={g} /></div>
    </header>
  );
}
