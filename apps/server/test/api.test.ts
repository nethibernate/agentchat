import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, type Client } from './helpers.ts';

let srv: Awaited<ReturnType<typeof startServer>>;
let owner: Client;

before(async () => {
  srv = await startServer();
  owner = srv.client();
});
after(() => srv.app.close());

test('setup creates the owner once', async () => {
  assert.deepEqual((await owner.req('GET', '/api/setup')).data, { needsSetup: true });
  const r = await owner.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
  assert.equal(r.status, 200);
  assert.equal(r.data.user.role, 'owner');
  assert.equal((await srv.client().req('POST', '/api/setup', { name: 'eve', password: 'password123' })).status, 409);
});

test('login rejects a wrong password and accepts the right one', async () => {
  const c = srv.client();
  assert.equal((await c.req('POST', '/api/login', { name: 'alice', password: 'nope' })).status, 401);
  assert.equal((await c.req('POST', '/api/login', { name: 'alice', password: 'password123' })).status, 200);
  assert.equal((await c.req('GET', '/api/me')).data.user.name, 'alice');
});

test('unauthenticated requests get 401', async () => {
  assert.equal((await srv.client().req('GET', '/api/groups')).status, 401);
});

test('workspace requires existing absolute dirs and detects git repos', async () => {
  const bad = await owner.req('POST', '/api/workspaces', { name: 'w', dirs: ['relative/path'] });
  assert.equal(bad.status, 400);
  const missing = await owner.req('POST', '/api/workspaces', { name: 'w', dirs: [srv.plain + '-nope'] });
  assert.equal(missing.status, 400);
  const ok = await owner.req('POST', '/api/workspaces', { name: '电商后台', dirs: [srv.repo, srv.plain] });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.data.workspace.dirs.map((d: any) => d.isGitRepo), [true, false]);
});

test('invite → member joins → group chat over WebSocket with mentions and unread', async () => {
  const wsId = (await owner.req('GET', '/api/workspaces')).data.workspaces[0].id;
  const g = (await owner.req('POST', '/api/groups', { workspaceId: wsId, name: '订单导出' })).data.group;

  // Invite is one-time.
  const { code } = (await owner.req('POST', '/api/invites')).data;
  const bob = srv.client();
  assert.equal((await bob.req('POST', `/api/invites/${code}/redeem`, { name: '策划-小王', password: 'password123' })).status, 200);
  assert.equal((await srv.client().req('POST', `/api/invites/${code}/redeem`, { name: 'x', password: 'password123' })).status, 410);

  // A member cannot invite, create workspaces, or read a group they are not in.
  assert.equal((await bob.req('POST', '/api/invites')).status, 403);
  assert.equal((await bob.req('POST', '/api/workspaces', { name: 'w', dirs: [srv.repo] })).status, 403);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/messages`)).status, 403);
  assert.deepEqual((await bob.req('GET', '/api/workspaces')).data.workspaces, []);

  const bobSock = await bob.socket();
  const bobId = (await bob.req('GET', '/api/me')).data.user.id;
  await owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] });
  await bobSock.waitFor(e => e.type === 'workspace.upserted' && e.workspace.id === wsId);
  assert.equal((await bob.req('GET', '/api/workspaces')).data.workspaces.length, 1);

  const aliceSock = await owner.socket();
  const sent = await bob.req('POST', `/api/groups/${g.id}/messages`, { body: '@alice 规则是 60 秒内重连' });
  assert.equal(sent.status, 200);

  const got = await aliceSock.waitFor(e => e.type === 'message.created' && e.message.id === sent.data.message.id);
  const members = (await owner.req('GET', '/api/groups')).data.groups[0].members;
  const aliceMember = members.find((m: any) => m.name === 'alice');
  assert.deepEqual(got.message.mentions, [aliceMember.id]);

  // Alice has bob's message unread; bob, who joined later, only has the
  // "invited" notice — history from before he joined is not unread.
  assert.equal((await owner.req('GET', '/api/groups')).data.groups[0].unread, 1);
  await owner.req('POST', `/api/groups/${g.id}/read`, { messageId: sent.data.message.id });
  assert.equal((await owner.req('GET', '/api/groups')).data.groups[0].unread, 0);
  // The sender has no unread for their own message.
  assert.equal((await bob.req('GET', '/api/groups')).data.groups[0].unread, 0);

  aliceSock.ws.close();
  bobSock.ws.close();
});

test('mentions match the longest member name only', async () => {
  const { Store } = await import('../src/store.ts');
  const { openDb } = await import('../src/db.ts');
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO users (id, name, role, password_hash, created_at) VALUES ('u','u','owner',NULL,0)`).run();
  db.prepare(`INSERT INTO workspaces VALUES ('w','w','u',0)`).run();
  db.prepare(`INSERT INTO groups (id, workspace_id, name, created_at) VALUES ('g','w','g',0)`).run();
  for (const [id, n] of [['a', 'claude-opus'], ['b', 'claude-opus-5.5'], ['c', 'kiro']]) {
    db.prepare(`INSERT INTO members (id, group_id, kind, name) VALUES (?, 'g', 'agent', ?)`).run(id!, n!);
  }
  const s = new Store(db);
  assert.deepEqual(s.parseMentions('g', '请 @claude-opus-5.5 处理'), ['b']);
  assert.deepEqual(s.parseMentions('g', '@claude-opus，和 @kiro'), ['a', 'c']);
  assert.deepEqual(s.parseMentions('g', 'mail@kiroo'), []);
});
