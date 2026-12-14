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
  // Only the app's own join page may use this.
  join: (url: string) => ipcRenderer.invoke('join', url),
});
