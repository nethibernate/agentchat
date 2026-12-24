import { contextBridge, ipcRenderer } from 'electron';

// What the page gets as `window.agentchat` (see apps/web/src/desktop.ts).
// The main process checks which page asks: node and folder actions apply to
// the Hub the page came from, never to one the page names.

contextBridge.exposeInMainWorld('agentchat', {
  version: process.env.AGENTCHAT_DESKTOP_VERSION ?? '',
  pickFolder: (start?: string, allowFor?: string) => ipcRenderer.invoke('pick-folder', { start, allowFor }),
  notify: (n: { title: string; body: string; groupId?: string }) => ipcRenderer.send('notify', n),
  setBadge: (count: number) => ipcRenderer.send('badge', count),
  getAutoStart: () => ipcRenderer.invoke('autostart', null),
  setAutoStart: (on: boolean) => ipcRenderer.invoke('autostart', on),
  onOpen: (cb: (groupId: string) => void) => { ipcRenderer.on('open-group', (_e, id: string) => cb(id)); },
  onOpenUpdate: (cb: () => void) => {
    const fn = () => cb();
    ipcRenderer.on('open-update', fn);
    return () => { ipcRenderer.removeListener('open-update', fn); };
  },
  updater: {
    status: () => ipcRenderer.invoke('updater', { op: 'status' }),
    check: () => ipcRenderer.invoke('updater', { op: 'check' }),
    download: () => ipcRenderer.invoke('updater', { op: 'download' }),
    cancel: () => ipcRenderer.invoke('updater', { op: 'cancel' }),
    install: () => ipcRenderer.invoke('updater', { op: 'install' }),
    skip: (version?: string) => ipcRenderer.invoke('updater', { op: 'skip', version }),
    setConfig: (cfg: { feedUrl?: string; autoDownload?: boolean }) => ipcRenderer.invoke('updater', { op: 'setConfig', cfg }),
    openRelease: () => ipcRenderer.invoke('updater', { op: 'openRelease' }),
    onChanged: (cb: (status: unknown) => void) => {
      const fn = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on('updater-changed', fn);
      return () => { ipcRenderer.removeListener('updater-changed', fn); };
    },
  },
  node: {
    status: () => ipcRenderer.invoke('node', { op: 'status' }),
    pair: (code: string, userId?: string) => ipcRenderer.invoke('node', { op: 'pair', code, userId }),
    unpair: () => ipcRenderer.invoke('node', { op: 'unpair' }),
    disallow: (dir: string) => ipcRenderer.invoke('node', { op: 'disallow', dir }),
  },
  // Direct local-machine capabilities (never routed through a remote Hub).
  local: {
    checkEnv: (refresh = false, immediate = false) => ipcRenderer.invoke('local', { op: 'env', refresh, immediate }),
    models: (refresh = false, immediate = false) => ipcRenderer.invoke('local', { op: 'models', refresh, immediate }),
    setModelTags: (id: string, body: Record<string, unknown>) => ipcRenderer.invoke('local', { op: 'setModelTags', id, body }),
    setListenModel: (value: string) => ipcRenderer.invoke('local', { op: 'setListenModel', value }),
    claudeSubagents: () => ipcRenderer.invoke('local', { op: 'claudeSubagents' }),
    themes: () => ipcRenderer.invoke('local', { op: 'themes' }),
    setTheme: (theme: unknown) => ipcRenderer.invoke('local', { op: 'setTheme', theme }),
    setColorMode: (mode: string) => ipcRenderer.invoke('local', { op: 'setColorMode', mode }),
    setFolderNav: (mode: string) => ipcRenderer.invoke('local', { op: 'setFolderNav', mode }),
    setRailCollapsed: (collapsed: boolean) => ipcRenderer.invoke('local', { op: 'setRailCollapsed', collapsed }),
    installTheme: (body: { name: string; data: string; overwrite?: boolean; dryRun?: boolean }) => ipcRenderer.invoke('local', { op: 'installTheme', body }),
    removeTheme: (id: string) => ipcRenderer.invoke('local', { op: 'removeTheme', id }),
    larkAvailable: () => ipcRenderer.invoke('local', { op: 'larkAvailable' }),
    larkFetchDoc: (url: string) => ipcRenderer.invoke('local', { op: 'larkFetchDoc', url }),
    onModelsChanged: (cb: () => void) => {
      const fn = () => cb();
      ipcRenderer.on('local-models-changed', fn);
      return () => { ipcRenderer.removeListener('local-models-changed', fn); };
    },
  },
  // Current server identity (local vs remote Hub) for header/sidebar badge.
  serverInfo: () => ipcRenderer.invoke('server-info'),
  // Switch back to the in-window server launcher page.
  openConnect: () => ipcRenderer.send('open-connect'),
  // Only the app's own launcher page may use these.
  join: (url: string) => ipcRenderer.invoke('join', url),
  servers: {
    list: () => ipcRenderer.invoke('servers', { op: 'list' }),
    open: (origin: string | null) => ipcRenderer.invoke('servers', { op: 'open', origin }),
    leave: (origin: string) => ipcRenderer.invoke('servers', { op: 'leave', origin }),
  },
});
