import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reply, callTool, type Script } from '../src/agents/fake.ts';
import { agentHarness } from './harness.ts';
import type { Client } from './helpers.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let bob: Client;
let bobId: string;
before(async () => {
  h = await agentHarness();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  bob = h.srv.client();
  await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' });
  bobId = (await bob.req('GET', '/api/me')).data.user.id;
});
after(() => h.srv.app.close());
beforeEach(async () => {
  h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i));
  await h.owner.req('POST', '/api/notifications/read', { all: true });
  await bob.req('POST', '/api/notifications/read', { all: true });
});

const notes = async (c: Client) => (await c.req('GET', '/api/notifications')).data as { notifications: any[]; unread: number };

test('an AI @-mentioning a person notifies that person, live and in the list', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] });
  const sock = await h.owner.socket();
  script = () => reply('@alice 方案 A 还是 B？');
  await h.say(g.id, '修个 bug');
  const ev = await sock.waitFor(e => e.type === 'notification.created');
  assert.equal(ev.notification.kind, 'mention');
  assert.match(ev.notification.title, /· claude-opus-5\.5 @了你$/);
  assert.equal(ev.notification.body, '@alice 方案 A 还是 B？');
  await h.idle(g.id);
  assert.equal((await notes(h.owner)).unread, 1);
  assert.equal((await notes(bob)).unread, 0, 'bob was not mentioned');
  sock.ws.close();
});

test('a person @-mentioning another person notifies only the one mentioned', async () => {
  const g = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'people' })).data.group;
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] });
  await h.say(g.id, '@bob 看一下需求');
  const b = await notes(bob);
  assert.equal(b.unread, 1);
  assert.equal(b.notifications[0].kind, 'mention');
  assert.equal((await notes(h.owner)).unread, 0, 'the sender gets nothing');
});

test('an approval card notifies the creator; deciding it marks the notification read', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = async function* (req) {
    await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal });
    yield* reply('推送完成');
  };
  const sock = await h.owner.socket();
  await h.say(g.id, '推送');
  const ev = await sock.waitFor(e => e.type === 'notification.created' && e.notification.kind === 'approval');
  assert.match(ev.notification.title, /claude-opus-5\.5 请求执行 Bash/);
  assert.equal(ev.notification.body, '推送到远端：git push origin main');
  const card = (await h.cards(g.id)).find(m => m.meta?.approval);
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true });
  await sock.waitFor(e => e.type === 'notifications.read' && e.ids.includes(ev.notification.id));
  await h.idle(g.id);
  const list = await notes(h.owner);
  assert.equal(list.notifications.filter((n: any) => n.kind === 'approval' && n.groupId === g.id).length, 1, 'no duplicate when the card changes');
  assert.equal(list.unread, 0);
  sock.ws.close();
});

test('reading the group marks its notifications read', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = () => reply('@alice 好了');
  await h.say(g.id, '做');
  await h.idle(g.id);
  assert.equal((await notes(h.owner)).unread, 1);
  const last = (await h.messages(g.id)).pop();
  await h.owner.req('POST', `/api/groups/${g.id}/read`, { messageId: last.id });
  assert.equal((await notes(h.owner)).unread, 0);
});

test('done, paused and alert notices become notifications of their own kind', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = async function* (req) { await callTool(req, 'mark_done', { summary: '完成了' }); yield* reply('收工'); };
  await h.say(g.id, '做完');
  await h.idle(g.id);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: 0.001 });
  await h.say(g.id, '再做一点');
  await h.idle(g.id);
  const kinds = (await notes(h.owner)).notifications.map((n: any) => n.kind);
  assert.ok(kinds.includes('done'), kinds.join());
  assert.ok(kinds.includes('paused'), kinds.join());
  assert.equal((await h.owner.req('POST', '/api/notifications/read', { all: true })).data.unread, 0);
});
