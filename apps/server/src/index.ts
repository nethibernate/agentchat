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

const { app, share } = await buildApp({ dbFile, webDist: resolve(root, 'apps/web/dist'), envHost: host });
await app.listen({ port, host });
console.log(`AgentChat server: http://${host}:${port}  (db: ${dbFile})`);
await share.restored; // LAN sharing comes back on right after listening
const s = share.state();
if (s.enabled) console.log(`LAN sharing is on: ${s.urls.map(u => u.virtual ? `${u.url} (${u.iface})` : u.url).join('  ') || '(no LAN address)'}`);
else console.log('Only this computer can connect. To let colleagues join, switch on LAN sharing in the app (👥).');
if (s.enabled && !s.webBuilt) console.log('Note: apps/web/dist is missing, so colleagues get no web page. Run `npm run build` first.');
