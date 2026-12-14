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
  node: {
    status: () => ipcRenderer.invoke('node', { op: 'status' }),
    pair: (code: string) => ipcRenderer.invoke('node', { op: 'pair', code }),
    unpair: () => ipcRenderer.invoke('node', { op: 'unpair' }),
    disallow: (dir: string) => ipcRenderer.invoke('node', { op: 'disallow', dir }),
  },
  // The connect window: type a server address or pick one used before.
  openConnect: () => ipcRenderer.send('open-connect'),
  // Only the app's own connect page may use these.
  join: (url: string) => ipcRenderer.invoke('join', url),
  servers: {
    list: () => ipcRenderer.invoke('servers', { op: 'list' }),
    open: (origin: string | null) => ipcRenderer.invoke('servers', { op: 'open', origin }),
    leave: (origin: string) => ipcRenderer.invoke('servers', { op: 'leave', origin }),
  },
});
