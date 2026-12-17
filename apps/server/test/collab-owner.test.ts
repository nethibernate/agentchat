import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { agentHarness } from './harness.ts';

// Collaboration groups: the owner (captain) is optional and at most one; any
// member may bring one in; an AI's approvals go to its owner; and anyone may
// keep roles of their own and bring an AI built on one into a group.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let bobScript: Script = () => reply('ok');
const bobFake = new FakeAdapter((req, i) => bobScript(req, i));
let bob: ReturnType<typeof h.srv.client>;
let bobId = '';
let bobNodeId = '';
let bobWs: WebSocket;
const bobAllowed: string[] = [];
let n = 0;
before(async () => {
  h = await agentHarness();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  bob = h.srv.client();
  await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' });
  bobId = (await bob.req('GET', '/api/me')).data.user.id;
  // Pair bob's computer so bob's personal AIs run on bob's own node (not Hub LocalHost).
  const pr = await bob.req('POST', '/api/nodes/pairing', { name: 'bob-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  bobNodeId = claimed.node.id;
  bobWs = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { bobWs.once('open', res); bobWs.once('error', rej); });
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-co-node-'));
  const nodeAgent = new NodeAgent({
    adapters: { 'claude-code': bobFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => bobAllowed, catalog: new ModelCatalog({ detect: false }),
  });
  await nodeAgent.attach(new Peer(bobWs as unknown as Wire), 'bob-host');
});
after(() => { bobWs?.close(); return h.srv.app.close(); });
beforeEach(() => { h.reset(); bobFake.turns = []; script = () => reply('ok'); bobScript = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const bash = (req: TurnRequest, command: string) => req.approve({ tool: 'Bash', input: { command }, signal: req.signal });

// A collaboration group alice created, with bob in it.
async function group() {
  const g = (await h.owner.req('POST', '/api/groups', { name: 'c' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  return g.id as string;
}

// bob's own role, saved in his personal folder, and an AI of his built on it (running on bob's node).
async function bobsAgent(name: string) {
  const id = 'bob-role' + ++n;
  const r = await bob.req('PUT', '/api/defs/file', {
    where: { scope: 'personal' }, id, create: true,
    content: ['---', `name: ${name}角色`, 'description: bob 自己写的角色', 'model: claude-opus-5.5', 'access: write', '---', '你是 bob 的服务器 AI。'].join('\n'),
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const dir = join(h.srv.dir, `bobdir${n}`);
  mkdirSync(dir);
  writeFileSync(join(dir, 'a.txt'), 'x');
  bobAllowed.push(dir);
  const a = await bob.req('POST', '/api/my-agents', { name, defId: id, dirs: [dir], nodeId: bobNodeId });
  assert.equal(a.status, 200, JSON.stringify(a.data));
  return { agent: a.data.agent as any, dir, roleId: id };
}

const members = async (gid: string) => (await h.group(gid)).members as any[];

test('a collaboration group starts without an owner, and an AI nobody @s stays quiet', async () => {
  const gid = await group();
  const { agent, dir } = await bobsAgent('服务器AI');
  assert.equal((await bob.req('POST', `/api/groups/${gid}/my-agents`, { agentId: agent.id, dirs: [{ path: dir, mode: 'direct' }] })).status, 200);
  assert.equal((await h.group(gid)).ownerId, null);
  await h.say(gid, '大家看下这个需求');
  await new Promise(r => setTimeout(r, 200));
  assert.equal(bobFake.turns.length, 0, 'no one was @ed, so no AI answers');
  await h.say(gid, '@服务器AI 你看看');
  await h.until(async () => bobFake.turns.length === 1);
  assert.match(bobFake.turns[0]!.systemAppend, /bob 的服务器 AI/, 'the personal role is what the AI runs with');
});

test('any member can bring in the one owner; a second is refused until the first is taken away', async () => {
  const gid = await group();
  const r = await bob.req('POST', `/api/groups/${gid}/owner`, { def: 'captain' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await h.group(gid)).ownerId, r.data.memberId);
  // The group says who set it, so the members list can name them.
  assert.equal(r.data.group.ownerBy, bobId);
  assert.equal((await h.owner.req('POST', `/api/groups/${gid}/owner`, { def: 'captain' })).status, 409);

  // bob brought it in, so bob (or the creator) may take it away; it stays as an ordinary member.
  assert.equal((await bob.req('DELETE', `/api/groups/${gid}/owner`)).status, 200);
  assert.equal((await h.group(gid)).ownerId, null);
  assert.ok((await members(gid)).some(m => m.id === r.data.memberId));
});

test('only the AI\'s owner may make it the group owner', async () => {
  const gid = await group();
  const { agent, dir } = await bobsAgent('策划AI');
  await bob.req('POST', `/api/groups/${gid}/my-agents`, { agentId: agent.id, dirs: [{ path: dir, mode: 'direct' }] });
  const mid = (await members(gid)).find(m => m.name === '策划AI').id;
  assert.equal((await h.owner.req('POST', `/api/groups/${gid}/owner`, { memberId: mid })).status, 403);
  assert.equal((await bob.req('POST', `/api/groups/${gid}/owner`, { memberId: mid })).status, 200);
  assert.equal((await h.group(gid)).ownerId, mid);
  // alice did not set it, but the creator may still take it away.
  assert.equal((await h.owner.req('DELETE', `/api/groups/${gid}/owner`)).status, 200);
});

test('a member who did not set the owner cannot take it away', async () => {
  const gid = await group();
  assert.equal((await h.owner.req('POST', `/api/groups/${gid}/owner`, { def: 'captain' })).status, 200);
  assert.equal((await bob.req('DELETE', `/api/groups/${gid}/owner`)).status, 403);
});

test('an AI\'s approval goes to its owner: the creator cannot decide it, and bob cannot set "always allow"', async () => {
  const gid = await group();
  const { agent, dir } = await bobsAgent('改代码AI');
  await bob.req('POST', `/api/groups/${gid}/my-agents`, { agentId: agent.id, dirs: [{ path: dir, mode: 'direct' }] });
  let got: unknown;
  bobScript = async function* (req) { got = await bash(req, 'git push origin main'); yield* reply('ok'); };
  await h.say(gid, '@改代码AI 推上去');
  const card = await h.until(async () => (await h.cards(gid)).find(c => c.meta.approval.state === 'pending'));
  const id = card.meta.approval.id;
  assert.equal((await h.owner.req('POST', `/api/approvals/${id}`, { allow: true })).status, 403);
  assert.equal((await bob.req('POST', `/api/approvals/${id}`, { allow: true, always: true })).status, 403);
  assert.equal((await bob.req('POST', `/api/approvals/${id}`, { allow: true })).status, 200);
  await h.until(async () => got !== undefined);
});
