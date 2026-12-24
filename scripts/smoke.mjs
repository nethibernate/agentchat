// End-to-end smoke test against a running server: two users chat in real time.
// Usage: node scripts/smoke.mjs http://127.0.0.1:8799
const base = process.argv[2] ?? 'http://127.0.0.1:8787';

class C {
  cookie = '';
  async req(method, path, body) {
    const r = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const sc = r.headers.get('set-cookie');
    if (sc) this.cookie = sc.split(';')[0];
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${JSON.stringify(data)}`);
    return data;
  }
  socket() {
    // Node 22 has a global WebSocket but it cannot send cookies; use ws.
    return import('ws').then(({ default: WS }) => new Promise((res, rej) => {
      const ws = new WS(base.replace('http', 'ws') + '/api/ws', { headers: { cookie: this.cookie, origin: base } });
      const events = [];
      ws.on('message', d => events.push(JSON.parse(String(d))));
      ws.on('open', () => res({ ws, events }));
      ws.on('error', rej);
    }));
  }
}

const wait = async (events, pred) => {
  for (let i = 0; i < 100; i++) { const e = events.find(pred); if (e) return e; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('timed out waiting for event');
};
const ok = (cond, msg) => { if (!cond) throw new Error('FAIL: ' + msg); console.log('✓', msg); };

const html = await (await fetch(base + '/')).text();
ok(html.includes('<div id="root">'), 'server serves the built web UI at /');
const deep = await fetch(base + '/join/abc');
ok(deep.status === 200, 'client-side routes like /join/:code fall back to index.html');

const alice = new C();
await alice.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
const dir = process.cwd();
const { workspace } = await alice.req('POST', '/api/workspaces', { name: '电商后台', dirs: [dir] });
ok(workspace.dirs[0].isGitRepo === false || workspace.dirs[0].isGitRepo === true, `workspace created with dir ${workspace.dirs[0].path}`);
const { group } = await alice.req('POST', '/api/groups', { workspaceId: workspace.id, name: '订单导出' });

const { code } = await alice.req('POST', '/api/invites');
const bob = new C();
await bob.req('POST', `/api/invites/${code}/redeem`, { name: '策划-小王', password: 'password123' });
const bobId = (await bob.req('GET', '/api/me')).user.id;
await alice.req('POST', `/api/groups/${group.id}/members`, { userIds: [bobId] });

const a = await alice.socket();
const b = await bob.socket();
await alice.req('POST', `/api/groups/${group.id}/messages`, { body: '@策划-小王 掉线规则是什么？' });
const got = await wait(b.events, e => e.type === 'message.created' && e.message.body.startsWith('@策划-小王'));
ok(got.message.mentions.length === 1, 'bob receives alice\'s message live, with the @mention resolved');
const bobGroup = await wait(b.events, e => e.type === 'group.upserted' && e.group.unread > 0);
ok(bobGroup.group.unread >= 1, `bob's unread count is ${bobGroup.group.unread}`);

await bob.req('POST', `/api/groups/${group.id}/messages`, { body: '60 秒内重连回原战场' });
await wait(a.events, e => e.type === 'message.created' && e.message.body === '60 秒内重连回原战场');
ok(true, 'alice receives bob\'s reply live');

const evil = await import('ws').then(({ default: WS }) => new Promise(res => {
  const ws = new WS(base.replace('http', 'ws') + '/api/ws', { headers: { cookie: alice.cookie, origin: 'http://evil.example' } });
  ws.on('close', code => res(code));
}));
ok(evil === 4403, 'socket from a foreign origin is rejected');

a.ws.close(); b.ws.close();
console.log('\nsmoke test passed');
