import type { Group, Message } from '@agentchat/shared';
import { actions, useStore } from './store.ts';
import { plainLine } from './RichText.tsx';
import { InboxRow, itemsOf } from './Attention.tsx';
import { Avatar, Mosaic, when } from './parts.tsx';
import { STATE_TEXT } from './GroupHeader.tsx';
import { Icon } from './Icon.tsx';
import { useLayout } from './theme/ThemeProvider.tsx';

// The groups of the current workspace, in the shape the theme picks:
//   grouped        sections by state, a dot per group (A)
//   tree           an explorer tree with a status glyph (B)
//   cards          a card per group with faces and task progress (C)
//   conversations  an IM list with a mosaic picture, pinned "待处理" on top (D, E)

const STATE_ORDER = { 'need-user': 0, running: 1, idle: 2, done: 3 } as const;
// Groups waiting on a person first, then busy ones; the server's order (latest activity) within each.
export const sortGroups = (gs: Group[]) =>
  gs.map((g, i) => ({ g, i })).sort((a, b) => STATE_ORDER[a.g.state] - STATE_ORDER[b.g.state] || a.i - b.i).map(x => x.g);

export function preview(g: Group, m: Message | null): string {
  if (!m) return '';
  if (m.kind === 'system') return plainLine(m.body).replace(/^[⚠⏸⏳⏰✅🔀🚀📌👑🎯]️?\s*/u, '');
  const who = g.members.find(x => x.id === m.senderId)?.name ?? '已退出';
  return `${who}：${m.status === 'error' ? '出错 · ' : ''}${plainLine(m.body)}`;
}

// What the list says under a group's name: what waits for me first, else who is working, else the last message.
function lastLine(g: Group): string {
  const items = itemsOf(g);
  const a = items.filter(i => i.kind === 'approval').length, q = items.length - a;
  if (a) return `${a} 个请求等你批准`;
  if (q) {
    const it = items.find(i => i.kind === 'question');
    const who = it?.kind === 'question' ? g.members.find(m => m.id === it.q.askerId)?.name ?? 'AI' : 'AI';
    return it?.kind === 'question' ? `${who} 问：${it.q.question}` : `${q} 个问题等回答`;
  }
  return preview(g, g.lastMessage);
}

function Progress({ g }: { g: Group }) {
  if (!g.tasks.length) return null;
  const n = (s: string) => g.tasks.filter(t => t.status === s).length;
  const pct = (k: number) => `${(k / g.tasks.length) * 100}%`;
  return (
    <span className="g-prog" title={`${n('done')} / ${g.tasks.length} 个任务完成`}>
      <span className="bar"><i className="done" style={{ width: pct(n('done')) }} /><i className="doing" style={{ width: pct(n('doing')) }} /><i className="blocked" style={{ width: pct(n('blocked')) }} /></span>
      <span className="g-prog-n">{n('done')}/{g.tasks.length}</span>
    </span>
  );
}

function Badge({ g }: { g: Group }) {
  const n = itemsOf(g).length;
  if (g.state === 'need-user' && n) return <span className="g-label hot">{n} 待处理</span>;
  if (g.state === 'running') return <span className="g-label run">处理中</span>;
  if (g.state === 'done') return <span className="g-label ok">已完成</span>;
  return null;
}

export function GroupList({ groups }: { groups: Group[] }) {
  const { groupList, attention } = useLayout();
  const active = useStore(s => s.activeGroup);
  const inbox = useStore(s => s.inbox);
  const sorted = sortGroups(groups);
  const on = (g: Group) => g.id === active && !inbox;
  const open = (g: Group) => actions.openGroup(g.id);

  if (groupList === 'grouped') {
    const sections = (['need-user', 'running', 'idle', 'done'] as const).map(s => [s, sorted.filter(g => g.state === s)] as const).filter(([, l]) => l.length);
    return (
      <ul className="group-list list-grouped">
        {attention.includes('inbox') && <InboxRow />}
        {sections.map(([s, list]) => (
          <li key={s} className="g-sec-wrap">
            <div className="g-sec">{s === 'need-user' ? '等你处理' : STATE_TEXT[s]}</div>
            <ul>
              {list.map(g => (
                <li key={g.id} className={`g ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
                  <i className="g-dot" /><span className="g-name">{g.name}</span>
                  <span className="g-time">{g.lastMessage ? when(g.lastMessage.createdAt) : ''}</span>
                  <span className="g-last">{lastLine(g)}</span>
                  {g.unread > 0 && <span className="badge">{g.unread}</span>}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    );
  }

  if (groupList === 'tree') {
    const glyph = (g: Group) => g.state === 'running' ? <span className="spin" /> : g.state === 'need-user' ? (g.approvals?.length ? '●' : '?') : g.state === 'done' ? <Icon name="check" /> : '○';
    return (
      <ul className="group-list list-tree">
        {attention.includes('inbox') && <InboxRow />}
        {sorted.map(g => (
          <li key={g.id} className={`row ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)} title={lastLine(g)}>
            <span className="st">{glyph(g)}</span><span className="nm">{g.name}</span>
            {g.state === 'need-user' && itemsOf(g).length > 0 && <span className="meta">{g.approvals?.length ? `${g.approvals.length} 待批` : '等回答'}</span>}
            {g.unread > 0 && <span className="ub">{g.unread}</span>}
          </li>
        ))}
      </ul>
    );
  }

  if (groupList === 'cards') {
    return (
      <ul className="group-list list-cards">
        {attention.includes('inbox') && <InboxRow />}
        {sorted.map(g => (
          <li key={g.id} className={`gc ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
            <div className="gc-top"><b>{g.name}</b><Badge g={g} />{!['need-user', 'running', 'done'].includes(g.state) && <span className="g-label">空闲</span>}{g.unread > 0 && <span className="badge">{g.unread}</span>}</div>
            <div className="gc-last">{lastLine(g)}</div>
            {(g.members.length > 0 || g.tasks.length > 0) && (
              <div className="gc-foot">
                <span className="faces">{g.members.filter(m => m.kind === 'agent').slice(0, 5).map(m => <Avatar key={m.id} m={m} size="xs" />)}</span>
                <Progress g={g} />
              </div>
            )}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul className="group-list list-conversations">
      {attention.includes('inbox') && <InboxRow />}
      {sorted.map(g => (
        <li key={g.id} className={`cv ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
          <Mosaic g={g} />
          <span className="cv-name"><span className="cv-n">{g.name}</span><Badge g={g} /></span>
          <span className="cv-time">{g.lastMessage ? when(g.lastMessage.createdAt) : ''}</span>
          <span className="cv-last">{lastLine(g)}</span>
          {g.unread > 0 && <span className="badge">{g.unread}</span>}
          <Progress g={g} />
        </li>
      ))}
    </ul>
  );
}
