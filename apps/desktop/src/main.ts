import { resolve } from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, session, shell, Tray, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { hubUrl, settings } from './config.ts';
import { nodes, onNodesChanged } from './nodes.ts';
import { paths } from './paths.ts';
import { startServer, type LocalServer } from './server.ts';
import { badgeImage } from './badge.ts';
import { SpaceMonitor, type SpaceTarget } from './space-monitor.ts';
import { useLoginShellPath } from './shell-path.ts';
import { usePortableData } from './portable.ts';

// First, before anything reads the user-data folder (the single-instance lock does).
usePortableData();

// AgentChat on the desktop: this computer's own server, a window onto it or
// onto a colleague's Hub (a "space"), a tray icon that keeps it running, and
// this computer as a node for every Hub it joined.
//
// agentchat://join?url=<invite link>  opens an invite in the app (from the join page in a browser).

const PROTOCOL = 'agentchat';
const MAC = process.platform === 'darwin';
useLoginShellPath();                                // macOS: find git and the AI CLIs like Terminal does
// Started with the computer: tray (menu bar) only.
const HIDDEN = process.argv.includes('--hidden') || (MAC && app.getLoginItemSettings().wasOpenedAtLogin);

// A second launch (say, from an invite link) hands its argv to the first and exits.
const first = app.requestSingleInstanceLock();
if (!first) app.exit(0);
if (process.platform === 'win32') app.setAppUserModelId('com.agentchat.desktop');   // Windows notifications need it
if (process.defaultApp) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [resolve(process.argv[1] ?? '.')]);
else app.setAsDefaultProtocolClient(PROTOCOL);

let local: LocalServer | null = null;
let win: BrowserWindow | null = null;
let joinWin: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let badge = 0;
let wantShown = !HIDDEN;                            // started hidden: wait until asked
let monitor: SpaceMonitor | null = null;
let pendingOpenGroup: { origin: string; groupId: string } | null = null;

const current = () => settings.get().last;                 // null = this computer
const activeOrigin = () => current() ?? local?.origin ?? null;
const originOf = (url: string) => { try { return new URL(url).origin; } catch { return ''; } };
const knownHub = (origin: string) => settings.get().spaces.some(s => s.origin === origin);
const ours = (origin: string) => origin === local?.origin || knownHub(origin);
const allSpaces = (): SpaceTarget[] => [
  ...(local ? [{ origin: local.origin, label: '本机', key: null }] : []),
  ...settings.get().spaces.map(s => ({ origin: s.origin, label: s.name, key: s.origin })),
];

function applyBadge(total: number) {
  badge = Math.max(0, Math.floor(Number(total) || 0));
  if (process.platform === 'win32' && win) win.setOverlayIcon(badge ? badgeImage() : null, badge ? `${badge} 条待处理` : '');
  else if (process.platform !== 'win32') app.setBadgeCount(badge);    // the red number on the Dock icon
  refreshTray();
}

function show() {
  wantShown = true;
  if (!win) return createWindow();
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

// Open a space; `path` is where in it (an invite link's /join/xxx).
function open(origin: string | null, path = '/', groupId?: string) {
  const prevOrigin = activeOrigin();
  const s = settings.get();
  if (s.last !== origin) settings.save({ ...s, last: origin });
  const targetOrigin = origin ?? local!.origin;
  const url = targetOrigin + path;
  if (prevOrigin && prevOrigin !== targetOrigin) monitor?.onSwitch(prevOrigin);
  if (win) {
    const alreadyHere = originOf(win.webContents.getURL()) === targetOrigin && path === '/' && !win.webContents.isLoading();
    win.setTitle(titleFor(origin));
    if (alreadyHere) {
      if (groupId) win.webContents.send('open-group', groupId);
    } else if (originOf(win.webContents.getURL()) === targetOrigin && path === '/' && win.webContents.isLoading()) {
      pendingOpenGroup = groupId ? { origin: targetOrigin, groupId } : null;
    } else {
      pendingOpenGroup = groupId ? { origin: targetOrigin, groupId } : null;
      win.loadURL(url);
    }
  } else {
    pendingOpenGroup = groupId ? { origin: targetOrigin, groupId } : null;
    createWindow(url);
  }
  show();
  refreshTray();
}

function createWindow(url = (current() ?? local!.origin) + '/') {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 720, minHeight: 520, show: false,
    title: 'AgentChat', icon: paths.icon, autoHideMenuBar: true, backgroundColor: '#1e1f22',
    webPreferences: { preload: paths.preload, sandbox: true, contextIsolation: true, spellcheck: false },
  });
  win.setMenuBarVisibility(false);
  win.once('ready-to-show', () => { if (wantShown) win?.show(); });
  // Links to elsewhere open in the browser; the window stays on our spaces.
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => {
    if (!ours(originOf(u))) { e.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); }
  });
  // A colleague's Hub that is off (shut down, or sharing switched off): say so, offer the way back.
  win.webContents.on('did-fail-load', (_e, code, desc, u, mainFrame) => {
    if (!mainFrame || code === -3) return;   // -3: a navigation replaced this one
    openJoin({ error: `打不开 ${originOf(u) || u}：${desc}`, hub: originOf(u) });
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
  win.setTitle(titleFor(current()));
  win.loadURL(url);
}

const titleFor = (origin: string | null) => (origin ? `AgentChat — ${new URL(origin).host}` : 'AgentChat — 本机');

// The small window for connecting to a server: type an address or paste an
// invite link, or pick one connected to before (also where load errors land).
function openJoin(q: { error?: string; hub?: string } = {}) {
  if (joinWin) { joinWin.loadFile(paths.joinPage, { query: q }); joinWin.focus(); return; }
  joinWin = new BrowserWindow({
    width: 540, height: 600, resizable: false, minimizable: false, maximizable: false,
    title: '连接服务器', icon: paths.icon, autoHideMenuBar: true, parent: win?.isVisible() ? win : undefined, backgroundColor: '#1e1f22',
    webPreferences: { preload: paths.preload, sandbox: true, contextIsolation: true },
  });
  joinWin.setMenuBarVisibility(false);
  joinWin.loadFile(paths.joinPage, { query: q });
  joinWin.on('closed', () => { joinWin = null; });
}

// Is there an AgentChat server at that address? Asked before it is saved, so a
// typo says so here instead of leaving a dead entry in the list.
async function probe(origin: string): Promise<string | null> {
  try {
    const r = await net.fetch(`${origin}/api/setup`, { signal: AbortSignal.timeout(6000), cache: 'no-store' });
    const body = r.ok ? await r.json().catch(() => null) as { needsSetup?: unknown } | null : null;
    return typeof body?.needsSetup === 'boolean' ? null : `${origin} 不是 AgentChat 服务器（HTTP ${r.status}）`;
  } catch (e) {
    const why = (e as Error).name === 'TimeoutError' ? '6 秒内没有回应' : (e as Error).message;
    return `连不上 ${origin}：${why}\n检查地址和端口，以及对方是否开着 AgentChat、打开了「局域网共享」。`;
  }
}

// An invite link (http://hub/join/CODE) or just a server address.
async function join(raw: string): Promise<string | null> {
  const u = hubUrl(raw);
  if (!u) return '这不是一个 http(s) 地址';
  if (u.origin === local?.origin) { joinWin?.close(); open(null); return null; }
  const err = await probe(u.origin);
  if (err) return err;
  const path = /^\/join\/[\w-]+$/.test(u.pathname) ? u.pathname : '/';
  settings.add(u.origin);
  nodes.startAll([u.origin]);
  void monitor?.poll();
  joinWin?.close();
  open(u.origin, path);
  return null;
}

// What the connect window lists: this computer, then every server connected to before.
const serverList = () => {
  const s = settings.get();
  return {
    current: s.last,
    local: local?.origin ?? null,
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
    if (target) { join(target).then(err => { if (err) openJoin({ error: err, hub: target }); }); return true; }
  } catch { /* fall through */ }
  openJoin({ error: `看不懂这个链接：${link.slice(0, 200)}` });
  return true;
}

// ---- tray ----

function refreshTray() {
  if (!tray) return;
  const s = settings.get();
  const space = (origin: string | null, label: string) => {
    const o = origin ?? local?.origin;
    const n = o ? monitor?.unreadOf(o) ?? 0 : 0;
    return {
      label: n ? `${label}  · ${n} 待处理` : label,
      type: 'radio' as const, checked: s.last === origin, click: () => open(origin),
    };
  };
  const auto = app.getLoginItemSettings().openAtLogin;
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 AgentChat', click: show },
    { type: 'separator' },
    space(null, '本机'),
    ...s.spaces.map(x => space(x.origin, `${x.name}${nodes.status(x.origin).paired ? (nodes.online(x.origin) ? '  · 这台电脑已连上' : '  · 这台电脑未连上') : ''}`)),
    { label: '连接服务器…', click: () => openJoin() },
    ...(s.spaces.length ? [{ label: '离开协作空间', submenu: s.spaces.map(x => ({ label: x.name, click: () => leave(x.origin) })) }] : []),
    { type: 'separator' },
    { label: '开机时启动（只在托盘）', type: 'checkbox', checked: auto, click: () => setAutoStart(!auto) },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.setToolTip(badge ? `AgentChat · ${badge} 条待处理` : 'AgentChat');
}

async function leave(origin: string) {
  const r = await dialog.showMessageBox({
    type: 'question', buttons: ['离开', '取消'], defaultId: 1, cancelId: 1, title: '离开协作空间',
    message: `离开 ${new URL(origin).host}？`, detail: '这台电脑不再为它运行 AI，跑在这台电脑上的 AI 在那边会显示离线。群聊记录留在那边。',
  });
  if (r.response !== 0) return;
  nodes.unpair(origin);
  settings.remove(origin);
  monitor?.forget(origin);
  if (win && originOf(win.webContents.getURL()) === origin) open(null);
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
    if (knownHub(o) && nodes.status(o).nodeId === allowFor) nodes.allow(o, dir);
  }
  return dir;
});

ipcMain.on('notify', (e, n: { title?: string; body?: string; groupId?: string }) => {
  const from = senderOrigin(e);
  if (!ours(from) || !Notification.isSupported()) return;
  if (win?.isVisible() && win.isFocused()) return;
  const key = from === local?.origin ? null : from;
  const note = new Notification({ title: String(n.title ?? '').slice(0, 120), body: String(n.body ?? '').slice(0, 300), icon: paths.icon });
  note.on('click', () => open(key, '/', n.groupId ? String(n.groupId) : undefined));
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

ipcMain.handle('node', async (e, a: { op: string; code?: string; dir?: string }) => {
  const o = senderOrigin(e);
  if (a.op === 'status') return knownHub(o) ? nodes.status(o) : null;   // null: this page is this computer itself
  const hub = remoteHub(e);
  if (a.op === 'pair') { const s = await nodes.pair(hub, String(a.code ?? '')); refreshTray(); return s; }
  if (a.op === 'unpair') { nodes.unpair(hub); refreshTray(); return nodes.status(hub); }
  if (a.op === 'disallow') { nodes.disallow(hub, String(a.dir ?? '')); return nodes.status(hub); }
  throw new Error(`unknown op ${a.op}`);
});

// The connect window only: it may switch servers and drop one from the list.
const fromJoin = (e: IpcMainInvokeEvent) => e.sender === joinWin?.webContents;

ipcMain.handle('join', (e, url: string) => (fromJoin(e) ? join(String(url)) : '只有「连接服务器」窗口能用'));

ipcMain.handle('servers', (e, a: { op: 'list' | 'open' | 'leave'; origin?: string | null }) => {
  if (!fromJoin(e)) return null;
  if (a.op === 'open') {
    const o = a.origin ?? null;
    if (o !== null && !knownHub(o)) return serverList();
    joinWin?.close();
    open(o);
    return null;
  }
  if (a.op === 'leave' && a.origin && knownHub(a.origin)) {
    return leave(a.origin).then(serverList);
  }
  return serverList();
});

// Any of our pages may bring up the connect window (the menu item in the app).
ipcMain.on('open-connect', e => { if (ours(senderOrigin(e))) openJoin(); });

// ---- start ----

app.on('second-instance', (_e, argv) => { if (!deepLink(argv)) show(); });
// macOS: a link can arrive before the local server is up; keep it until then.
let earlyLink: string | null = null;
app.on('open-url', (e, link) => { e.preventDefault(); if (local) openLink(link); else earlyLink = link; });
app.on('activate', () => { if (local) show(); });   // macOS: clicking the Dock icon
app.on('before-quit', () => { quitting = true; monitor?.stop(); nodes.stopAll(); local?.proc.kill(); });
app.on('window-all-closed', () => { /* stay in the tray */ });

if (first) app.whenReady().then(async () => {
  tray = new Tray(nativeImage.createFromPath(paths.icon).resize({ width: 16, height: 16 }));
  tray.on('click', show);
  onNodesChanged(refreshTray);
  refreshTray();
  try {
    local = await startServer(code => {
      if (quitting) return;
      dialog.showErrorBox('AgentChat', `本机服务意外退出（退出码 ${code}），程序将关闭。`);
      quitting = true;
      app.quit();
    });
  } catch (err) {
    dialog.showErrorBox('AgentChat 启动失败', (err as Error).message);
    quitting = true;
    return app.quit();
  }
  nodes.startAll(settings.get().spaces.map(s => s.origin));
  monitor = new SpaceMonitor({
    spaces: allSpaces,
    activeOrigin,
    fetch: (url, init) => session.defaultSession.fetch(url, init),
    onBadge: total => applyBadge(total),
    onNotify: (space, n) => {
      if (!Notification.isSupported()) return;
      const note = new Notification({
        title: `「${space.label}」${String(n.title ?? '').slice(0, 100)}`,
        body: String(n.body ?? '').slice(0, 300),
        icon: paths.icon,
      });
      note.on('click', () => open(space.key, '/', n.groupId));
      note.show();
    },
  });
  monitor.start();
  createWindow();
  const linked = earlyLink ? openLink(earlyLink) : deepLink(process.argv);
  if (!linked && !HIDDEN) show();
});
