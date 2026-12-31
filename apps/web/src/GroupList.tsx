import { attachmentSummary, type Group, type GroupFolder, type Message, type ThemeLayout } from '@agentchat/shared';
import { actions, useStore } from './store.ts';
import { plainLine } from './RichText.tsx';
import { InboxRow, itemsOf, mineItemsOf, needsMe, useMineItems } from './Attention.tsx';
import { Avatar, Mosaic, when } from './parts.tsx';
import { STATE_TEXT } from './GroupHeader.tsx';
import { Icon } from './Icon.tsx';
import { assignFolderColors } from './folder-ui.ts';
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
  const text = plainLine(m.body);
  const att = m.meta.attachments?.length ? attachmentSummary(m.meta.attachments) : '';
  const summary = [text, att].filter(Boolean).join(' ');
  return `${who}：${m.status === 'error' ? '出错 · ' : ''}${summary}`;
}

// What the list says under a group's name: what waits for me first, else others waiting, else the last message.
export function lastLine(g: Group, me?: { id: string; role: string } | null, users: { id: string; disabled?: boolean }[] = []): string {
  const mine = me ? mineItemsOf(g, me, users) : itemsOf(g);
  const a = mine.filter(i => i.kind === 'approval').length, q = mine.length - a;
  if (a) return `${a} 个请求等你批准`;
  if (q) {
    const it = mine.find(i => i.kind === 'question');
    const who = it?.kind === 'question' ? g.members.find(m => m.id === it.q.askerId)?.name ?? 'AI' : 'AI';
    return it?.kind === 'question' ? `${who} 问：${it.q.question}` : `${q} 个问题等回答`;
  }
  const all = itemsOf(g);
  if (all.length) {
    const it = all.find(i => i.kind === 'question');
    if (it?.kind === 'question') {
      const who = g.members.find(m => m.id === it.q.askerId)?.name ?? 'AI';
      const to = it.q.toIds.map(id => g.members.find(m => m.id === id)?.name).filter(Boolean).join('、');
      return `${who} 问${to ? ` ${to}` : ''}：${it.q.question}`;
    }
    return '等待成员批准';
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
  const mine = useMineItems(g).length;
  const total = itemsOf(g).length;
  if (g.state === 'need-user' && mine) return <span className="g-label hot">{mine} 待处理</span>;
  if (g.state === 'need-user' && total) return <span className="g-label">等成员</span>;
  if (g.state === 'running') return <span className="g-label run">处理中</span>;
  if (g.state === 'done') return <span className="g-label ok">已完成</span>;
  return null;
}

function GroupItemRows({
  groups, groupList, active, inbox,
}: {
  groups: Group[];
  groupList: ThemeLayout['groupList'];
  active: string | null;
  inbox: boolean;
}) {
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const on = (g: Group) => g.id === active && !inbox;
  const open = (g: Group) => actions.openGroup(g.id);

  if (groupList === 'grouped') {
    return (
      <>
        {groups.map(g => (
          <li key={g.id} className={`g ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
            <i className="g-dot" /><span className="g-name">{g.name}</span>
            <span className="g-time">{g.lastMessage ? when(g.lastMessage.createdAt) : ''}</span>
            <span className="g-last">{lastLine(g, me, users)}</span>
            {g.unread > 0 && <span className="badge">{g.unread}</span>}
          </li>
        ))}
      </>
    );
  }

  if (groupList === 'tree') {
    const glyph = (g: Group) => g.state === 'running' ? <span className="spin" /> : g.state === 'need-user' ? (g.approvals?.length ? '●' : '?') : g.state === 'done' ? <Icon name="check" /> : '○';
    return (
      <>
        {groups.map(g => {
          const mine = mineItemsOf(g, me, users);
          const mineApprovals = mine.filter(i => i.kind === 'approval').length;
          const meta = g.state === 'need-user' && itemsOf(g).length > 0
            ? (mine.length > 0 ? (mineApprovals ? `${mineApprovals} 待批` : '等回答') : '等成员')
            : null;
          return (
            <li key={g.id} className={`row ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)} title={lastLine(g, me, users)}>
              <span className="st">{glyph(g)}</span><span className="nm">{g.name}</span>
              {meta && <span className="meta">{meta}</span>}
              {g.unread > 0 && <span className="ub">{g.unread}</span>}
            </li>
          );
        })}
      </>
    );
  }

  if (groupList === 'cards') {
    return (
      <>
        {groups.map(g => (
          <li key={g.id} className={`gc ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
            <div className="gc-top"><b>{g.name}</b><Badge g={g} />{!['need-user', 'running', 'done'].includes(g.state) && <span className="g-label">空闲</span>}{g.unread > 0 && <span className="badge">{g.unread}</span>}</div>
            <div className="gc-last">{lastLine(g, me, users)}</div>
            {(g.members.length > 0 || g.tasks.length > 0) && (
              <div className="gc-foot">
                <span className="faces">{g.members.filter(m => m.kind === 'agent').slice(0, 5).map(m => <Avatar key={m.id} m={m} size="xs" />)}</span>
                <Progress g={g} />
              </div>
            )}
          </li>
        ))}
      </>
    );
  }

  return (
    <>
      {groups.map(g => (
        <li key={g.id} className={`cv ${g.state} ${on(g) ? 'on' : ''}`} onClick={() => open(g)}>
          <Mosaic g={g} />
          <span className="cv-name"><span className="cv-n">{g.name}</span><Badge g={g} /></span>
          <span className="cv-time">{g.lastMessage ? when(g.lastMessage.createdAt) : ''}</span>
          <span className="cv-last">{lastLine(g, me, users)}</span>
          {g.unread > 0 && <span className="badge">{g.unread}</span>}
          <Progress g={g} />
        </li>
      ))}
    </>
  );
}

export function GroupList({ groups }: { groups: Group[] }) {
  const { groupList, attention } = useLayout();
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const active = useStore(s => s.activeGroup);
  const inbox = useStore(s => s.inbox);
  const sorted = sortGroups(groups);

  if (groupList === 'grouped') {
    const sections = (['need-user', 'running', 'idle', 'done'] as const).map(s => [s, sorted.filter(g => g.state === s)] as const).filter(([, l]) => l.length);
    return (
      <ul className="group-list list-grouped">
        {attention.includes('inbox') && <InboxRow />}
        {sections.map(([s, list]) => (
          <li key={s} className="g-sec-wrap">
            <div className="g-sec">{s === 'need-user' ? (list.some(g => needsMe(g, me, users)) ? '等你处理' : '等待成员处理') : STATE_TEXT[s]}</div>
            <ul><GroupItemRows groups={list} groupList="grouped" active={active} inbox={inbox} /></ul>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <ul className={`group-list list-${groupList}`}>
      {attention.includes('inbox') && <InboxRow />}
      <GroupItemRows groups={sorted} groupList={groupList} active={active} inbox={inbox} />
    </ul>
  );
}

export const UNGROUPED_KEY = '__ungrouped__';

export function FolderTreeGroupList({
  groups,
  folders,
  query,
  collapsed,
  onToggle,
  onEditFolder,
  onNewGroupInFolder,
}: {
  groups: Group[];
  folders: GroupFolder[];
  query: string;
  collapsed: Record<string, boolean>;
  onToggle: (key: string) => void;
  onEditFolder: (folder: GroupFolder) => void;
  onNewGroupInFolder: (folderId: string | null) => void;
}) {
  const { groupList, attention } = useLayout();
  const me = useStore(s => s.me);
  const users = useStore(s => s.users);
  const active = useStore(s => s.activeGroup);
  const inbox = useStore(s => s.inbox);
  const colors = assignFolderColors(folders);
  const q = query.trim().toLowerCase();
  const matchGroup = (g: Group) => !q || g.name.toLowerCase().includes(q) || lastLine(g, me, users).toLowerCase().includes(q);
  const folderIds = new Set(folders.map(f => f.id));

  let visibleSections = 0;
  const folderNodes = folders.map(f => {
    const allIn = groups.filter(g => g.folderId === f.id);
    const folderMatch = !!q && f.name.toLowerCase().includes(q);
    const shown = q ? (folderMatch ? allIn : allIn.filter(matchGroup)) : allIn;
    if (q && !folderMatch && !shown.length) return null;
    visibleSections++;
    const closed = !q && !!collapsed[f.id];
    const color = colors.get(f.id) ?? 'blue';
    const statList = q ? shown : allIn;
    const need = statList.filter(g => needsMe(g, me, users)).length;
    const unread = statList.reduce((n, g) => n + g.unread, 0);
    const busy = statList.filter(g => g.state === 'running').length;
    const sorted = sortGroups(shown);
    return (
      <li key={f.id} className="ft-sec">
        <div className={`ft-head ${closed ? 'closed' : ''}`}>
          <button type="button" className="ft-toggle" aria-expanded={!closed}
            title={`${f.name}（${statList.length} 个群聊${need ? ` · ${need} 个待处理` : ''}）`}
            onClick={() => onToggle(f.id)}>
            <Icon name={closed ? 'right' : 'down'} className="ft-caret" />
            {f.icon ? <span className="ft-ico">{f.icon}</span> : <i className={`ft-dot fc-${color}`} />}
            <span className="ft-name">{f.name}</span>
            {need > 0 && <span className="ft-attn" title={`${need} 个群等你处理`}>{need}</span>}
            {need === 0 && unread > 0 && closed && <i className="ft-unread-dot" title={`${unread} 条未读`} />}
            {need === 0 && busy > 0 && closed && <span className="spin ft-spin" title={`${busy} 个群处理中`} />}
            <span className="ft-cnt">{statList.length}</span>
          </button>
          <span className="ft-acts">
            <button type="button" className="ft-act" title={`在「${f.name}」新建群聊`} aria-label={`在「${f.name}」新建群聊`}
              onClick={() => onNewGroupInFolder(f.id)}><Icon name="plus" /></button>
            <button type="button" className="ft-act" title={`编辑或删除「${f.name}」`} aria-label={`编辑或删除「${f.name}」`}
              onClick={() => onEditFolder(f)}><Icon name="edit" /></button>
          </span>
        </div>
        {!closed && (
          sorted.length > 0 ? (
            <ul className="ft-children">
              <GroupItemRows groups={sorted} groupList={groupList} active={active} inbox={inbox} />
            </ul>
          ) : (
            <div className="ft-empty">
              <span>暂无群聊</span>
              <button type="button" className="link-btn" onClick={() => onNewGroupInFolder(f.id)}>新建</button>
            </div>
          )
        )}
      </li>
    );
  });

  const allUngrouped = groups.filter(g => !g.folderId || !folderIds.has(g.folderId));
  const shownUngrouped = q ? allUngrouped.filter(matchGroup) : allUngrouped;
  let ungroupedNode = null;
  if (shownUngrouped.length > 0) {
    visibleSections++;
    const closed = !q && !!collapsed[UNGROUPED_KEY];
    const statList = q ? shownUngrouped : allUngrouped;
    const need = statList.filter(g => needsMe(g, me, users)).length;
    const unread = statList.reduce((n, g) => n + g.unread, 0);
    const busy = statList.filter(g => g.state === 'running').length;
    const sorted = sortGroups(shownUngrouped);
    ungroupedNode = (
      <li key={UNGROUPED_KEY} className="ft-sec ungrouped">
        <div className={`ft-head ${closed ? 'closed' : ''}`}>
          <button type="button" className="ft-toggle" aria-expanded={!closed}
            title={`未分组（${statList.length} 个群聊）`}
            onClick={() => onToggle(UNGROUPED_KEY)}>
            <Icon name={closed ? 'right' : 'down'} className="ft-caret" />
            <span className="ft-name muted">未分组</span>
            {need > 0 && <span className="ft-attn" title={`${need} 个群等你处理`}>{need}</span>}
            {need === 0 && unread > 0 && closed && <i className="ft-unread-dot" title={`${unread} 条未读`} />}
            {need === 0 && busy > 0 && closed && <span className="spin ft-spin" title={`${busy} 个群处理中`} />}
            <span className="ft-cnt">{statList.length}</span>
          </button>
          <span className="ft-acts">
            <button type="button" className="ft-act" title="新建未分组群聊" aria-label="新建未分组群聊"
              onClick={() => onNewGroupInFolder(null)}><Icon name="plus" /></button>
          </span>
        </div>
        {!closed && (
          <ul className="ft-children">
            <GroupItemRows groups={sorted} groupList={groupList} active={active} inbox={inbox} />
          </ul>
        )}
      </li>
    );
  }

  return (
    <ul className={`group-list list-${groupList} folder-tree`}>
      {attention.includes('inbox') && <InboxRow />}
      {folderNodes}
      {ungroupedNode}
      {q && visibleSections === 0 && (
        <li className="ft-no-match">没有匹配「{query.trim()}」的分组或群聊</li>
      )}
    </ul>
  );
}
