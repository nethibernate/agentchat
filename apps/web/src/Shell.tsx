import { useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { MAX_AGENT_ROUNDS, PERMISSION_TIERS } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, COLLAB, spaceOf, useStore } from './store.ts';
import { Chat } from './Chat.tsx';
import { GroupModal, MembersModal, WorkspaceModal } from './Modals.tsx';
import { MyAgentsModal } from './MyAgents.tsx';
import { NotificationBell } from './Notifications.tsx';
import { PermissionModal } from './Permissions.tsx';
import { AccountModal, TeamModal } from './Team.tsx';
import { LibraryModal } from './Library.tsx';
import { ModelsModal } from './Models.tsx';
import { SettingsModal } from './Settings.tsx';
import { GroupList } from './GroupList.tsx';
import { Inbox, useAllItems } from './Attention.tsx';
import { Avatar, useOutside } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop } from './desktop.ts';
import { useLayout, useTheme } from './theme/ThemeProvider.tsx';

// The frame: a nav rail (workspaces, the AI member library, models, team,
// settings, me), the group list, the main area, and an optional status bar.

export function Shell() {
  const me = useStore(s => s.me)!;
  const workspaces = useStore(s => s.workspaces);
  const groups = useStore(s => s.groups);
  const activeWs = useStore(s => s.activeWs);
  const activeGroup = useStore(s => s.activeGroup);
  const inbox = useStore(s => s.inbox);
  const modal = useStore(s => s.modal);
  const side = useStore(s => s.side);
  const layout = useLayout();
  const { theme } = useTheme();
  const isOwner = me.role === 'owner';
  const ws = workspaces.find(w => w.id === activeWs) ?? null;
  const collab = activeWs === COLLAB;
  const wsGroups = groups.filter(g => spaceOf(g) === activeWs);
  const collabUnread = groups.some(g => g.mode === 'collab' && (g.unread > 0 || g.state === 'need-user'));
  const close = actions.closeModal;
  const [listW, setListW] = useListWidth();

  const askNotify = () => {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  };

  return (
    <div className={`app list-${layout.groupList} with-head-${layout.groupHeader} ${layout.statusBar ? 'has-status' : ''} ${side?.kind === 'diff' ? 'diff-open' : ''} ${inbox || activeGroup ? 'in-group' : ''}`}
      data-layout={theme?.id} onClick={askNotify} style={listW ? { '--ac-list-w': `${listW}px` } as CSSProperties : undefined}>
      <nav className="rail" aria-label="导航">
        <div className="rail-ws">
          {workspaces.map(w => {
            const unread = groups.some(g => g.workspaceId === w.id && (g.unread > 0 || g.state === 'need-user'));
            return (
              <button key={w.id} className={`ws-item ${w.id === activeWs ? 'on' : ''}`} title={w.name} onClick={() => actions.selectWs(w.id)}>
                {w.name.slice(0, 1)}{unread && <span className="dot" />}
              </button>
            );
          })}
          <button className={`ws-item collab ${collab ? 'on' : ''}`} title="协作群：不属于任何工作区，每人的 AI 用自己的目录" onClick={() => actions.selectWs(COLLAB)}>
            <Icon name="users" />{collabUnread && <span className="dot" />}
          </button>
          {isOwner && <button className="ws-item add" title="新建工作区" onClick={() => actions.openModal('ws-new')}><Icon name="plus" /></button>}
        </div>
        <div className="rail-tools">
          <button className="rail-btn" title={isOwner ? 'AI 成员库：自定义 AI 成员（指令、模型、effort、技能）' : 'AI 角色：你自己的角色（指令、模型、effort），只有你能用和修改'} onClick={() => actions.openModal('library')}><Icon name="bot" /><span>{isOwner ? 'AI 成员' : 'AI 角色'}</span></button>
          <button className="rail-btn" title="我的 AI：用一个角色加上你的目录组成 AI，拉进协作群" onClick={() => actions.openModal('my-agents')}><Icon name="folder" /><span>我的 AI</span></button>
          {isOwner && <button className="rail-btn" title="模型标签：能力、价格、速度，群主可用哪些模型，旁听判断用哪个模型" onClick={() => actions.openModal('models')}><Icon name="tag" /><span>模型</span></button>}
          {isOwner && <button className="rail-btn" title="团队：邀请同事、管理账号、局域网共享" onClick={() => actions.openModal('team')}><Icon name="users" /><span>团队</span></button>}
          <button className="rail-btn" title={isOwner ? '设置：外观主题、本机工具、账号' : '设置：外观主题、账号'} onClick={() => actions.openModal('settings')}><Icon name="sliders" /><span>设置</span></button>
          <MeButton />
        </div>
      </nav>

      <aside className="sidebar">
        <header className="side-head">
          {collab ? (
            <div className="ws-switch">
              <span className="ws-mark"><Icon name="users" /></span>
              <span className="ws-text"><b>协作群</b><small>每人的 AI 用自己的目录</small></span>
            </div>
          ) : (
            <button className="ws-switch" title={ws ? `${ws.dirs.length} 个工作目录：\n${ws.dirs.map(d => d.path).join('\n')}` : undefined}
              onClick={() => isOwner && ws && actions.openModal('ws-edit')}>
              <span className="ws-mark">{ws?.name.slice(0, 1) ?? 'A'}</span>
              <span className="ws-text"><b>{ws?.name ?? '没有工作区'}</b><small>{ws ? `${ws.dirs.length} 个工作目录` : isOwner ? '先创建一个工作区' : '等待创建者把你拉进群聊'}</small></span>
              {isOwner && ws && <Icon name="sliders" />}
            </button>
          )}
          <NotificationBell />
        </header>
        {(collab || (isOwner && ws)) && <button className="new-group" onClick={() => actions.openModal('group')}><Icon name="plus" />{collab ? '新建协作群' : '新建群聊'}</button>}
        {(ws || collab) && <GroupList groups={wsGroups} />}
        {(ws || collab) && !wsGroups.length && <div className="empty-note">{collab
          ? '还没有协作群，点上面「新建协作群」开始，或等同事拉你加入'
          : `还没有群聊${isOwner ? '，点上面「新建群聊」开始' : ''}`}</div>}
        <ListResizer width={listW} onChange={setListW} />
      </aside>

      <div className="mobile-bar">
        <button onClick={() => actions.selectWs(activeWs ?? '')}><Icon name="left" />群聊</button>
      </div>

      {inbox ? <Inbox />
        : activeGroup ? <Chat groupId={activeGroup} />
        : <main className="chat empty-chat"><div className="empty-note big">{ws || collab ? '选择左侧的群聊开始' : isOwner ? '点左侧 ＋ 创建第一个工作区，或点左侧「协作群」' : '你还没有加入任何群聊'}</div></main>}

      {layout.statusBar && <StatusBar />}

      {modal === 'ws-new' && <WorkspaceModal onClose={close} />}
      {modal === 'ws-edit' && ws && <WorkspaceModal workspace={ws} onClose={close} />}
      {modal === 'group' && (ws || collab) && <GroupModal workspaceId={ws?.id ?? null} onClose={close} />}
      {modal === 'team' && <TeamModal onClose={close} />}
      {modal === 'account' && <AccountModal onClose={close} />}
      {modal === 'settings' && <SettingsModal onClose={close} />}
      {modal === 'env' && <SettingsModal initialTab="env" onClose={close} />}
      {modal === 'members' && activeGroup && <MembersModal groupId={activeGroup} onClose={close} onLibrary={() => actions.openModal('library')} />}
      {modal === 'library' && <LibraryModal workspaceId={isOwner ? ws?.id : undefined} onClose={close} />}
      {modal === 'my-agents' && <MyAgentsModal onClose={close} onLibrary={() => actions.openModal('library')} />}
      {modal === 'models' && <ModelsModal onClose={close} />}
      {modal === 'permissions' && activeGroup && <PermissionModal groupId={activeGroup} onClose={close} />}
      <Toasts />
    </div>
  );
}

// The group list's width: the theme's by default; dragged wider or narrower,
// it is kept on this computer for every theme.
const LIST_W_KEY = 'agentchat.listWidth';
const LIST_MIN = 180, LIST_MAX = 480;
const clampListW = (w: number) => Math.round(Math.min(LIST_MAX, Math.max(LIST_MIN, w)));

function useListWidth(): [number | null, (w: number | null) => void] {
  const [w, setW] = useState<number | null>(() => {
    try { const v = Number(localStorage.getItem(LIST_W_KEY)); return v ? clampListW(v) : null; } catch { return null; }
  });
  const set = (v: number | null) => {
    const next = v === null ? null : clampListW(v);
    setW(next);
    try { if (next === null) localStorage.removeItem(LIST_W_KEY); else localStorage.setItem(LIST_W_KEY, String(next)); } catch { /* storage off */ }
  };
  return [w, set];
}

function ListResizer({ width, onChange }: { width: number | null; onChange: (w: number | null) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const current = () => width ?? ref.current?.parentElement?.getBoundingClientRect().width ?? 232;
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget, app = el.closest('.app');
    const startX = e.clientX, startW = current();
    el.setPointerCapture(e.pointerId);
    app?.classList.add('resizing');
    const move = (ev: globalThis.PointerEvent) => onChange(startW + ev.clientX - startX);
    const up = () => {
      app?.classList.remove('resizing');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === 'ArrowLeft') { e.preventDefault(); onChange(current() - step); }
    if (e.key === 'ArrowRight') { e.preventDefault(); onChange(current() + step); }
  };
  return (
    <div ref={ref} className="list-resizer" role="separator" aria-orientation="vertical" aria-label="调整群聊列表宽度"
      aria-valuemin={LIST_MIN} aria-valuemax={LIST_MAX} aria-valuenow={Math.round(current())} tabIndex={0}
      title="拖动调整宽度，双击恢复默认" onPointerDown={onPointerDown} onDoubleClick={() => onChange(null)} onKeyDown={onKeyDown} />
  );
}

function MeButton() {
  const me = useStore(s => s.me)!;
  const online = useStore(s => s.online);
  const mode = useStore(s => s.colorMode);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useOutside(box, open, () => setOpen(false));
  return (
    <div className="me-wrap" ref={box}>
      <button className="me-btn" title={`${me.name} · ${me.role === 'owner' ? '创建者' : '成员'} · ${online ? '已连接' : '重新连接中…'}`} onClick={() => setOpen(!open)}>
        <Avatar m={{ name: me.name, kind: 'human' }} online={online} />
      </button>
      {open && (
        <div className="menu me-menu">
          <div className="menu-head"><b>{me.name}</b><small>{me.role === 'owner' ? '创建者' : '成员'} · {online ? '已连接' : '重新连接中…'}</small></div>
          <div className="menu-modes" role="radiogroup" aria-label="颜色模式">
            {([['system', 'monitor', '跟随系统'], ['light', 'sun', '浅色'], ['dark', 'moon', '深色']] as const).map(([m, icon, label]) => (
              <button key={m} role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} title={label} onClick={() => actions.setColorMode(m).catch(e => alert(e.message))}>
                <Icon name={icon} /><span>{label}</span>
              </button>
            ))}
          </div>
          <button onClick={() => { setOpen(false); actions.openModal('settings'); }}><Icon name="palette" />外观与主题</button>
          {me.role === 'owner' && <button onClick={() => { setOpen(false); actions.openModal('env'); }}><Icon name="terminal" />本机工具检测</button>}
          <button onClick={() => { setOpen(false); actions.openModal('account'); }}><Icon name="key" />账号与密码</button>
          {desktop?.openConnect && <button title={`现在连着 ${location.host}`} onClick={() => { setOpen(false); desktop!.openConnect!(); }}><Icon name="monitor" />连接服务器…</button>}
          <button onClick={async () => { await api('POST', '/api/logout'); location.reload(); }}><Icon name="logout" />退出登录</button>
        </div>
      )}
    </div>
  );
}

// One line at the bottom: connection, the open group's permission, rounds,
// spend, how many AIs are working, how many things wait for me.
function StatusBar() {
  const online = useStore(s => s.online);
  const g = useStore(s => s.groups.find(x => x.id === s.activeGroup));
  const groups = useStore(s => s.groups);
  const items = useAllItems();
  const working = groups.reduce((n, x) => n + x.members.filter(m => m.state === 'busy').length, 0);
  const filled = g && g.budgetUsd > 0 ? Math.min(10, Math.round((g.spentUsd / g.budgetUsd) * 10)) : 0;
  return (
    <footer className="statusbar">
      <span className={online ? 'on' : 'off'}><i className="lamp" />{online ? '已连接' : '重新连接中…'}</span>
      {g && <button onClick={() => actions.openModal('permissions')}><Icon name="shield" />权限 {PERMISSION_TIERS[g.permission].label}</button>}
      <span className="grow" />
      {g && <span title="没有人类发言时 AI 连续的轮次">轮次 {Math.min(g.rounds, MAX_AGENT_ROUNDS)}/{MAX_AGENT_ROUNDS}</span>}
      {g && (
        <button title="本群花费 / 预算" onClick={() => actions.openModal('budget')}>
          ${g.spentUsd.toFixed(2)} / {g.budgetUsd > 0 ? `$${g.budgetUsd}` : '不限'}
          {g.budgetUsd > 0 && <span className="budget-cells">{Array.from({ length: 10 }, (_, i) => <i key={i} className={i < filled ? 'f' : ''} />)}</span>}
        </button>
      )}
      {working > 0 && <span><span className="spin" />{working} 运行中</span>}
      {items.length > 0 && <button className="attn" onClick={() => actions.openInbox()}><Icon name="alert" />{items.length} 等你处理</button>}
    </footer>
  );
}

function Toasts() {
  const toasts = useStore(s => s.toasts);
  return (
    <div className="toasts" aria-live="polite">
      {toasts.map(t => (
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => { actions.dismiss(t.id); actions.openGroup(t.groupId); }}>
          <b>{t.title}</b><span>{t.body.split('\n')[0]!.slice(0, 80)}</span>
        </div>
      ))}
    </div>
  );
}
