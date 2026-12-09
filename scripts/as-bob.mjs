// Acts as a second person against a running server, for manual checks —
// e.g. a colleague on another computer, by pointing <base> at the LAN address.
//   node scripts/as-bob.mjs <base> join <code> [name]     redeem an invite (default name 策划-小王)
//   node scripts/as-bob.mjs <base> login <name> <password>
//   node scripts/as-bob.mjs <base> say <groupName> <text>
//   node scripts/as-bob.mjs <base> watch <groupName> [seconds]
//        print finished messages in that group over the WebSocket until an AI replies (or time runs out)
// The session cookie is kept in data/bob-<host>.cookie between calls.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import WebSocket from 'ws';

const [base, cmd, ...args] = process.argv.slice(2);
const jar = `data/bob-${new URL(base).host.replace(/[^\w.-]/g, '_')}.cookie`;
let cookie = '';
try { cookie = readFileSync(jar, 'utf8'); } catch {}

async function req(method, path, body) {
  const r = await fetch(base + path, {
    method,
    headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const sc = r.headers.get('set-cookie');
  if (sc) { cookie = sc.split(';')[0]; mkdirSync('data', { recursive: true }); writeFileSync(jar, cookie); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(data)}`);
  return data;
}

async function group(name) {
  const { groups } = await req('GET', '/api/groups');
  const g = groups.find(x => x.name === name);
  if (!g) throw new Error(`not in a group named ${name}; groups: ${groups.map(x => x.name).join(', ')}`);
  return g;
}

if (cmd === 'join') {
  console.log((await req('POST', `/api/invites/${args[0]}/redeem`, { name: args[1] ?? '策划-小王', password: 'password123' })).user);
} else if (cmd === 'login') {
  console.log((await req('POST', '/api/login', { name: args[0], password: args[1] })).user);
} else if (cmd === 'say') {
  const g = await group(args[0]);
  console.log((await req('POST', `/api/groups/${g.id}/messages`, { body: args.slice(1).join(' ') })).message.body);
} else if (cmd === 'watch') {
  const g = await group(args[0]);
  const names = Object.fromEntries(g.members.map(m => [m.id, m]));
  const ws = new WebSocket(base.replace(/^http/, 'ws') + '/api/ws', { headers: { cookie } });
  const seen = new Set();
  const stop = setTimeout(() => { console.log('(time is up)'); ws.close(); }, Number(args[1] ?? 180) * 1000);
  ws.on('open', () => console.log(`connected to ${base} as the cookie's user; watching 「${g.name}」`));
  ws.on('close', code => { clearTimeout(stop); console.log(`socket closed (${code})`); process.exit(0); });
  ws.on('message', d => {
    const e = JSON.parse(String(d));
    const m = e.message;
    if (!m || m.groupId !== g.id || m.status === 'streaming' || seen.has(m.id)) return;
    seen.add(m.id);
    const who = names[m.senderId];
    console.log(`[${who?.name ?? 'system'}] ${m.body.slice(0, 300)}${m.meta?.costUsd ? `  ($${m.meta.costUsd.toFixed(3)})` : ''}`);
    if (who?.kind === 'agent' && m.status === 'done') ws.close();
  });
} else {
  console.error('usage: join <code> [name] | login <name> <password> | say <group> <text> | watch <group> [seconds]');
  process.exit(1);
}
