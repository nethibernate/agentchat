import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import { canManageGroup, MAX_AGENT_ROUNDS, PERMISSION_TIERS, type UpdateStatus } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, ALL_FOLDERS, useStore } from './store.ts';
import { Chat } from './Chat.tsx';
import { FolderModal, GroupModal, MembersModal } from './Modals.tsx';
import { ComputersModal } from './Computers.tsx';
import { NotificationBell } from './Notifications.tsx';
import { PermissionModal } from './Permissions.tsx';
import { TeamModal } from './Team.tsx';
import { LibraryModal } from './Library.tsx';
import { ModelsModal } from './Models.tsx';
import { SettingsModal } from './Settings.tsx';
import { GroupList } from './GroupList.tsx';
import { Inbox, useAllItems } from './Attention.tsx';
import { Avatar, useOutside } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop, type DesktopNodeStatus, type DesktopServerInfo } from './desktop.ts';
import { useLayout, useTheme } from './theme/ThemeProvider.tsx';

// The frame: a nav rail (all groups, custom folders, the AI member library,
// my AIs, models, team, settings, me), the group list, the main area, and an
// optional status bar.

export function Shell() {
  const me = useStore(s => s.me)!;
  const folders = useStore(s => s.folders);
  const groups = useStore(s => s.groups);
  const activeFolder = useStore(s => s.activeFolder);
  const activeGroup = useStore(s => s.activeGroup);
  const inbox = useStore(s => s.inbox);
  const modal = useStore(s => s.modal);
  const side = useStore(s => s.side);
  const layout = useLayout();
  const { theme } = useTheme();
  const isOwner = me.role === 'owner';
  const folder = activeFolder === ALL_FOLDERS ? null : folders.find(f => f.id === activeFolder) ?? null;
  const isAll = !folder;
  const shownGroups = isAll ? groups : groups.filter(g => g.folderId === folder.id);
  const allUnread = groups.some(g => g.unread > 0 || g.state === 'need-user');
  const close = actions.closeModal;
  const [listW, setListW] = useListWidth();
  const update = useDesktopUpdate();
  const hasUpdate = update?.phase === 'ready' || update?.phase === 'available' || update?.phase === 'shell-required';

  const askNotify = () => {
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  };

  return (
    <div className={`app list-${layout.groupList} with-head-${layout.groupHeader} ${layout.statusBar ? 'has-status' : ''} ${side?.kind === 'diff' ? 'diff-open' : ''} ${inbox || activeGroup ? 'in-group' : ''}`}
      data-layout={theme?.id} onClick={askNotify} style={listW ? { '--ac-list-w': `${listW}px` } as CSSProperties : undefined}>
      <nav className="rail" aria-label="导航">
        <div className="rail-ws">
          <button className={`ws-item collab ${isAll ? 'on' : ''}`} title="全部群聊" onClick={() => actions.selectFolder(ALL_FOLDERS)}>
            <Icon name="chat" />{allUnread && <span className="dot" />}
          </button>
          {folders.map(f => {
            const unread = groups.some(g => g.folderId === f.id && (g.unread > 0 || g.state === 'need-user'));
            return (
              <button key={f.id} className={`ws-item ${f.id === folder?.id ? 'on' : ''}`} title={`分组：${f.name}`} onClick={() => actions.selectFolder(f.id)}>
                {f.name.slice(0, 1)}{unread && <span className="dot" />}
              </button>
            );
          })}
          <button className="ws-item add" title="新建分组" onClick={() => actions.openModal('folder-new')}><Icon name="plus" /></button>
        </div>
        <div className="rail-tools">
          <button className="rail-btn" title="AI 成员库：内置与自定义角色（指令、模型、effort、技能）" onClick={() => actions.openModal('library')}><Icon name="bot" /><span>AI 成员</span></button>
          <button className="rail-btn" title="我的电脑：配对本机节点、管理放行目录与默认安全防护" onClick={() => actions.openModal('computers')}><Icon name="monitor" /><span>我的电脑</span></button>
          <button className="rail-btn" title="模型标签：当前电脑的可用模型、标签、群主可用范围与旁听判断模型" onClick={() => actions.openModal('models')}><Icon name="tag" /><span>模型</span></button>
          {isOwner && <button className="rail-btn" title="团队：邀请同事、管理账号、局域网共享" onClick={() => actions.openModal('team')}><Icon name="users" /><span>团队</span></button>}
          <button className="rail-btn rail-settings" title={hasUpdate && update?.availableVersion ? `设置（发现新版本 v${update.availableVersion}）` : '设置：外观主题、预算与轮次、本机工具、检查更新、账号'} onClick={() => actions.openModal(hasUpdate ? 'update' : 'settings')}>
            <Icon name="sliders" />{hasUpdate && <i className="srv-dot on" />}<span>设置</span>
          </button>
          {desktop?.openConnect && <ServerButton />}
          <MeButton />
        </div>
      </nav>

      <aside className="sidebar">
        <header className="side-head">
          {isAll ? (
            <div className="ws-switch">
              <span className="ws-mark"><Icon name="chat" /></span>
              <span className="ws-text"><b>全部群聊</b><small>{groups.length ? `${groups.length} 个群聊` : '随时建群，按 AI 绑定目录'}</small></span>
            </div>
          ) : (
            <button className="ws-switch" title="点击编辑或删除分组"
              onClick={() => actions.openModal('folder-edit')}>
              <span className="ws-mark">{folder.name.slice(0, 1)}</span>
              <span className="ws-text"><b>{folder.name}</b><small>{shownGroups.length} 个群聊</small></span>
              <Icon name="sliders" />
            </button>
          )}
          <NotificationBell />
        </header>
        <button className="new-group" onClick={() => actions.openModal('group')}><Icon name="plus" />新建群聊</button>
        <GroupList groups={shownGroups} />
        {!shownGroups.length && <div className="empty-note">{isAll
          ? '还没有群聊，点上面「新建群聊」开始，或等同事拉你加入'
          : '这个分组里还没有群聊，点上面「新建群聊」，或把已有群移到这里'}</div>}
        <ListResizer width={listW} onChange={setListW} />
      </aside>

      <div className="mobile-bar">
        <button onClick={() => actions.selectFolder(activeFolder)}><Icon name="left" />群聊</button>
      </div>

      {inbox ? <Inbox />
        : activeGroup ? <Chat groupId={activeGroup} />
        : <main className="chat empty-chat"><div className="empty-note big">{groups.length ? '选择左侧的群聊开始' : '点左侧「新建群聊」开始你的第一个人机协作群'}</div></main>}

      {layout.statusBar && <StatusBar />}

      {modal === 'folder-new' && <FolderModal onClose={close} />}
      {modal === 'folder-edit' && folder && <FolderModal folder={folder} onClose={close} />}
      {modal === 'group' && <GroupModal folderId={folder?.id ?? null} onClose={close} onLibrary={() => actions.openModal('library')} />}
      {modal === 'team' && <TeamModal onClose={close} />}
      {modal === 'account' && <SettingsModal initialTab="account" onClose={close} />}
      {modal === 'settings' && <SettingsModal onClose={close} />}
      {modal === 'limits' && <SettingsModal initialTab="limits" onClose={close} />}
      {modal === 'env' && <SettingsModal initialTab="env" onClose={close} />}
      {modal === 'update' && <SettingsModal initialTab="update" onClose={close} />}
      {modal === 'members' && activeGroup && <MembersModal groupId={activeGroup} onClose={close} onLibrary={() => actions.openModal('library')} />}
      {modal === 'library' && <LibraryModal groupId={activeGroup ?? undefined} onClose={close} />}
      {modal === 'computers' && <ComputersModal onClose={close} />}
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

function useDesktopUpdate() {
  const [st, setSt] = useState<UpdateStatus | null>(null);
  const toasted = useRef('');
  useEffect(() => {
    const u = desktop?.updater;
    if (!u) return;
    let live = true;
    const handle = (s: UpdateStatus) => {
      if (!live) return;
      setSt(s);
      if ((s.phase === 'ready' || s.phase === 'shell-required') && s.availableVersion && toasted.current !== `${s.phase}:${s.availableVersion}`) {
        toasted.current = `${s.phase}:${s.availableVersion}`;
        actions.toast({
          kind: s.phase === 'ready' ? 'ok' : 'info',
          modal: 'update',
          title: s.phase === 'ready' ? `新版本 v${s.availableVersion} 已就绪` : `发现新版本 v${s.availableVersion}`,
          body: s.phase === 'ready'
            ? '增量包已下载并校验完成，点此随时一键重新加载生效。'
            : '该版本升级了底层运行壳，点此查看并下载完整安装包。',
        });
      }
    };
    u.status().then(handle).catch(() => {});
    const unsub = u.onChanged(handle);
    return () => { live = false; unsub(); };
  }, []);
  return st;
}

function useDesktopServer() {
  const me = useStore(s => s.me);
  const nodes = useStore(s => s.nodes);
  const [info, setInfo] = useState<DesktopServerInfo | null>(null);
  const [node, setNode] = useState<DesktopNodeStatus | null>(null);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    desktop.serverInfo?.().then(x => { if (live) setInfo(x); }).catch(() => {});
    desktop.node.status().then(x => { if (live) setNode(x); }).catch(() => {});
    return () => { live = false; };
  }, [nodes, me?.id]);
  const otherAccount = !!node?.paired && !!node.userId && !!me && node.userId !== me.id;
  const nodeOnline = !otherAccount && !!node?.nodeId && !!nodes.find(n => n.id === node.nodeId)?.online;
  return { info, node, nodeOnline, otherAccount };
}

function ServerButton() {
  const { info, node, nodeOnline, otherAccount } = useDesktopServer();
  const label = info?.label ?? location.host;
  const sub = info?.isLocal
    ? '本机服务'
    : otherAccount
      ? '本机节点绑定在同机其他账号'
      : node?.paired
        ? (nodeOnline ? '本机节点在线' : '本机节点未连接')
        : '未配对节点';
  return (
    <button className="rail-btn rail-server" title={`当前服务器：${label}（${sub}）\n点击切换服务器`} onClick={() => desktop?.openConnect?.()}>
      <Icon name="monitor" />
      <i className={`srv-dot ${info?.isLocal || nodeOnline ? 'on' : ''}`} />
      <span>切换服务器</span>
    </button>
  );
}

function MeButton() {
  const me = useStore(s => s.me)!;
  const online = useStore(s => s.online);
  const mode = useStore(s => s.colorMode);
  const { info } = useDesktopServer();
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
          <div className="menu-head">
            <b>{me.name}</b>
            <small>{me.role === 'owner' ? '创建者' : '成员'} · {info ? info.label : location.host}</small>
          </div>
          <div className="menu-modes" role="radiogroup" aria-label="颜色模式">
            {([['system', 'monitor', '跟随系统'], ['light', 'sun', '浅色'], ['dark', 'moon', '深色']] as const).map(([m, icon, label]) => (
              <button key={m} role="radio" aria-checked={mode === m} className={mode === m ? 'on' : ''} title={label} onClick={() => actions.setColorMode(m).catch(e => alert(e.message))}>
                <Icon name={icon} /><span>{label}</span>
              </button>
            ))}
          </div>
          <button onClick={() => { setOpen(false); actions.openModal('settings'); }}><Icon name="palette" />外观与主题</button>
          <button onClick={() => { setOpen(false); actions.openModal('limits'); }}><Icon name="coins" />全局预算与轮次</button>
          <button onClick={() => { setOpen(false); actions.openModal('env'); }}><Icon name="terminal" />本机工具检测</button>
          {desktop?.updater && <button onClick={() => { setOpen(false); actions.openModal('update'); }}><Icon name="download" />检查更新{desktop.version ? `（v${desktop.version}）` : ''}</button>}
          <button onClick={() => { setOpen(false); actions.openModal('account'); }}><Icon name="key" />账号与密码</button>
          {desktop?.openConnect && <button title={`现在连着 ${info?.origin ?? location.origin}`} onClick={() => { setOpen(false); desktop!.openConnect!(); }}><Icon name="monitor" />切换服务器…</button>}
          <button onClick={async () => { await api('POST', '/api/logout'); location.reload(); }}><Icon name="logout" />退出登录</button>
        </div>
      )}
    </div>
  );
}

// One line at the bottom: connection, the open group's permission, rounds,
// spend, how many AIs are working, how many things wait for me.
function StatusBar() {
  const me = useStore(s => s.me);
  const online = useStore(s => s.online);
  const { info } = useDesktopServer();
  const g = useStore(s => s.groups.find(x => x.id === s.activeGroup));
  const groups = useStore(s => s.groups);
  const items = useAllItems();
  const working = groups.reduce((n, x) => n + x.members.filter(m => m.state === 'busy').length, 0);
  const filled = g && g.budgetUsd > 0 ? Math.min(10, Math.round((g.spentUsd / g.budgetUsd) * 10)) : 0;
  const maxR = g ? (g.maxRounds ?? MAX_AGENT_ROUNDS) : MAX_AGENT_ROUNDS;
  const canManage = !!(g && me && canManageGroup(g, me));
  return (
    <footer className="statusbar">
      <span className={online ? 'on' : 'off'}><i className="lamp" />{online ? '已连接' : '重新连接中…'}</span>
      {desktop?.openConnect && (
        <button title={`当前服务器：${info?.origin ?? location.origin}（点击切换）`} onClick={() => desktop!.openConnect!()}>
          <Icon name="monitor" />{info?.label ?? location.host}
        </button>
      )}
      {g && <button onClick={() => actions.openModal('permissions')}><Icon name="shield" />权限 {PERMISSION_TIERS[g.permission].label}</button>}
      <span className="grow" />
      {g && (
        <button title={canManage ? '本群自主轮次上限（点击查看或调整）' : '本群自主轮次上限（点击查看）'} onClick={() => actions.openModal('budget')}>
          轮次 {maxR > 0 ? `${Math.min(g.rounds, maxR)}/${maxR}` : `${g.rounds}/不限`}
        </button>
      )}
      {g && (
        <button title={canManage ? '本群花费 / 预算与轮次（点击调整）' : '本群花费 / 预算与轮次（点击查看）'} onClick={() => actions.openModal('budget')}>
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
        <div key={t.id} className={`toast ${t.kind}`} onClick={() => {
          actions.dismiss(t.id);
          if (t.groupId) void actions.openGroup(t.groupId);
          else if (t.modal) actions.openModal(t.modal);
        }}>
          <b>{t.title}</b><span>{t.body.split('\n')[0]!.slice(0, 80)}</span>
        </div>
      ))}
    </div>
  );
}
