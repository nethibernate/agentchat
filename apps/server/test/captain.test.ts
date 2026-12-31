import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { reply, callTool, type Script } from '../src/agents/fake.ts';
import { agentHarness } from './harness.ts';

// The built-in captain: a read-only role that ships with AgentChat, offered
// as the owner of a new group; members' duties written by the owner (set_duty).

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => {
  h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n));
  rmSync(join(h.srv.dir, 'global-defs'), { recursive: true, force: true });
});

const lib = async () => (await h.owner.req('GET', '/api/defs')).data;
const sysBodies = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);
const CAPTAIN = '你是 AgentChat 群聊里的 AI 成员 Captain。';

test('the captain ships built in: usable, read-only, cannot be edited, can be copied and overridden', async () => {
  const c = (await lib()).agents.find((a: any) => a.id === 'captain');
  assert.equal(c.scope, 'builtin');
  assert.equal(c.name, 'Captain');
  assert.equal(c.avatar, 'captain');
  assert.equal(c.model, 'claude-opus-5.5');
  assert.equal(c.effort, 'high');
  assert.equal(c.access, 'read');
  assert.deepEqual(c.problems, []);
  // The parts that keep it from doing the work itself (see captain.md).
  for (const part of ['## 什么自己看，什么派出去', '## 项目规则怎么用', '**没查到或不确定的**', '**抽查**', '## 节省你的上下文和时间']) {
    assert.ok(c.instructions.includes(part), part);
  }
  // Not a place to save into.
  assert.ok(!(await lib()).locations.some((l: any) => l.scope === 'builtin'));

  // Readable, not writable or deletable.
  assert.equal((await h.owner.req('GET', '/api/defs/file?scope=builtin&id=captain')).status, 200);
  assert.equal((await h.owner.req('PUT', '/api/defs/file', { where: { scope: 'builtin' }, id: 'captain', content: '---\nname: x\nmodel: claude-opus-5.5\n---\n' })).status, 400);
  assert.equal((await h.owner.req('DELETE', '/api/defs/file?scope=builtin&id=captain')).status, 400);

  // A copy in the global folder wins over the built-in one.
  assert.equal((await h.owner.req('POST', '/api/defs/copy', { from: { scope: 'builtin', id: 'captain' }, to: { scope: 'global' } })).status, 200);
  const both = (await lib()).agents.filter((a: any) => a.id === 'captain').map((a: any) => [a.scope, a.shadowedBy]);
  assert.deepEqual(both, [['global', null], ['builtin', 'global']]);
});

test('a new group can start with the captain as its owner; an unknown role creates nothing', async () => {
  const before = (await h.owner.req('GET', '/api/groups')).data.groups.length;
  assert.equal((await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'x', owner: { def: 'nope' } })).status, 400);
  assert.equal((await h.owner.req('GET', '/api/groups')).data.groups.length, before);

  const r = await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: '订单导出', owner: { def: 'captain' } });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const g = r.data.group;
  const captain = g.members.find((m: any) => m.name === 'Captain');
  assert.equal(g.ownerId, captain.id);
  assert.equal(captain.def.scope, 'builtin');
  assert.equal(captain.def.access, 'read');
  assert.ok((await sysBodies(g.id)).some(b => b.includes('将 Captain 设为群主')));

  // Without an owner the group starts with only its creator, as before.
  const plain = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: '空群' })).data.group;
  assert.equal(plain.ownerId, null);
  assert.equal(plain.members.length, 1);
});

test('the captain gets its instructions, delegates, and writes duties that every roster shows', async () => {
  const g = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'g', owner: { def: 'captain' } })).data.group;
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-sonnet-5.5' }] });
  const results: { ok: boolean; text: string }[] = [];
  script = async function* (req) {
    if (req.systemAppend.startsWith(CAPTAIN) && req.prompt.includes('要一个导出功能')) {
      results.push(await callTool(req, 'set_duty', { member: 'alice', duty: '提需求、做验收' }));
      results.push(await callTool(req, 'set_duty', { member: 'claude-sonnet-5.5', duty: '导出接口和它的测试' }));
      results.push(await callTool(req, 'set_duty', { member: '没有这个人', duty: 'x' }));
      yield* reply('@claude-sonnet-5.5 做导出接口');
      return;
    }
    yield* reply('好');
  };
  await h.say(g.id, '要一个导出功能');
  await h.idle(g.id);
  const [ownerTurn, workerTurn] = h.fake.turns;
  assert.ok(ownerTurn!.systemAppend.startsWith(CAPTAIN));
  assert.match(ownerTurn!.systemAppend, /你是只读成员/);
  assert.match(ownerTurn!.systemAppend, /这个群的船长/);
  assert.match(ownerTurn!.prompt, /你是只读群主，所有改动都交给可写的成员/);
  assert.match(ownerTurn!.prompt, /【群工具 set_duty】/);
  assert.ok(ownerTurn!.tools.some(t => t.name === 'set_duty'));
  assert.deepEqual(results.map(r => r.ok), [true, true, false]);

  // The member's next prompt carries the duties and AI locations; the group shows them.
  assert.match(workerTurn!.prompt, /- alice（人类）【本群职责：提需求、做验收】/);
  assert.match(workerTurn!.prompt, /- claude-sonnet-5\.5（AI）【本群职责：导出接口和它的测试】【alice 的 AI · 未绑目录】 ← 你/);
  const grp = await h.group(g.id);
  assert.equal(grp.members.find((m: any) => m.name === 'alice').duty, '提需求、做验收');
  // Members cannot write duties.
  assert.ok(!workerTurn!.tools.some(t => t.name === 'set_duty'));
});

test('owners are not offered the built-in captain to pull in', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.say(g.id, '你好');
  await h.idle(g.id);
  const prompt = h.fake.turns[0]!.prompt;
  assert.match(prompt, /【可以拉进群的 AI 成员】/);
  assert.ok(!prompt.includes('Captain（captain'), 'built-in roles are not invitable');
  // People can still add it to an existing group by hand.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'captain' }] })).status, 200);
});
