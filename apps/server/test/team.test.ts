import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { startServer, Client } from './helpers.ts';
import { THROTTLE } from '../src/throttle.ts';

// M7: several people on several computers — accounts, links, LAN sharing.

let srv: Awaited<ReturnType<typeof startServer>>;
let owner: Client;
let folderId: string;

before(async () => {
  srv = await startServer({ lanAddresses: () => [{ ip: '127.0.0.2', iface: '以太网' }] });
  owner = srv.client();
  await owner.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
  folderId = (await owner.req('POST', '/api/folders', { name: 'w' })).data.folder.id;
});
after(async () => { await srv.app.close(); });

let seq = 0;
async function join(name = `member${++seq}`, password = 'password123', base?: string) {
  const { code } = (await owner.req('POST', '/api/invites')).data;
  const c = srv.client(base);
  const r = await c.req('POST', `/api/invites/${code}/redeem`, { name, password });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { c, id: r.data.user.id as string, name };
}
const closed = (ws: WebSocket) => new Promise<number>(res => ws.once('close', code => res(code)));

test('disabling a member ends their sessions and socket; enabling lets them back in', async () => {
  const bob = await join('bob');
  const sock = await bob.c.socket();
  const gone = closed(sock.ws);

  assert.equal((await bob.c.req('PATCH', `/api/users/${bob.id}`, { disabled: true })).status, 403); // members cannot
  const r = await owner.req('PATCH', `/api/users/${bob.id}`, { disabled: true });
  assert.equal(r.status, 200);
  assert.equal(r.data.users.find((u: any) => u.id === bob.id).disabled, true);
  assert.equal(await gone, 4401);
  assert.equal((await bob.c.req('GET', '/api/me')).status, 401);
  const again = srv.client();
  const login = await again.req('POST', '/api/login', { name: 'bob', password: 'password123' });
  assert.equal(login.status, 403);
  assert.match(login.data.error, /停用/);
  // A wrong password says nothing about the account.
  assert.equal((await again.req('POST', '/api/login', { name: 'bob', password: 'wrong-password' })).status, 401);

  // Disabled people cannot be added to groups; the creator cannot be disabled.
  const gid = (await owner.req('POST', '/api/groups', { folderId, name: 'g' })).data.group.id;
  assert.equal((await owner.req('POST', `/api/groups/${gid}/members`, { userIds: [bob.id] })).status, 400);
  const me = (await owner.req('GET', '/api/me')).data.user.id;
  assert.equal((await owner.req('PATCH', `/api/users/${me}`, { disabled: true })).status, 400);

  assert.equal((await owner.req('PATCH', `/api/users/${bob.id}`, { disabled: false })).status, 200);
  assert.equal((await again.req('POST', '/api/login', { name: 'bob', password: 'password123' })).status, 200);
});

test('a reset link sets a new password once and signs out every old session', async () => {
  const carol = await join('carol');
  const other = srv.client();
  await other.req('POST', '/api/login', { name: 'carol', password: 'password123' });

  const first = (await owner.req('POST', `/api/users/${carol.id}/reset-link`)).data.code;
  const { code } = (await owner.req('POST', `/api/users/${carol.id}/reset-link`)).data;
  assert.equal((await srv.client().req('GET', `/api/links/${first}`)).status, 410); // only the newest works
  assert.deepEqual((await srv.client().req('GET', `/api/links/${code}`)).data, { kind: 'reset', userName: 'carol' });

  const fresh = srv.client();
  assert.equal((await fresh.req('POST', `/api/reset/${code}`, { password: 'short' })).status, 400);
  const r = await fresh.req('POST', `/api/reset/${code}`, { password: 'brand-new-pass' });
  assert.equal(r.status, 200);
  assert.equal((await fresh.req('GET', '/api/me')).data.user.name, 'carol');
  assert.equal((await other.req('GET', '/api/me')).status, 401);
  assert.equal((await carol.c.req('GET', '/api/me')).status, 401);
  assert.equal((await srv.client().req('POST', '/api/login', { name: 'carol', password: 'password123' })).status, 401);
  assert.equal((await srv.client().req('POST', '/api/login', { name: 'carol', password: 'brand-new-pass' })).status, 200);
  assert.equal((await srv.client().req('POST', `/api/reset/${code}`, { password: 'another-pass' })).status, 410);

  // The creator changes their own password in the app instead.
  const me = (await owner.req('GET', '/api/me')).data.user.id;
  assert.equal((await owner.req('POST', `/api/users/${me}/reset-link`)).status, 400);
  assert.equal((await carol.c.req('POST', `/api/users/${me}/reset-link`)).status, 401);
});

test('pending invites can be listed and revoked', async () => {
  const a = (await owner.req('POST', '/api/invites')).data.code;
  const b = (await owner.req('POST', '/api/invites')).data.code;
  const list = (await owner.req('GET', '/api/invites')).data.invites as any[];
  assert.ok([a, b].every(c => list.some(i => i.code === c && i.kind === 'join')));
  assert.deepEqual((await srv.client().req('GET', `/api/links/${a}`)).data, { kind: 'join', userName: null });

  assert.equal((await owner.req('DELETE', `/api/invites/${a}`)).status, 200);
  assert.equal((await owner.req('DELETE', `/api/invites/${a}`)).status, 404);
  assert.ok(!(await owner.req('GET', '/api/invites')).data.invites.some((i: any) => i.code === a));
  assert.equal((await srv.client().req('POST', `/api/invites/${a}/redeem`, { name: 'dave', password: 'password123' })).status, 410);
  const dave = srv.client();
  assert.equal((await dave.req('POST', `/api/invites/${b}/redeem`, { name: 'dave', password: 'password123' })).status, 200);
  assert.equal((await dave.req('GET', '/api/invites')).status, 403);
  assert.ok(!(await owner.req('GET', '/api/invites')).data.invites.some((i: any) => i.code === b)); // used
});

test('changing your password signs out your other devices', async () => {
  const erin = await join('erin');
  const laptop = srv.client();
  await laptop.req('POST', '/api/login', { name: 'erin', password: 'password123' });
  assert.equal((await erin.c.req('POST', '/api/me/password', { oldPassword: 'nope', newPassword: 'new-password-1' })).status, 400);
  assert.equal((await erin.c.req('POST', '/api/me/password', { oldPassword: 'password123', newPassword: 'new-password-1' })).status, 200);
  assert.equal((await erin.c.req('GET', '/api/me')).status, 200);
  assert.equal((await laptop.req('GET', '/api/me')).status, 401);

  await laptop.req('POST', '/api/login', { name: 'erin', password: 'new-password-1' });
  // Live sockets of the other device close too; this one stays.
  const mine = await erin.c.socket();
  const theirs = await laptop.socket();
  const theirsClosed = closed(theirs.ws);
  assert.equal((await erin.c.req('POST', '/api/me/logout-others')).data.ended, 1);
  assert.equal(await theirsClosed, 4401);
  assert.equal(mine.ws.readyState, WebSocket.OPEN);
  mine.ws.close();
  assert.equal((await laptop.req('GET', '/api/me')).status, 401);
});

test('people list: online, last seen, disabled', async () => {
  const frank = await join('frank');
  const s = await frank.c.socket();
  let users = (await owner.req('GET', '/api/users')).data.users as any[];
  assert.equal(users.find(u => u.name === 'frank').online, true);
  assert.ok(users.find(u => u.name === 'frank').lastSeenAt > 0);
  const ownerSock = await owner.socket();
  s.ws.close();
  await new Promise(r => setTimeout(r, 100));
  users = (await owner.req('GET', '/api/users')).data.users;
  assert.equal(users.find(u => u.name === 'frank').online, false);
  // Everyone is told when someone joins.
  await join('grace');
  await ownerSock.waitFor(e => e.type === 'users.changed');
  ownerSock.ws.close();
});

test('write requests from other web pages are refused', async () => {
  const evil = { origin: 'http://127.0.0.1:9999' };
  assert.equal((await owner.req('POST', '/api/invites', undefined, evil)).status, 403);
  assert.equal((await owner.req('POST', '/api/invites', undefined, { origin: 'null' })).status, 403);
  assert.equal((await owner.req('POST', '/api/invites', undefined, { origin: srv.base })).status, 200);
  assert.equal((await owner.req('GET', '/api/invites', undefined, evil)).status, 200); // reads are fine
});

test('too many wrong passwords from one address are refused for a while', async () => {
  const saved = { ...THROTTLE };
  THROTTLE.max = 3;
  const s2 = await startServer();
  try {
    const c = s2.client();
    await c.req('POST', '/api/setup', { name: 'zed', password: 'password123' });
    for (let i = 0; i < 3; i++) assert.equal((await c.req('POST', '/api/login', { name: 'zed', password: 'bad' })).status, 401);
    const r = await c.req('POST', '/api/login', { name: 'zed', password: 'password123' });
    assert.equal(r.status, 429);
    assert.match(r.data.error, /分钟后再试/);
    for (let i = 0; i < 3; i++) await c.req('POST', '/api/invites/nope/redeem', { name: 'x', password: 'password123' });
    assert.equal((await c.req('POST', '/api/invites/nope/redeem', { name: 'x', password: 'password123' })).status, 429);
  } finally {
    Object.assign(THROTTLE, saved);
    await s2.app.close();
  }
});

test('LAN sharing listens on the LAN address, switches off cleanly, and survives a restart', async () => {
  const lan = `http://127.0.0.2:${srv.port}`;
  const reach = async () => { try { return (await fetch(`${lan}/api/setup`)).status; } catch { return 0; } };
  const hank = await join('hank');
  assert.equal((await hank.c.req('GET', '/api/share')).status, 403);
  assert.deepEqual((await owner.req('GET', '/api/share')).data, { enabled: false, source: 'off', urls: [], port: srv.port, webBuilt: false, errors: [] });
  assert.equal(await reach(), 0);

  const on = (await owner.req('PUT', '/api/share', { enabled: true })).data;
  assert.equal(on.enabled, true);
  assert.deepEqual(on.urls, [{ url: lan, iface: '以太网', virtual: false }]);
  assert.equal(await reach(), 200);
  // A colleague signs in and chats over the LAN address, socket included.
  const remote = srv.client(lan);
  assert.equal((await remote.req('POST', '/api/login', { name: 'hank', password: 'password123' })).status, 200);
  const sock = await remote.socket();
  const dropped = closed(sock.ws);

  const off = (await owner.req('PUT', '/api/share', { enabled: false })).data;
  assert.equal(off.enabled, false);
  await dropped;
  assert.equal(await reach(), 0);
  assert.equal((await owner.req('GET', '/api/me')).status, 200); // this computer is unaffected

  // On again, then restart: it comes back by itself.
  await owner.req('PUT', '/api/share', { enabled: true });
  await srv.app.close();
  srv = await startServer({ dir: srv.dir, port: srv.port, lanAddresses: () => [{ ip: '127.0.0.2', iface: '以太网' }] });
  await srv.share.restored;
  assert.equal(await reach(), 200);
  owner = srv.client();
  await owner.req('POST', '/api/login', { name: 'alice', password: 'password123' });
  assert.equal((await owner.req('GET', '/api/share')).data.source, 'setting');
});

test('started with HOST=0.0.0.0, sharing is always on and cannot be switched off here', async () => {
  const s2 = await startServer({ envHost: '0.0.0.0', lanAddresses: () => [{ ip: '172.20.48.1', iface: 'vEthernet (WSL)' }, { ip: '192.168.1.9', iface: 'Wi-Fi' }] });
  try {
    const c = s2.client();
    await c.req('POST', '/api/setup', { name: 'zed', password: 'password123' });
    const st = (await c.req('PUT', '/api/share', { enabled: false })).data;
    assert.equal(st.source, 'env');
    assert.equal(st.enabled, true);
    // Real adapters first; virtual ones (WSL, Hyper-V) are marked.
    assert.deepEqual(st.urls, [
      { url: `http://192.168.1.9:${s2.port}`, iface: 'Wi-Fi', virtual: false },
      { url: `http://172.20.48.1:${s2.port}`, iface: 'vEthernet (WSL)', virtual: true },
    ]);
  } finally {
    await s2.app.close();
  }
});

test('WebSocket /api/ws rejects malformed Origin headers (e.g. Origin: null) cleanly with 4403', async () => {
  const { default: WebSocket } = await import('ws');
  const ws = new WebSocket(srv.base.replace('http', 'ws') + '/api/ws', { headers: { origin: 'null' } });
  const code = await new Promise<number>(res => ws.on('close', c => res(c)));
  assert.equal(code, 4403);
});

test('remote clients cannot initialize an uninitialized server unless AGENTCHAT_ALLOW_REMOTE_SETUP=1', async () => {
  const s2 = await startServer();
  const prevEnv = process.env.AGENTCHAT_ALLOW_REMOTE_SETUP;
  delete process.env.AGENTCHAT_ALLOW_REMOTE_SETUP;
  try {
    // Register before setup is always refused (409).
    const earlyReg = await s2.client().req('POST', '/api/register', { name: 'early', password: 'password123' });
    assert.equal(earlyReg.status, 409);

    // Local GET /api/setup reports allowSetup=true and a stable serverId; remote reports allowSetup=false.
    const localInfo = (await s2.client().req('GET', '/api/setup')).data;
    assert.equal(typeof localInfo.serverId, 'string');
    assert.ok(localInfo.serverId.length > 0);
    assert.deepEqual(
      { needsSetup: localInfo.needsSetup, allowSetup: localInfo.allowSetup, joinMode: localInfo.joinMode },
      { needsSetup: true, allowSetup: true, joinMode: 'open' },
    );
    const remoteGet = await s2.app.inject({ method: 'GET', url: '/api/setup', remoteAddress: '192.168.1.50' });
    assert.deepEqual(remoteGet.json(), {
      needsSetup: true, allowSetup: false, joinMode: 'open', serverId: localInfo.serverId,
    });

    // Localhost requests carrying reverse-proxy headers must also fail closed on setup.
    for (const headers of [
      { 'x-forwarded-for': '203.0.113.10' },
      { 'x-real-ip': '203.0.113.10' },
      { forwarded: 'for=203.0.113.10' },
    ]) {
      const proxiedGet = await s2.app.inject({ method: 'GET', url: '/api/setup', remoteAddress: '127.0.0.1', headers });
      assert.equal(proxiedGet.json().allowSetup, false);
      const proxiedPost = await s2.app.inject({
        method: 'POST', url: '/api/setup', remoteAddress: '127.0.0.1', headers,
        payload: { name: 'proxied', password: 'password123' },
      });
      assert.equal(proxiedPost.statusCode, 403);
    }

    // Remote POST /api/setup is rejected with 403.
    const remotePost = await s2.app.inject({
      method: 'POST', url: '/api/setup', remoteAddress: '192.168.1.50',
      payload: { name: 'intruder', password: 'password123' },
    });
    assert.equal(remotePost.statusCode, 403);

    // Explicit env override allows headless remote setup.
    process.env.AGENTCHAT_ALLOW_REMOTE_SETUP = '1';
    const allowedGet = await s2.app.inject({ method: 'GET', url: '/api/setup', remoteAddress: '192.168.1.50' });
    assert.equal(allowedGet.json().allowSetup, true);
    const allowedPost = await s2.app.inject({
      method: 'POST', url: '/api/setup', remoteAddress: '192.168.1.50',
      payload: { name: 'admin', password: 'password123' },
    });
    assert.equal(allowedPost.statusCode, 200);
    assert.equal(allowedPost.json().user.role, 'owner');
  } finally {
    if (prevEnv === undefined) delete process.env.AGENTCHAT_ALLOW_REMOTE_SETUP;
    else process.env.AGENTCHAT_ALLOW_REMOTE_SETUP = prevEnv;
    await s2.app.close();
  }
});

test('join modes: open (default), shared team passcode, and invite-only registration', async () => {
  const s2 = await startServer();
  try {
    const admin = s2.client();
    assert.equal((await admin.req('POST', '/api/setup', { name: 'admin', password: 'password123' })).status, 200);

    // 1. Default mode is 'open': a new user can self-register as member directly.
    assert.equal((await s2.client().req('GET', '/api/setup')).data.joinMode, 'open');
    const c1 = s2.client();
    const r1 = await c1.req('POST', '/api/register', { name: 'dev1', password: 'password123' });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.equal(r1.data.user.role, 'member');
    assert.equal((await c1.req('GET', '/api/me')).data.user.name, 'dev1');
    // Duplicate name gets 409.
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev1', password: 'password123' })).status, 409);
    // Non-owner cannot view or modify join policy.
    assert.equal((await c1.req('GET', '/api/join-policy')).status, 403);
    assert.equal((await c1.req('PUT', '/api/join-policy', { mode: 'invite' })).status, 403);

    // 2. Switch to 'passcode': auto-generates a team passcode; accepts case/hyphen-insensitive match.
    const p1 = (await admin.req('PUT', '/api/join-policy', { mode: 'passcode' })).data;
    assert.equal(p1.mode, 'passcode');
    assert.match(p1.passcode, /^[A-Z2-9]{3}-[A-Z2-9]{3}$/);
    assert.equal((await s2.client().req('GET', '/api/setup')).data.joinMode, 'passcode');
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev2', password: 'password123' })).status, 403);
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev2', password: 'password123', passcode: 'WRONG' })).status, 403);
    const c2 = s2.client();
    const ok2 = await c2.req('POST', '/api/register', {
      name: 'dev2', password: 'password123', passcode: p1.passcode.replace('-', '').toLowerCase(),
    });
    assert.equal(ok2.status, 200, JSON.stringify(ok2.data));
    assert.equal(ok2.data.user.role, 'member');
    // Regenerating invalidates the previous passcode.
    const p2 = (await admin.req('PUT', '/api/join-policy', { mode: 'passcode', regenerate: true })).data;
    assert.notEqual(p2.passcode, p1.passcode);
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev3', password: 'password123', passcode: p1.passcode })).status, 403);
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev3', password: 'password123', passcode: p2.passcode })).status, 200);

    // 3. Switch to 'invite': rejects plain registration, accepts invite code OR pasted /join/<code> URL.
    assert.equal((await admin.req('PUT', '/api/join-policy', { mode: 'invite' })).data.mode, 'invite');
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev4', password: 'password123' })).status, 403);
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev4', password: 'password123', inviteCode: 'bad-code' })).status, 410);
    const inv = (await admin.req('POST', '/api/invites')).data;
    const c4 = s2.client();
    const ok4 = await c4.req('POST', '/api/register', {
      name: 'dev4', password: 'password123', inviteCode: `http://192.168.1.20:8787/join/${inv.code}`,
    });
    assert.equal(ok4.status, 200, JSON.stringify(ok4.data));
    assert.equal(ok4.data.user.role, 'member');
    // One-time invite cannot be reused.
    assert.equal((await s2.client().req('POST', '/api/register', { name: 'dev5', password: 'password123', inviteCode: inv.code })).status, 410);
  } finally {
    await s2.app.close();
  }
});

test('open registration rate-limits repeated successful registrations from non-local IPs', async () => {
  const { REG_OK_THROTTLE } = await import('../src/auth-routes.ts');
  const s2 = await startServer();
  const prevMax = REG_OK_THROTTLE.max;
  REG_OK_THROTTLE.max = 3;
  try {
    assert.equal((await s2.client().req('POST', '/api/setup', { name: 'admin', password: 'password123' })).status, 200);
    for (let i = 1; i <= 3; i++) {
      const r = await s2.app.inject({
        method: 'POST', url: '/api/register', remoteAddress: '192.168.1.77',
        payload: { name: `spam${i}`, password: 'password123' },
      });
      assert.equal(r.statusCode, 200);
    }
    const blocked = await s2.app.inject({
      method: 'POST', url: '/api/register', remoteAddress: '192.168.1.77',
      payload: { name: 'spam4', password: 'password123' },
    });
    assert.equal(blocked.statusCode, 429);

    // Requests arriving via local reverse proxy (127.0.0.1 + x-forwarded-for) are also rate-limited.
    for (let i = 1; i <= 3; i++) {
      const r = await s2.app.inject({
        method: 'POST', url: '/api/register', remoteAddress: '127.0.0.1',
        headers: { 'x-forwarded-for': `203.0.113.${i}` },
        payload: { name: `proxy${i}`, password: 'password123' },
      });
      assert.equal(r.statusCode, 200);
    }
    const blockedProxy = await s2.app.inject({
      method: 'POST', url: '/api/register', remoteAddress: '127.0.0.1',
      headers: { 'x-forwarded-for': '203.0.113.99' },
      payload: { name: 'proxy4', password: 'password123' },
    });
    assert.equal(blockedProxy.statusCode, 429);
  } finally {
    REG_OK_THROTTLE.max = prevMax;
    await s2.app.close();
  }
});
