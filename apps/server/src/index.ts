import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { buildApp } from './app.ts';

const root = resolve(fileURLToPath(import.meta.url), '../../../..');
const port = Number(process.env.PORT ?? 8787);
// Localhost only by default. Colleagues on the LAN: switch on 「局域网共享」 in
// the app (team panel), or start with HOST=0.0.0.0 to share all the time.
const host = process.env.HOST ?? '127.0.0.1';
// Relative paths are taken from the project root, not from apps/server.
const dbFile = resolve(root, process.env.AGENTCHAT_DB ?? 'data/agentchat.db');
// The desktop app runs a bundled copy of this file and says where the web page is.
const webDist = resolve(root, process.env.AGENTCHAT_WEB_DIST ?? 'apps/web/dist');

const { app, catalog, share, serverId, localOps } = await buildApp({ dbFile, webDist, envHost: host });
try {
  await app.listen({ port, host });
} catch (e) {
  // The desktop app takes any free port when its usual one is taken (a dev server, say).
  if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || process.env.AGENTCHAT_ANY_PORT !== '1') throw e;
  await app.listen({ port: 0, host });
}
const addr = app.server.address();
const actual = addr && typeof addr === 'object' ? addr.port : port;
console.log(`AgentChat server: http://${host}:${actual}  (db: ${dbFile})`);
// Inside Electron's utility process: tell the main process where to point the window,
// and serve direct local IPC calls (tools, models, tags, triage, Claude subagents).
type ParentPort = {
  postMessage(m: unknown): void;
  on(event: 'message', cb: (e: { data: unknown }) => void): void;
};
const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;
parent?.on('message', async ({ data }) => {
  const m = data as { type?: string; id?: string; op?: string; payload?: Record<string, unknown> } | null;
  if (m?.type !== 'local' || !m.id || !m.op) return;
  try {
    const result = await localOps.dispatch(m.op, m.payload ?? {});
    parent.postMessage({ type: 'local.res', id: m.id, ok: true, result });
  } catch (e) {
    parent.postMessage({ type: 'local.res', id: m.id, ok: false, error: String((e as Error)?.message ?? e) });
  }
});
catalog.onChange(() => parent?.postMessage({ type: 'local.modelsChanged' }));
parent?.postMessage({ type: 'ready', port: actual, serverId });
await share.restored; // LAN sharing comes back on right after listening
const s = share.state();
if (s.enabled) console.log(`LAN sharing is on: ${s.urls.map(u => u.virtual ? `${u.url} (${u.iface})` : u.url).join('  ') || '(no LAN address)'}`);
else console.log('Only this computer can connect. To let colleagues join, switch on LAN sharing in the app (👥).');
if (s.enabled && !s.webBuilt) console.log('Note: apps/web/dist is missing, so colleagues get no web page. Run `npm run build` first.');
