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
  const { serverId, ...info } = (await owner.req('GET', '/api/setup')).data;
  assert.equal(typeof serverId, 'string');
  assert.ok(serverId.length > 0);
  assert.deepEqual(info, { needsSetup: true, allowSetup: true, joinMode: 'open' });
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

test('folders organize groups without dirs; member dir validation detects git repos', async () => {
  const fRes = await owner.req('POST', '/api/folders', { name: '电商后台' });
  assert.equal(fRes.status, 200);
  const folderId = fRes.data.folder.id as string;
  const g = (await owner.req('POST', '/api/groups', { folderId, name: 'dir-check' })).data.group;
  const bad = await owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5', dirs: ['relative/path'] }] });
  assert.equal(bad.status, 400);
  const missing = await owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5', dirs: [srv.plain + '-nope'] }] });
  assert.equal(missing.status, 400);
  const ok = await owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5', dirs: [srv.repo, srv.plain] }] });
  assert.equal(ok.status, 200);
  const ai = ok.data.group.members.find((m: any) => m.kind === 'agent');
  assert.deepEqual(ai.dirs.map((d: any) => d.isGitRepo), [true, false]);
  assert.deepEqual(ai.dirs.map((d: any) => d.mode), ['direct', 'direct']);
});

test('invite → member joins → group chat over WebSocket with mentions and unread', async () => {
  const folderId = (await owner.req('GET', '/api/folders')).data.folders[0].id;
  const g = (await owner.req('POST', '/api/groups', { folderId, name: '订单导出' })).data.group;

  // Invite is one-time.
  const { code } = (await owner.req('POST', '/api/invites')).data;
  const bob = srv.client();
  assert.equal((await bob.req('POST', `/api/invites/${code}/redeem`, { name: '策划-小王', password: 'password123' })).status, 200);
  assert.equal((await srv.client().req('POST', `/api/invites/${code}/redeem`, { name: 'x', password: 'password123' })).status, 410);

  // A member cannot invite or read a group they are not in, and has their own independent folders.
  assert.equal((await bob.req('POST', '/api/invites')).status, 403);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/messages`)).status, 403);
  assert.deepEqual((await bob.req('GET', '/api/folders')).data.folders, []);
  const bobFolder = await bob.req('POST', '/api/folders', { name: '小王的分组' });
  assert.equal(bobFolder.status, 200);
  assert.equal((await owner.req('GET', '/api/folders')).data.folders.some((f: any) => f.id === bobFolder.data.folder.id), false);

  const bobSock = await bob.socket();
  const bobId = (await bob.req('GET', '/api/me')).data.user.id;
  await owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] });
  await bobSock.waitFor(e => e.type === 'group.upserted' && e.group.id === g.id);
  // Owner's folder stays private to owner; bob only sees his own folder and ungrouped g.
  assert.equal((await bob.req('GET', '/api/folders')).data.folders.length, 1);
  const bobG = (await bob.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id);
  assert.equal(bobG.folderId, null);

  const aliceSock = await owner.socket();
  const sent = await bob.req('POST', `/api/groups/${g.id}/messages`, { body: '@alice 规则是 60 秒内重连' });
  assert.equal(sent.status, 200);

  const got = await aliceSock.waitFor(e => e.type === 'message.created' && e.message.id === sent.data.message.id);
  const gNow = (await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id);
  const aliceMember = gNow.members.find((m: any) => m.name === 'alice');
  assert.deepEqual(got.message.mentions, [aliceMember.id]);

  // Alice has bob's message unread; bob, who joined later, only has the
  // "invited" notice — history from before he joined is not unread.
  assert.equal((await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id).unread, 1);
  await owner.req('POST', `/api/groups/${g.id}/read`, { messageId: sent.data.message.id });
  assert.equal((await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id).unread, 0);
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
  db.prepare(`INSERT INTO groups (id, name, created_at) VALUES ('g','g',0)`).run();
  for (const [id, n] of [['a', 'claude-opus'], ['b', 'claude-opus-5.5'], ['c', 'kiro'], ['d', '服务器'], ['e', '服务器开发'], ['f', 'Git'], ['g1', 'Git专员']]) {
    db.prepare(`INSERT INTO members (id, group_id, kind, name) VALUES (?, 'g', 'agent', ?)`).run(id!, n!);
  }
  const s = new Store(db);
  assert.deepEqual(s.parseMentions('g', '请 @claude-opus-5.5 处理'), ['b']);
  assert.deepEqual(s.parseMentions('g', '@claude-opus，和 @kiro'), ['a', 'c']);
  assert.deepEqual(s.parseMentions('g', 'mail@kiroo'), []);
  assert.deepEqual(s.parseMentions('g', '@服务器开发 看一下'), ['e']);
  assert.deepEqual(s.parseMentions('g', '@Git专员 拉取一下'), ['g1']);
  assert.deepEqual(s.parseMentions('g', '@服务器开发 和 @服务器 同步').sort(), ['d', 'e']);
});

test('incremental message catch-up (?after=) and per-group substring search', async () => {
  const folderId = (await owner.req('GET', '/api/folders')).data.folders[0].id;
  const g = (await owner.req('POST', '/api/groups', { folderId, name: '搜索与增量' })).data.group;
  const m1 = (await owner.req('POST', `/api/groups/${g.id}/messages`, { body: '第一条：登录接口报错 LoginError' })).data.message;
  const m2 = (await owner.req('POST', `/api/groups/${g.id}/messages`, { body: '第二条：无关闲聊' })).data.message;
  const m3 = (await owner.req('POST', `/api/groups/${g.id}/messages`, { body: '第三条：已修复 loginerror 问题' })).data.message;

  // Incremental catch-up after m1 returns m2 and m3 in ascending order with truncated=false.
  const inc = await owner.req('GET', `/api/groups/${g.id}/messages?after=${m1.id}&limit=10`);
  assert.equal(inc.status, 200);
  assert.deepEqual(inc.data.messages.map((m: any) => m.id), [m2.id, m3.id]);
  assert.equal(inc.data.truncated, false);

  // When more messages exist than limit, truncated is true so client falls back to tail fetch.
  const cut = await owner.req('GET', `/api/groups/${g.id}/messages?after=${m1.id}&limit=1`);
  assert.equal(cut.status, 200);
  assert.deepEqual(cut.data.messages.map((m: any) => m.id), [m2.id]);
  assert.equal(cut.data.truncated, true);

  // Search matches case-insensitive English and Chinese substrings, newest first.
  const en = await owner.req('GET', `/api/groups/${g.id}/messages/search?q=loginerror`);
  assert.equal(en.status, 200);
  assert.deepEqual(en.data.messages.map((m: any) => m.id), [m3.id, m1.id]);

  const zh = await owner.req('GET', `/api/groups/${g.id}/messages/search?q=${encodeURIComponent('登录接口')}`);
  assert.equal(zh.status, 200);
  assert.deepEqual(zh.data.messages.map((m: any) => m.id), [m1.id]);
});

test('attachHeartbeat terminates an unresponsive socket after missing pong', async () => {
  const { EventEmitter } = await import('node:events');
  const { attachHeartbeat } = await import('../src/ws-heartbeat.ts');
  class FakeSock extends EventEmitter {
    OPEN = 1;
    readyState = 1;
    pings = 0;
    terminated = false;
    ping() { this.pings++; }
    terminate() { this.terminated = true; this.readyState = 3; this.emit('close'); }
  }
  const sock = new FakeSock();
  attachHeartbeat(sock as any, 20);
  await new Promise(r => setTimeout(r, 85));
  assert.ok(sock.pings >= 1, 'sent at least one ping');
  assert.equal(sock.terminated, true, 'terminated unresponsive socket');
});

test('saveStreaming strips costUsd and finishMessage credits spent_usd accurately and idempotently', async () => {
  const { Store } = await import('../src/store.ts');
  const { openDb } = await import('../src/db.ts');
  const db = openDb(':memory:');
  db.prepare(`INSERT INTO users (id, name, role, password_hash, created_at) VALUES ('u','u','owner',NULL,0)`).run();
  db.prepare(`INSERT INTO groups (id, name, created_at) VALUES ('g','g',0)`).run();
  db.prepare(`INSERT INTO members (id, group_id, kind, name) VALUES ('a','g','agent','A')`).run();
  const s = new Store(db);

  const m = s.startAgentMessage('g', 'a');
  // Even if a caller passes costUsd in meta during streaming, saveStreaming strips it
  // and finishMessage always credits the full amount when leaving streaming.
  s.saveStreaming({ ...m, body: 'partial', meta: { costUsd: 0.42 } });
  assert.equal(s.groupSpent('g'), 0);
  assert.equal(s.memberSpent('a'), 0);

  const done = s.finishMessage({ ...m, body: 'final', status: 'done', meta: { costUsd: 0.42 } });
  assert.equal(done.status, 'done');
  assert.equal(s.groupSpent('g'), 0.42);
  assert.equal(s.memberSpent('a'), 0.42);

  // Idempotent on repeat finishMessage calls with the same costUsd.
  s.finishMessage({ ...done, meta: { ...done.meta, costUsd: 0.42 } });
  assert.equal(s.groupSpent('g'), 0.42);
  assert.equal(s.memberSpent('a'), 0.42);

  // Unlisted spend (e.g. [[PASS]] / triage) adds on top of groupSpent.
  s.addUnlistedSpend('g', 0.08);
  assert.ok(Math.abs(s.groupSpent('g') - 0.5) < 1e-9);
});

test('SpaceMonitor aggregates badges across spaces and suppresses duplicate notifications on space switch', async () => {
  const { SpaceMonitor } = await import('../../desktop/src/space-monitor.ts');
  let active = 'http://local';
  const badges: number[] = [];
  const popped: string[] = [];
  const responses: Record<string, { status: number; body: any }> = {
    'http://local': { status: 200, body: { unread: 1, notifications: [{ id: 10, groupId: 'g-local', title: 'L1', body: 'b', read: false }] } },
    'http://hub': { status: 200, body: { unread: 2, notifications: [{ id: 5, groupId: 'g-hub', title: 'H1', body: 'b', read: false }] } },
  };
  const mon = new SpaceMonitor({
    spaces: () => [
      { origin: 'http://local', label: '本机', key: null },
      { origin: 'http://hub', label: 'Hub', key: 'http://hub' },
    ],
    activeOrigin: () => active,
    onBadge: total => badges.push(total),
    onNotify: (sp, n) => popped.push(`${sp.label}:${n.id}`),
    fetch: async url => {
      const origin = new URL(url).origin;
      const r = responses[origin]!;
      return new Response(JSON.stringify(r.body), { status: r.status, headers: { 'content-type': 'application/json' } });
    },
  });

  // Live active space reports 1 unread; first background poll seeds Hub (2 unread, no popup flood).
  mon.setLiveUnread('http://local', 1);
  await mon.poll();
  assert.equal(mon.totalUnread(), 3);
  assert.deepEqual(popped, [], 'first poll seeds without firing OS notifications');

  // New background notification on Hub pops once and updates aggregate badge to 4.
  responses['http://hub'] = { status: 200, body: { unread: 3, notifications: [{ id: 5, groupId: 'g-hub', title: 'H1', body: 'b', read: false }, { id: 6, groupId: 'g-hub', title: 'H2', body: 'b', read: false }] } };
  await mon.poll();
  assert.equal(mon.totalUnread(), 4);
  assert.deepEqual(popped, ['Hub:6']);

  // Switching away from http://local to http://hub: even if local got a newer foreground item (#11),
  // onSwitch marks local as seeding so a concurrent poll does not re-pop #11.
  responses['http://local'] = { status: 200, body: { unread: 2, notifications: [{ id: 11, groupId: 'g-local', title: 'L2', body: 'b', read: false }] } };
  active = 'http://hub';
  mon.onSwitch('http://local');
  await mon.poll();
  assert.deepEqual(popped, ['Hub:6'], 'foreground items seen before switching do not re-pop');

  // Subsequent brand-new item on backgrounded local DOES pop.
  responses['http://local'] = { status: 200, body: { unread: 3, notifications: [{ id: 12, groupId: 'g-local', title: 'L3', body: 'b', read: false }] } };
  await mon.poll();
  assert.deepEqual(popped, ['Hub:6', '本机:12']);

  // Signed-out background space (401) zeroes its unread count.
  responses['http://local'] = { status: 401, body: { error: 'unauthorized' } };
  await mon.poll();
  assert.equal(mon.unreadOf('http://local'), 0);
  mon.stop();
});

test('GET /api/env returns local tool diagnostics for owner only, and /api/agent-models accepts ?refresh=1', async () => {
  const res = await owner.req('GET', '/api/env');
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assert.ok(Array.isArray(res.data.agents) && res.data.agents.length > 0);
  assert.ok(Array.isArray(res.data.tools) && res.data.tools.some((t: { id: string }) => t.id === 'git'));
  assert.ok(res.data.tools.some((t: { id: string }) => t.id === 'node'));
  assert.equal(typeof res.data.checkedAt, 'number');
  assert.equal(typeof res.data.dataDir, 'string');

  const inv = (await owner.req('POST', '/api/invites')).data.code as string;
  const member = srv.client();
  await member.req('POST', `/api/invites/${inv}/redeem`, { name: 'env-member', password: 'password123' });
  assert.equal((await member.req('GET', '/api/env')).status, 403);
  assert.equal((await member.req('GET', '/api/agent-models?refresh=1')).status, 200);
  assert.equal((await owner.req('GET', '/api/agent-models?refresh=1')).status, 200);
});
