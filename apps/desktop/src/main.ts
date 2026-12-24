import { existsSync } from 'node:fs';
import { join as joinPath, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, session, shell, Tray, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { hubUrl, settings } from './config.ts';
import { nodes, onDaemonModelsChanged, onNodesChanged } from './nodes.ts';
import { paths } from './paths.ts';
import { startServer, type LocalServer } from './server.ts';
import { badgeImage } from './badge.ts';
import { installLocalUi } from './local-ui.ts';
import { SpaceMonitor, type SpaceTarget } from './space-monitor.ts';
import { useLoginShellPath } from './shell-path.ts';
import { usePortableData } from './portable.ts';
import { DesktopUpdater } from './updater.ts';

// First, before anything reads the user-data folder (the single-instance lock does).
usePortableData();

// AgentChat on the desktop: a single-window launcher to pick between this
// computer's own server (started lazily when chosen) and any remote Hub,
// plus tray residency, notifications, and this computer as a node for every Hub joined.
//
// agentchat://join?url=<invite link>  opens an invite in the app.

const PROTOCOL = 'agentchat';
const MAC = process.platform === 'darwin';
useLoginShellPath();                                // macOS: find git and the AI CLIs like Terminal does
// Started with the computer: tray (menu bar) only.
const HIDDEN = process.argv.includes('--hidden') || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);
const RESTORE_LAST_SPACE = process.argv.includes('--restore-space');

// A second launch (say, from an invite link) hands its argv to the first and exits.
const first = app.requestSingleInstanceLock();
if (!first) app.exit(0);
if (process.platform === 'win32') app.setAppUserModelId('com.agentchat.desktop');   // Windows notifications need it
if (process.defaultApp) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [resolve(process.argv[1] ?? '.')]);
else app.setAsDefaultProtocolClient(PROTOCOL);

let local: LocalServer | null = null;
let localStarting: Promise<LocalServer> | null = null;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let appReady = false;
let badge = 0;
let wantShown = !HIDDEN;                            // started hidden: wait until asked
let monitor: SpaceMonitor | null = null;
const updater = new DesktopUpdater();
// 'launcher' = server picker screen; null = local server; string = remote Hub origin.
let activeSpace: string | null | 'launcher' = 'launcher';
let pendingOpenGroup: { origin: string; groupId: string } | null = null;
// Monotonic navigation generation so slow probes / local starts cannot override a newer user action.
let navSeq = 0;

const normFileUrl = (u: string) => (process.platform === 'win32' ? u.toLowerCase() : u);
const launcherFileUrl = () => normFileUrl(pathToFileURL(paths.joinPage).href);
const isLauncherUrl = (u: string) => u.startsWith('file:') && normFileUrl(u.split('?')[0]!.split('#')[0]!) === launcherFileUrl();

const activeOrigin = () => (activeSpace === 'launcher' ? null : activeSpace ?? local?.origin ?? null);
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
const knownHub = (origin: string) => settings.get().spaces.some(s => s.origin === origin);
const ours = (origin: string) => (!!local && origin === local.origin) || knownHub(origin);
const isLocalServer = (u: URL, probedServerId?: string) => {
  if (!local) return false;
  if (probedServerId && local.serverId && probedServerId === local.serverId) return true;
  if (u.origin === local.origin) return true;
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  return port === local.port && /^(127\.0\.0\.1|localhost|\[::1\])$/i.test(u.hostname);
};
const allSpaces = (): SpaceTarget[] => [
  ...(local ? [{ origin: local.origin, label: '本机', key: null }] : []),
  ...settings.get().spaces.map(s => ({ origin: s.origin, label: s.name, key: s.origin })),
];
const localDbExists = () => existsSync(joinPath(paths.data(), 'agentchat.db'));

function notifyLocalModelsChanged() {
  if (!win || win.isDestroyed()) return;
  const u = win.webContents.getURL();
  if (isLauncherUrl(u) || ours(originOf(u))) win.webContents.send('local-models-changed');
}

function notifyUpdaterChanged(status: ReturnType<DesktopUpdater['status']>) {
  refreshTray();
  if (!win || win.isDestroyed()) return;
  const u = win.webContents.getURL();
  if (isLauncherUrl(u) || ours(originOf(u))) win.webContents.send('updater-changed', status);
}

let relaunching = false;

// Graceful in-place relaunch for applying a verified OTA bundle (~1-2s reload):
// waits for the local server child to release port 8787 + SQLite locks and flushes
// Chromium cookies/localStorage before relaunching without stale deep-link args.
async function relaunchApp() {
  if (relaunching) return;
  relaunching = true;
  quitting = true;
  updater.stop();
  monitor?.stop();
  nodes.stopAll();
  const proc = local?.proc ?? null;
  local = null;
  const waitLocalExit = proc
    ? new Promise<void>(resolveExit => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolveExit(); } };
        proc.once('exit', finish);
        try { proc.kill(); } catch { finish(); }
        setTimeout(finish, 1500);
      })
    : Promise.resolve();
  const flushSession = Promise.race([
    Promise.all([
      session.defaultSession.cookies.flushStore().catch(() => {}),
      Promise.resolve().then(() => session.defaultSession.flushStorageData()).catch(() => {}),
    ]),
    new Promise<void>(r => setTimeout(r, 1500)),
  ]);
  await Promise.all([waitLocalExit, flushSession]);
  app.releaseSingleInstanceLock();
  const baseArgs = process.argv.slice(1).filter(a =>
    a !== '--hidden'
    && a !== '--restore-space'
    && a !== '--ota-fallback'
    && !a.startsWith(`${PROTOCOL}://`),
  );
  const nextArgs = activeSpace !== 'launcher' ? [...baseArgs, '--restore-space'] : baseArgs;
  app.relaunch({ args: nextArgs });
  app.exit(0);
}

// Start the local server on demand (lazy): users who only connect to a remote
// Hub never spawn an unused local server process.
function ensureLocal(): Promise<LocalServer> {
  if (local) return Promise.resolve(local);
  if (localStarting) return localStarting;
  localStarting = startServer(code => {
    if (quitting) return;
    local = null;
    localStarting = null;
    dialog.showErrorBox('AgentChat', `本机服务意外退出（退出码 ${code}）。`);
    if (win && activeSpace === null) showLauncher({ error: `本机服务意外退出（退出码 ${code}）` });
    refreshTray();
  }, notifyLocalModelsChanged).then(srv => {
    local = srv;
    localStarting = null;
    nodes.stopIfIdle();
    refreshTray();
    void monitor?.poll();
    return srv;
  }, err => {
    localStarting = null;
    throw err;
  });
  return localStarting;
}

function applyBadge(total: number) {
  badge = Math.max(0, Math.floor(Number(total) || 0));
  if (process.platform === 'win32' && win) win.setOverlayIcon(badge ? badgeImage() : null, badge ? `${badge} 条待处理` : '');
  else if (process.platform !== 'win32') app.setBadgeCount(badge);    // the red number on the Dock icon
  refreshTray();
}

function show() {
  wantShown = true;
  if (!win) { showLauncher(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function ensureWindow(): BrowserWindow {
  if (win) return win;
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 720, minHeight: 520, show: false,
    title: 'AgentChat', icon: paths.icon, autoHideMenuBar: true, backgroundColor: '#1e1f22',
    webPreferences: { preload: paths.preload, sandbox: true, contextIsolation: true, spellcheck: false },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => { if (wantShown) win?.show(); });
  // Links to elsewhere open in the browser; the window stays on our spaces or launcher.
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => {
    if (!isLauncherUrl(u) && !ours(originOf(u))) { e.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); }
  });
  // A colleague's Hub that is off (shut down, or sharing switched off): return to launcher with reason.
  win.webContents.on('did-fail-load', (_e, code, desc, u, mainFrame) => {
    if (!mainFrame || code === -3) return;   // -3: a navigation replaced this one
    if (isLauncherUrl(u)) return;
    const failedOrigin = originOf(u);
    const isLocalFail = activeSpace === null || (!!local && failedOrigin === local.origin);
    showLauncher({
      error: `打不开 ${failedOrigin || u}：${desc}`,
      ...(isLocalFail ? {} : { hub: failedOrigin }),
    });
  });
  win.on('page-title-updated', e => e.preventDefault());
  win.webContents.on('did-finish-load', () => {
    if (!win) return;
    if (process.platform === 'win32') win.setOverlayIcon(badge ? badgeImage() : null, badge ? `${badge} 条待处理` : '');
    if (pendingOpenGroup && originOf(win.webContents.getURL()) === pendingOpenGroup.origin) {
      const gid = pendingOpenGroup.groupId;
      pendingOpenGroup = null;
      win.webContents.send('open-group', gid);
    }
  });
  win.on('close', e => {
    if (quitting) return;
    e.preventDefault();          // closing the window keeps AgentChat in the tray
    win?.hide();
  });
  win.on('closed', () => { win = null; });
  return win;
}

const titleFor = (space: string | null | 'launcher') =>
  space === 'launcher' ? 'AgentChat — 选择服务器'
    : space ? `AgentChat — ${new URL(space).host}`
    : 'AgentChat — 本机';

// In-window server launcher: pick local server, pick a saved server, or enter a new address.
function showLauncher(q: { error?: string; hub?: string } = {}) {
  ++navSeq;
  const prevOrigin = activeOrigin();
  activeSpace = 'launcher';
  pendingOpenGroup = null;
  if (prevOrigin) monitor?.onSwitch(prevOrigin);
  const existed = !!win;
  const w = ensureWindow();
  w.setTitle(titleFor('launcher'));
  const query: Record<string, string> = {};
  if (q.error) query.error = q.error;
  if (q.hub) query.hub = q.hub;
  void w.loadFile(paths.joinPage, Object.keys(query).length ? { query } : undefined);
  wantShown = true;
  if (existed) show();
  refreshTray();
}

type ProbeResult = { ok: true; serverId?: string } | { ok: false; error: string; serverId?: string };

// Probe an AgentChat server before connecting: must be reachable AND already
// initialized (remote clients must never initialize someone else's empty Hub).
async function probe(origin: string): Promise<ProbeResult> {
  try {
    const r = await net.fetch(`${origin}/api/setup`, {
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
      redirect: 'error',
      bypassCustomProtocolHandlers: true,
    });
    const body = r.ok ? await r.json().catch(() => null) as { needsSetup?: unknown; serverId?: unknown } | null : null;
    if (typeof body?.needsSetup !== 'boolean') return { ok: false, error: `${origin} 不是 AgentChat 服务器（HTTP ${r.status}）` };
    const serverId = typeof body.serverId === 'string' ? body.serverId : undefined;
    if (body.needsSetup) {
      return {
        ok: false,
        serverId,
        error: `${origin} 尚未完成初始化。\n请先在服务器本机打开 AgentChat 创建管理员账号，再从这里连接。`,
      };
    }
    return { ok: true, serverId };
  } catch (e) {
    const why = (e as Error).name === 'TimeoutError' ? '6 秒内没有回应' : (e as Error).message;
    return {
      ok: false,
      error: `连不上 ${origin}：${why}\n检查地址和端口，以及对方是否开着 AgentChat、打开了「局域网共享」。`,
    };
  }
}

// Open a space (local or remote Hub); `path` is where in it (e.g. /join/xxx).
// Returns an error message string if the target could not be started/reached, or null on success (or if superseded).
async function open(
  origin: string | null,
  path = '/',
  groupId?: string,
  opts: { skipProbe?: boolean; seq?: number } = {},
): Promise<string | null> {
  const seq = opts.seq ?? ++navSeq;
  let targetOrigin: string;
  if (origin === null) {
    try {
      targetOrigin = (await ensureLocal()).origin;
    } catch (e) {
      return seq === navSeq ? (e as Error).message : null;
    }
  } else {
    if (!knownHub(origin)) return '该协作空间已移除';
    if (!opts.skipProbe) {
      const res = await probe(origin);
      if (seq !== navSeq) return null;
      if (local && res.serverId && local.serverId && res.serverId === local.serverId) {
        return open(null, path, groupId, { skipProbe: true, seq });
      }
      if (!res.ok) return res.error;
    }
    targetOrigin = origin;
  }
  if (seq !== navSeq) return null;
  const prevOrigin = activeOrigin();
  const s = settings.get();
  if (s.last !== origin) settings.save({ ...s, last: origin });
  activeSpace = origin;
  const url = targetOrigin + path;
  if (prevOrigin && prevOrigin !== targetOrigin) monitor?.onSwitch(prevOrigin);
  const w = ensureWindow();
  const curUrl = w.webContents.getURL();
  const alreadyHere = !isLauncherUrl(curUrl) && originOf(curUrl) === targetOrigin && path === '/' && !w.webContents.isLoading();
  w.setTitle(titleFor(origin));
  if (alreadyHere) {
    if (groupId) w.webContents.send('open-group', groupId);
  } else if (!isLauncherUrl(curUrl) && originOf(curUrl) === targetOrigin && path === '/' && w.webContents.isLoading()) {
    pendingOpenGroup = groupId ? { origin: targetOrigin, groupId } : null;
  } else {
    pendingOpenGroup = groupId ? { origin: targetOrigin, groupId } : null;
    void w.loadURL(url);
  }
  show();
  refreshTray();
  return null;
}

// An invite/reset link (http://hub/join/CODE) or just a server address.
async function join(raw: string, seq = ++navSeq): Promise<string | null> {
  const u = hubUrl(raw);
  if (!u) return '这不是一个 http(s) 地址';
  const path = /^\/(join|reset)\/[\w-]+$/.test(u.pathname) ? u.pathname : '/';
  if (isLocalServer(u)) return open(null, path, undefined, { skipProbe: true, seq });
  const res = await probe(u.origin);
  if (seq !== navSeq) return null;
  if (isLocalServer(u, res.serverId)) return open(null, path, undefined, { skipProbe: true, seq });
  if (!res.ok) return res.error;
  settings.add(u.origin);
  nodes.startAll([u.origin]);
  void monitor?.poll();
  return open(u.origin, path, undefined, { skipProbe: true, seq });
}

// What the launcher page lists: local server status, then every server connected to before.
const serverList = () => {
  const s = settings.get();
  return {
    current: activeSpace,
    last: s.last,
    localRunning: !!local,
    localInitialized: localDbExists(),
    spaces: s.spaces.map(x => ({ ...x, paired: nodes.status(x.origin).paired, online: nodes.online(x.origin) })),
  };
};

// Windows passes the link on the command line; macOS sends it as an open-url event.
function deepLink(argv: string[]) {
  const link = argv.find(a => a.startsWith(`${PROTOCOL}://`));
  return link ? openLink(link) : false;
}

function openLink(link: string) {
  try {
    const u = new URL(link);
    const target = u.searchParams.get('url');
    if (target) {
      const seq = ++navSeq;
      void join(target, seq).then(err => { if (err && seq === navSeq) showLauncher({ error: err, hub: target }); });
      return true;
    }
  } catch { /* fall through */ }
  showLauncher({ error: `看不懂这个链接：${link.slice(0, 200)}` });
  return true;
}

// ---- tray ----

function refreshTray() {
  if (!tray) return;
  const s = settings.get();
  const openFromTray = (origin: string | null) => {
    const seq = ++navSeq;
    void open(origin, '/', undefined, { seq }).then(err => {
      if (err && seq === navSeq) showLauncher({ error: err, ...(origin ? { hub: origin } : {}) });
    });
  };
  const space = (origin: string | null, label: string) => {
    const o = origin ?? local?.origin;
    const n = o ? monitor?.unreadOf(o) ?? 0 : 0;
    return {
      label: n ? `${label}  · ${n} 待处理` : label,
      type: 'radio' as const, checked: activeSpace === origin, click: () => openFromTray(origin),
    };
  };
  const auto = app.getLoginItemSettings().openAtLogin;
  const up = updater.status();
  const updateItem = up.phase === 'ready' && up.availableVersion
    ? {
        label: `重新加载以更新到 v${up.availableVersion}`,
        click: () => {
          void updater.installAndRelaunch(relaunchApp).catch(() => show());
        },
      }
    : up.phase === 'shell-required' && up.availableVersion
      ? { label: `发现新版本 v${up.availableVersion}（需下载安装包）…`, click: () => updater.openReleasePage() }
      : {
          label: up.phase === 'checking'
            ? '正在检查更新…'
            : up.phase === 'downloading'
              ? `正在下载更新 ${up.progress ?? 0}%…`
              : `检查更新…（v${up.currentVersion}）`,
          enabled: up.phase !== 'checking' && up.phase !== 'downloading',
          click: () => {
            show();
            if (win && !isLauncherUrl(win.webContents.getURL()) && ours(originOf(win.webContents.getURL()))) {
              win.webContents.send('open-update');
            }
            void updater.check(true);
          },
        };
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 AgentChat', click: show },
    { label: '切换服务器…', click: () => showLauncher() },
    { type: 'separator' },
    space(null, local ? '本机（运行中）' : '本机'),
    ...s.spaces.map(x => space(x.origin, `${x.name}${nodes.status(x.origin).paired ? (nodes.online(x.origin) ? '  · 这台电脑已连上' : '  · 这台电脑未连上') : ''}`)),
    ...(s.spaces.length ? [{ label: '离开协作空间', submenu: s.spaces.map(x => ({ label: x.name, click: () => leave(x.origin) })) }] : []),
    { type: 'separator' },
    updateItem,
    { label: '开机时启动（只在托盘）', type: 'checkbox', checked: auto, click: () => setAutoStart(!auto) },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(badge ? `AgentChat · ${badge} 条待处理` : 'AgentChat');
}

async function leave(origin: string) {
  const opts = {
    type: 'question' as const, buttons: ['离开', '取消'], defaultId: 1, cancelId: 1, title: '离开协作空间',
    message: `离开 ${new URL(origin).host}？`, detail: '这台电脑不再为它运行 AI，跑在这台电脑上的 AI 在那边会显示离线。群聊记录留在那边。',
  };
  const r = await (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts));
  if (r.response !== 0) return;
  nodes.unpair(origin);
  settings.remove(origin);
  monitor?.forget(origin);
  if (activeSpace === origin) showLauncher();
  refreshTray();
}

function setAutoStart(on: boolean) {
  app.setLoginItemSettings(MAC ? { openAtLogin: on } : { openAtLogin: on, args: ['--hidden'] });
  refreshTray();
  return app.getLoginItemSettings().openAtLogin;
}

// ---- what pages may ask ----

const senderOrigin = (e: IpcMainEvent | IpcMainInvokeEvent) => originOf(e.senderFrame?.url ?? '');
// Node and folder actions: only a colleague's Hub that this person joined, and only for itself.
const remoteHub = (e: IpcMainInvokeEvent) => {
  const o = senderOrigin(e);
  if (!knownHub(o)) throw new Error('这一页不是你加入的协作空间');
  return o;
};

ipcMain.handle('pick-folder', async (e, { start, allowFor }: { start?: string; allowFor?: string }) => {
  if (!ours(senderOrigin(e))) return null;
  const parent = BrowserWindow.fromWebContents(e.sender) ?? undefined;
  const r = await (parent ? dialog.showOpenDialog(parent, { properties: ['openDirectory'], defaultPath: start }) : dialog.showOpenDialog({ properties: ['openDirectory'], defaultPath: start }));
  const dir = r.canceled ? null : r.filePaths[0] ?? null;
  // Picked by the person for an AI running here: let this computer's node use it.
  if (dir && allowFor) {
    const o = senderOrigin(e);
    if (knownHub(o) && nodes.status(o).nodeId === allowFor) {
      if (!nodes.allow(o, dir)) {
        const opts = {
          type: 'warning' as const,
          title: '不能放行该目录',
          message: '所选目录与 AgentChat 自身的数据目录重叠，无法授权给远程 AI 访问。',
          detail: '请选择具体的项目代码目录，避免将包含应用数据与热更新文件的目录暴露给 AI。',
        };
        await (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts));
        return null;
      }
    }
  }
  return dir;
});

ipcMain.on('notify', (e, n: { title?: string; body?: string; groupId?: string }) => {
  const from = senderOrigin(e);
  if (!ours(from) || !Notification.isSupported()) return;
  if (win?.isVisible() && win.isFocused()) return;
  const key = local && from === local.origin ? null : from;
  const note = new Notification({ title: String(n.title ?? '').slice(0, 120), body: String(n.body ?? '').slice(0, 300), icon: paths.icon });
  note.on('click', () => { void open(key, '/', n.groupId ? String(n.groupId) : undefined, { skipProbe: true }); });
  note.show();
});

ipcMain.on('badge', (e, count: number) => {
  if (!win || e.sender !== win.webContents) return;
  const from = senderOrigin(e);
  if (!ours(from)) return;
  if (monitor) monitor.setLiveUnread(from, count);
  else applyBadge(count);
});

ipcMain.handle('autostart', (e, on: boolean | null) => {
  if (!ours(senderOrigin(e))) return false;
  return on === null ? app.getLoginItemSettings().openAtLogin : setAutoStart(!!on);
});

ipcMain.handle('server-info', (e) => {
  const from = senderOrigin(e);
  if (!ours(from)) return null;
  if (local && from === local.origin) return { isLocal: true, label: '本机服务', origin: from };
  const sp = settings.get().spaces.find(x => x.origin === from);
  return { isLocal: false, label: sp?.name ?? new URL(from).host, origin: from };
});

ipcMain.handle('node', async (e, a: { op: string; code?: string; dir?: string; userId?: string }) => {
  const o = senderOrigin(e);
  if (a.op === 'status') {
    if (!knownHub(o)) return null;   // null: this page is this computer itself
    const autoPairOff = !!settings.get().spaces.find(s => s.origin === o)?.autoPairOff;
    return { ...nodes.status(o), autoPairOff };
  }
  const hub = remoteHub(e);
  if (a.op === 'pair') {
    settings.setAutoPairOff(hub, false);
    const uid = typeof a.userId === 'string' && a.userId ? a.userId : undefined;
    const s = await nodes.pair(hub, String(a.code ?? ''), uid);
    refreshTray();
    return { ...s, autoPairOff: false };
  }
  if (a.op === 'unpair') {
    settings.setAutoPairOff(hub, true);
    nodes.unpair(hub);
    refreshTray();
    return { ...nodes.status(hub), autoPairOff: true };
  }
  if (a.op === 'disallow') {
    nodes.disallow(hub, String(a.dir ?? ''));
    const autoPairOff = !!settings.get().spaces.find(s => s.origin === hub)?.autoPairOff;
    return { ...nodes.status(hub), autoPairOff };
  }
  throw new Error(`unknown op ${a.op}`);
});

// Direct local node operations (tools diagnostics, models/tags, listening triage
// model, themes/UI prefs, local Feishu lark-cli, Claude Code subagents): ALWAYS
// executed on this computer via IPC, never bounced through a remote Hub.
const LOCAL_OPS = new Set([
  'env', 'models', 'setModelTags', 'setListenModel', 'claudeSubagents',
  'themes', 'setTheme', 'setColorMode', 'setFolderNav', 'setRailCollapsed', 'installTheme', 'removeTheme',
  'larkAvailable', 'larkFetchDoc',
]);
ipcMain.handle('local', async (
  e,
  a: {
    op: string;
    refresh?: boolean;
    immediate?: boolean;
    id?: string;
    body?: unknown;
    value?: string;
    theme?: unknown;
    mode?: string;
    collapsed?: boolean;
    url?: string;
  },
) => {
  const launcher = fromLauncher(e);
  const from = senderOrigin(e);
  if (!launcher && !ours(from)) throw new Error('不允许访问本机能力');
  if (!a || !LOCAL_OPS.has(a.op)) throw new Error(`未知的本机操作：${String(a?.op ?? '')}`);
  if (launcher && a.op !== 'env') throw new Error('不允许从启动页执行该本机操作');
  const payload: Record<string, unknown> = {
    ...(from ? { origin: from } : {}),
    ...(a.refresh !== undefined ? { refresh: !!a.refresh } : {}),
    ...(a.immediate !== undefined ? { immediate: !!a.immediate } : {}),
    ...(a.id !== undefined ? { id: String(a.id) } : {}),
    ...(a.body !== undefined ? { body: a.body } : {}),
    ...(a.value !== undefined ? { value: String(a.value) } : {}),
    ...(a.theme !== undefined ? { theme: a.theme } : {}),
    ...(a.mode !== undefined ? { mode: String(a.mode) } : {}),
    ...(a.collapsed !== undefined ? { collapsed: !!a.collapsed } : {}),
    ...(a.url !== undefined ? { url: String(a.url) } : {}),
  };
  const onLocalServer = !!local && (launcher || from === local.origin);
  // Require this remote Hub to be paired as a local node AND ask native user
  // confirmation before scanning local ~/.claude/agents for import.
  if (a.op === 'claudeSubagents' && !onLocalServer) {
    const st = nodes.status(from);
    if (!st.paired) throw new Error('请先在「我的电脑」配对本机节点后再导入本机 Claude Code 子代理');
    const hostLabel = (() => { try { return new URL(from).host; } catch { return from; } })();
    const parent = BrowserWindow.fromWebContents(e.sender) ?? win ?? undefined;
    const opts = {
      type: 'question' as const,
      buttons: ['允许本次读取', '取消'],
      defaultId: 0,
      cancelId: 1,
      title: '读取本机 Claude Code 子代理',
      message: `允许当前服务器（${hostLabel}）扫描本机 ~/.claude/agents 用于导入？`,
      detail: '仅用于列出你本机的子代理定义供你挑选，导入后的文件仍保存在你自己的电脑节点上。',
    };
    const r = await (parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts));
    if (r.response !== 0) throw new Error('已取消读取本机 Claude Code 子代理');
  }
  const timeoutMs = a.op === 'larkFetchDoc' ? 130_000 : 35_000;
  const res = onLocalServer
    ? await local!.localCall(a.op, payload, timeoutMs)
    : await nodes.localCall(a.op, payload, timeoutMs);
  // Keep both local processes synced when model tags are edited on this machine.
  if (a.op === 'setModelTags') {
    if (onLocalServer && nodes.isRunning()) void nodes.localCall('reloadPrefs').catch(() => {});
    else if (!onLocalServer && local) void local.localCall('reloadPrefs').catch(() => {});
  }
  return res;
});

// The in-window launcher page only: it may connect, switch servers, and drop one from the list.
const fromLauncher = (e: IpcMainInvokeEvent) => e.sender === win?.webContents && isLauncherUrl(e.senderFrame?.url ?? '');

ipcMain.handle('join', (e, url: string) => (fromLauncher(e) ? join(String(url)) : '只有「选择服务器」页面能用'));

ipcMain.handle('servers', async (e, a: { op: 'list' | 'open' | 'leave'; origin?: string | null }) => {
  if (!fromLauncher(e)) return null;
  if (a.op === 'open') {
    const o = a.origin ?? null;
    if (o !== null && !knownHub(o)) return { error: '未知的服务器' };
    const err = await open(o);
    return err ? { error: err } : null;
  }
  if (a.op === 'leave' && a.origin && knownHub(a.origin)) {
    await leave(a.origin);
    return serverList();
  }
  return serverList();
});

// Any of our pages may switch back to the in-window launcher.
ipcMain.on('open-connect', e => { if (ours(senderOrigin(e))) showLauncher(); });

// Incremental OTA updater controls: accessible from both launcher and joined app pages.
ipcMain.handle('updater', async (e, a: { op: string; version?: string; cfg?: { feedUrl?: string; autoDownload?: boolean } }) => {
  const launcher = fromLauncher(e);
  const from = senderOrigin(e);
  if (!launcher && !ours(from)) throw new Error('不允许访问更新器');
  if (a.op === 'status') return updater.status();
  if (a.op === 'check') return updater.check(true);
  if (a.op === 'download') return updater.download();
  if (a.op === 'cancel') return updater.cancel();
  if (a.op === 'skip') return updater.skip(a.version);
  if (a.op === 'setConfig') return updater.setConfig(a.cfg ?? {});
  if (a.op === 'openRelease') { updater.openReleasePage(); return; }
  if (a.op === 'install') { await updater.installAndRelaunch(relaunchApp); return; }
  throw new Error(`未知的更新操作：${String(a?.op ?? '')}`);
});

// ---- start ----

app.on('second-instance', (_e, argv) => { if (!deepLink(argv)) show(); });
// macOS: a link can arrive before ready; keep it until then.
let earlyLink: string | null = null;
app.on('open-url', (e, link) => { e.preventDefault(); if (appReady) openLink(link); else earlyLink = link; });
app.on('activate', () => { if (appReady) show(); });   // macOS: clicking the Dock icon
app.on('before-quit', () => {
  quitting = true;
  updater.prepareQuitActivation();
  updater.stop();
  monitor?.stop();
  nodes.stopAll();
  local?.proc.kill();
});
app.on('window-all-closed', () => { /* stay in the tray */ });

if (first) app.whenReady().then(() => {
  appReady = true;
  // Serve ALL UI HTML/JS/CSS and local themes straight from THIS computer's
  // bundled resources and ~/.agentchat/themes; remote Hubs only handle /api/*.
  installLocalUi(session.defaultSession, {
    webDir: paths.web,
    builtinThemesDir: paths.themes,
    isOurOrigin: ours,
  });
  tray = new Tray(nativeImage.createFromPath(paths.icon).resize({ width: 16, height: 16 }));
  tray.on('click', show);
  onNodesChanged(refreshTray);
  onDaemonModelsChanged(notifyLocalModelsChanged);
  updater.onChange(notifyUpdaterChanged);
  updater.start();
  refreshTray();
  nodes.startAll(settings.get().spaces.map(s => s.origin));
  monitor = new SpaceMonitor({
    spaces: allSpaces,
    activeOrigin,
    fetch: (url, init) => session.defaultSession.fetch(url, { ...init, redirect: 'error', bypassCustomProtocolHandlers: true }),
    onBadge: total => applyBadge(total),
    onNotify: (space, n) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({
        title: `「${space.label}」${String(n.title ?? '').slice(0, 100)}`,
        body: String(n.body ?? '').slice(0, 300),
        icon: paths.icon,
      });
      note.on('click', () => { void open(space.key, '/', n.groupId, { skipProbe: true }); });
      note.show();
    },
  });
  monitor.start();
  const linked = earlyLink ? openLink(earlyLink) : deepLink(process.argv);
  if (linked) return;
  if (RESTORE_LAST_SPACE) {
    const last = settings.get().last;
    if (last === null || knownHub(last)) {
      const seq = ++navSeq;
      void open(last, '/', undefined, { seq }).then(err => {
        if (err && seq === navSeq) showLauncher({ error: err, ...(last ? { hub: last } : {}) });
      });
      return;
    }
  }
  if (HIDDEN) {
    // Autostarted in tray: only warm up local server if user used it last and it is already initialized.
    if (settings.get().last === null && localDbExists()) void ensureLocal().catch(() => {});
    return;
  }
  // Normal cold launch: open directly on the in-window server launcher (no eager local server startup).
  showLauncher();
});
