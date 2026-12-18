import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { callTool, reply, type Script } from '../src/agents/fake.ts';
import { LIMITS } from '../src/agents/runner.ts';
import type { Triage, TriageInput } from '../src/agents/triage.ts';
import { parseTriage } from '../src/agents/triage.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { providerSetup } from '../src/agents/claude-code.ts';
import { costOf, DEEPSEEK_PRICES, describeModel } from '../src/agents/model-meta.ts';
import { agentHarness } from './harness.ts';

// M9: the owner pulls members in and creates new ones, listens in on people,
// context use and compaction, model tags, DeepSeek.

// The fake triage: decided per test; every call is recorded.
let decide: (input: TriageInput) => { join: boolean; reason: string } = () => ({ join: true, reason: '测试' });
const judged: TriageInput[] = [];
const triage: Triage = async input => { judged.push(input); return { ...decide(input), costUsd: 0.002 }; };

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness({ triage }); });
after(() => h.srv.app.close());
beforeEach(() => {
  h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n));
  judged.length = 0; decide = () => ({ join: true, reason: '测试' });
  Object.assign(LIMITS, { listenDebounceMs: 30 });
  for (const d of [join(h.srv.dir, 'global-defs'), join(h.srv.plain, '.agentchat')]) rmSync(d, { recursive: true, force: true });
});

const isOwnerTurn = (prompt: string) => prompt.includes('你的角色：群主');
const turnsOf = (name: string) => h.fake.turns.filter(t => t.systemAppend.startsWith(`你是 AgentChat 群聊里的 AI 成员 ${name}。`));
const putDef = (id: string, fields: object, instructions = '') => h.owner.req('PUT', '/api/defs/file', {
  where: { scope: 'project', dir: h.srv.plain }, id,
  fields: { name: id, description: '', models: ['claude-haiku-5.5'], effort: 'low', skills: [], access: 'write', avatar: '', ...fields }, instructions,
});
const patch = (gid: string, body: object) => h.owner.req('PATCH', `/api/groups/${gid}`, body);

let seq = 0;
async function person(gid: string) {
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const c = h.srv.client();
  const r = await c.req('POST', `/api/invites/${code}/redeem`, { name: `p${++seq}`, password: 'password123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await h.owner.req('POST', `/api/groups/${gid}/members`, { userIds: [r.data.user.id] })).status, 200);
  return { c, say: (body: string) => c.req('POST', `/api/groups/${gid}/messages`, { body }) };
}

// ---- invite_member / create_member ----

test('the owner sees who it can invite and pulls a defined member in, then hands it work', async () => {
  assert.equal((await putDef('qa', { name: '测试', description: '写测试、跑测试' }, '你负责测试。')).status, 200);
  const g = await h.newGroup(['claude-opus-5.5']);
  let result = '';
  script = async function* (req) {
    if (isOwnerTurn(req.prompt) && !result) {
      assert.match(req.prompt, /【可以拉进群的 AI 成员】/);
      assert.match(req.prompt, /- 测试（qa，项目）：写测试、跑测试（claude-haiku-5\.5 · low）/);
      result = (await callTool(req, 'invite_member', { member: 'qa', reason: '需要测试' })).text;
      yield* reply('@测试 请补测试');
      return;
    }
    yield* reply('好');
  };
  await h.say(g.id, '开始');
  await h.idle(g.id);
  assert.match(result, /测试 已加入群聊/);
  const grp = await h.group(g.id);
  const qa = grp.members.find((m: any) => m.name === '测试');
  assert.equal(qa.def.scope, 'project');
  assert.equal(qa.model, 'claude-haiku-5-5');
  assert.equal(turnsOf('测试').length, 1);
  assert.match(turnsOf('测试')[0]!.systemAppend, /你负责测试。/);
  const msgs = await h.messages(g.id);
  assert.ok(msgs.some(m => m.kind === 'system' && /把 测试 拉进了群聊：需要测试 @alice/.test(m.body)));
  assert.ok(!msgs.some(m => /邀请 测试/.test(m.body)), 'one notice, not two');
  // Already in the group: no longer offered.
  script = async function* (req) {
    if (isOwnerTurn(req.prompt)) {
      assert.doesNotMatch(req.prompt, /- 测试（qa/);
      result = (await callTool(req, 'invite_member', { member: 'qa', reason: 'x' })).text;
    }
    yield* reply('好');
  };
  await h.say(g.id, '再来');
  await h.idle(g.id);
  assert.match(result, /没有可拉入的「qa」/);
});

test('creating a member waits for the creator by default; approved, it joins as a group-only member and can be saved', async () => {
  // All runtimes are equal by default (ownerUse: true); explicitly disable codex-test to test the gate.
  assert.equal((await h.owner.req('PUT', '/api/agent-models/codex-test/tags', { ownerUse: false })).status, 200);
  try {
    const g = await h.newGroup(['claude-opus-5.5']);
    let result = '';
    script = async function* (req) {
      if (isOwnerTurn(req.prompt) && !result) {
        assert.match(req.prompt, /【新建成员可用的模型】/);
        assert.match(req.prompt, /- claude-haiku-5\.5（Claude Code）：能力中，价格低，快/);
        assert.doesNotMatch(req.prompt, /- codex-test/); // explicitly turned off above
        result = (await callTool(req, 'create_member', {
          name: '性能测试', description: '压测', instructions: '你负责压测。', model: 'claude-haiku-5.5', effort: 'turbo', access: 'read', reason: '要求 P99 < 200ms',
        })).text;
      }
      yield* reply('等批准');
    };
    await h.say(g.id, '做性能优化');
    await h.idle(g.id);
    assert.match(result, /已请创建者批准/);
    let card = (await h.cards(g.id)).find(m => m.meta.approval?.kind === 'member');
    assert.ok(card);
    assert.match(card.meta.approval.detail, /性能测试（claude-haiku-5\.5 · medium，只读）：压测/); // unknown effort → default
    assert.equal((await h.group(g.id)).members.some((m: any) => m.name === '性能测试'), false);

    const turnsBefore = h.fake.turns.length;
    assert.equal((await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true })).status, 200);
    await h.idle(g.id);
    const grp = await h.group(g.id);
    const perf = grp.members.find((m: any) => m.name === '性能测试');
    assert.equal(perf.def.scope, 'group');
    assert.equal(perf.def.access, 'read');
    const msgs = await h.messages(g.id);
    assert.ok(msgs.some(m => /^✅ 性能测试 已加入群聊/.test(m.body)));
    assert.ok(msgs.some(m => /创建了新成员 性能测试（claude-haiku-5\.5 · medium，只读）：要求 P99 < 200ms/.test(m.body)));
    assert.ok(h.fake.turns.length > turnsBefore, 'the owner is told and carries on');

    // Save it to the project dir: from now on it follows the file.
    const save = (body: object) => h.owner.req('POST', `/api/groups/${g.id}/members/${perf.id}/save`, body);
    assert.equal((await save({ scope: 'project', dir: h.srv.plain, fileId: 'perf' })).status, 200);
    const file = join(h.srv.plain, '.agentchat', 'agents', 'perf.md');
    assert.ok(existsSync(file));
    assert.match(readFileSync(file, 'utf8'), /name: 性能测试[\s\S]*access: read[\s\S]*你负责压测。/);
    const saved = (await h.group(g.id)).members.find((m: any) => m.name === '性能测试');
    assert.equal(saved.def.scope, 'project');
    assert.equal((await save({ scope: 'project', dir: h.srv.plain, fileId: 'perf' })).status, 400); // no longer group-only

    // Refused: the card says so, nothing is added.
    result = '';
    script = async function* (req) {
      if (isOwnerTurn(req.prompt) && !result) result = (await callTool(req, 'create_member', { name: '文档', description: 'd', instructions: 'i', model: 'claude-haiku-5.5', reason: 'r' })).text;
      yield* reply('好');
    };
    await h.say(g.id, '写文档');
    await h.idle(g.id);
    card = (await h.cards(g.id)).filter(m => m.meta.approval?.kind === 'member').pop();
    await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
    await h.idle(g.id);
    assert.ok((await h.messages(g.id)).some(m => m.body === '✖ 创建者没有同意创建 文档。'));
    assert.equal((await h.group(g.id)).members.some((m: any) => m.name === '文档'), false);
  } finally {
    await h.owner.req('PUT', '/api/agent-models/codex-test/tags', { reset: true });
  }
});

test('owner policies: allow, deny, limits, and only the creator changes them', async () => {
  await h.owner.req('PUT', '/api/agent-models/codex-test/tags', { ownerUse: false });
  try {
    await putDef('qa', { name: '测试' });
    const g = await h.newGroup(['claude-opus-5.5']);
    const other = await person(g.id);
    assert.equal((await other.c.req('PATCH', `/api/groups/${g.id}`, { ownerCreate: 'allow' })).status, 403);
    assert.equal((await patch(g.id, { ownerInvite: 'deny', ownerCreate: 'allow' })).status, 200);
    const grp = await h.group(g.id);
    assert.equal(grp.ownerInvite, 'deny');
    assert.equal(grp.ownerCreate, 'allow');

    Object.assign(LIMITS, { maxCreated: 1 });
    const results: string[] = [];
    script = async function* (req) {
      if (isOwnerTurn(req.prompt) && !results.length) {
        assert.doesNotMatch(req.prompt, /【可以拉进群的 AI 成员】/);
        results.push((await callTool(req, 'invite_member', { member: 'qa', reason: 'x' })).text);
        results.push((await callTool(req, 'create_member', { name: '甲', description: 'd', instructions: 'i', model: 'codex-test', reason: 'r' })).text);
        results.push((await callTool(req, 'create_member', { name: '测试', description: 'd', instructions: 'i', model: 'claude-haiku-5.5', reason: 'r' })).text);
        results.push((await callTool(req, 'create_member', { name: '甲', description: 'd', instructions: 'i', model: 'claude-haiku-5.5', reason: 'r' })).text);
        results.push((await callTool(req, 'create_member', { name: '乙', description: 'd', instructions: 'i', model: 'claude-haiku-5.5', reason: 'r' })).text);
      }
      yield* reply('好');
    };
    await h.say(g.id, '@claude-opus-5.5 开始');
    await h.idle(g.id);
    assert.match(results[0]!, /本群不允许群主拉入 qa|不允许/);
    assert.match(results[1]!, /不能用 codex-test/);
    assert.match(results[2]!, /已经有叫 测试 的成员或定义/);
    assert.match(results[3]!, /甲 已加入群聊/);           // allowed: no card
    assert.match(results[4]!, /已经创建了 1 个新成员/);
  } finally {
    await h.owner.req('PUT', '/api/agent-models/codex-test/tags', { reset: true });
  }
});

// ---- model tags ----

test('model tags: defaults, your edits, and whether the owner may use a model', async () => {
  const models = async () => (await h.owner.req('GET', '/api/agent-models')).data.models as any[];
  const haiku = (await models()).find(m => m.id === 'claude-haiku-5.5');
  assert.deepEqual([haiku.tags.capability, haiku.tags.cost, haiku.tags.speed, haiku.ownerUse], ['standard', 'low', 'fast', true]);
  const r = await h.owner.req('PUT', '/api/agent-models/claude-haiku-5.5/tags', { cost: 'very-low', strengths: ['文档', '翻译'], note: '先试它', ownerUse: false });
  assert.equal(r.status, 200);
  const edited = r.data.models.find((m: any) => m.id === 'claude-haiku-5.5');
  assert.deepEqual([edited.tags.cost, edited.tags.strengths, edited.tags.capability, edited.ownerUse], ['very-low', ['文档', '翻译'], 'standard', false]);
  assert.equal((await h.owner.req('PUT', '/api/agent-models/nope/tags', { cost: 'low' })).status, 404);
  assert.equal((await h.owner.req('PUT', '/api/agent-models/claude-haiku-5.5/tags', { cost: 'free' })).status, 400);

  // The owner no longer gets to pick it.
  const g = await h.newGroup(['claude-opus-5.5']);
  let prompt = '';
  script = async function* (req) { if (isOwnerTurn(req.prompt)) prompt = req.prompt; yield* reply('好'); };
  await h.say(g.id, '开始');
  await h.idle(g.id);
  assert.doesNotMatch(prompt, /- claude-haiku-5\.5/);
  assert.match(prompt, /- claude-sonnet-5\.5（Claude Code）：能力强，价格中/);

  const back = await h.owner.req('PUT', '/api/agent-models/claude-haiku-5.5/tags', { reset: true });
  const reset = back.data.models.find((m: any) => m.id === 'claude-haiku-5.5');
  assert.deepEqual([reset.tags.cost, reset.ownerUse], ['low', true]);

  const line = describeModel({ ...reset, efforts: ['low', 'high'], defaultEffort: 'low' });
  assert.match(line, /擅长 文档、简单修改、整理；effort 可选 low\/high（默认 low）$/);
});

// ---- listening in ----

test('with two people, un-@ messages go to the triage model first; it wakes the owner only when needed', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  const bob = await person(g.id);
  decide = i => i.fresh.some(m => m.body.includes('README')) ? { join: true, reason: '有人要改 README' } : { join: false, reason: '闲聊' };
  let ownerPrompt = '';
  script = async function* (req) { if (isOwnerTurn(req.prompt)) ownerPrompt = req.prompt; yield* reply('我来安排'); };

  // A burst of chat is judged once, together.
  await bob.say('中午吃什么');
  await h.say(g.id, '面馆吧');
  await h.idle(g.id);
  assert.equal(judged.length, 1);
  assert.deepEqual(judged[0]!.fresh.map(m => m.body), ['中午吃什么', '面馆吧']);
  assert.equal(judged[0]!.ownerName, 'claude-opus-5.5');
  assert.deepEqual(judged[0]!.people.sort(), ['alice', 'p' + seq].sort());
  assert.equal(h.fake.turns.length, 0);

  await bob.say('README 里的安装步骤过时了，谁改一下');
  await h.idle(g.id);
  assert.equal(judged.length, 2);
  assert.deepEqual(judged[1]!.earlier.slice(-2).map(m => m.body), ['中午吃什么', '面馆吧']);
  assert.equal(h.fake.turns.length, 1);
  assert.match(ownerPrompt, /【旁听】.*旁听判断认为可能需要你：有人要改 README/);
  assert.match(ownerPrompt, /只回复 \[\[PASS\]\]/);
  // Triage costs count toward the budget.
  assert.ok(Math.abs((await h.group(g.id)).spentUsd - (0.002 * 2 + 0.01)) < 1e-9);

  // @ someone: no triage, as before.
  await bob.say('@claude-sonnet-5.5 你看下');
  await h.say(g.id, '@p' + seq + ' 好的');
  await h.idle(g.id);
  assert.equal(judged.length, 2);
  assert.equal(turnsOf('claude-sonnet-5.5').length, 1);
});

test('the owner passes: its reply disappears but its cost stays; listening can be switched off', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const bob = await person(g.id);
  const sock = await h.owner.socket();
  script = async function* (req) {
    if (isOwnerTurn(req.prompt)) { yield* reply('[[PASS]]'); return; }
    yield* reply('?');
  };
  await bob.say('周末去爬山吗');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1);
  const deleted = await sock.waitFor(e => e.type === 'message.deleted' && e.groupId === g.id);
  const msgs = await h.messages(g.id);
  assert.ok(!msgs.some(m => m.id === deleted.id));
  assert.ok(!msgs.some(m => m.body.includes('PASS')));
  assert.ok(Math.abs((await h.group(g.id)).spentUsd - 0.012) < 1e-9);
  sock.ws.close();

  // A pass among other work is just text: only a reply that is exactly [[PASS]] goes away.
  script = async function* (req) { if (isOwnerTurn(req.prompt)) { yield* reply('好的，[[PASS]] 不是这个意思'); return; } yield* reply('?'); };
  await bob.say('README 要改');
  await h.idle(g.id);
  assert.ok((await h.messages(g.id)).some(m => m.body.startsWith('好的，[[PASS]]')));

  // Off: people's un-@ messages reach nobody.
  assert.equal((await patch(g.id, { listen: false })).status, 200);
  assert.equal((await h.group(g.id)).listen, false);
  const before = h.fake.turns.length;
  await bob.say('README 要改');
  await h.idle(g.id);
  assert.equal(judged.length, 2);
  assert.equal(h.fake.turns.length, before);
  // Still reachable with @.
  await bob.say('@claude-opus-5.5 改 README');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, before + 1);
});

test('a failed triage still lets the owner look; a single person is never triaged', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  // Just alice: un-@ goes straight to the owner, no triage.
  await h.say(g.id, '开始');
  await h.idle(g.id);
  assert.equal(judged.length, 0);
  assert.equal(h.fake.turns.length, 1);
  assert.doesNotMatch(h.fake.turns[0]!.prompt, /【旁听】/);

  const bob = await person(g.id);
  decide = () => { throw new Error('网关超时'); };
  await bob.say('这个需求要不要改');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 2);
  assert.match(h.fake.turns[1]!.prompt, /【旁听】.*请你判断需不需要参与/);
});

test('triage answers are read leniently', () => {
  assert.deepEqual(parseTriage('JOIN: 有人提需求'), { join: true, reason: '有人提需求' });
  assert.deepEqual(parseTriage('pass：闲聊'), { join: false, reason: '闲聊' });
  assert.equal(parseTriage('我觉得应该叫群主').join, true); // unclear → the owner decides
});

test('listen-model treats all available runtimes equally (Claude Code, Codex, Kiro, API)', async () => {
  const r = await h.owner.req('GET', '/api/listen-model');
  assert.equal(r.status, 200);
  const ids = r.data.options.map((o: any) => o.id);
  assert.ok(ids.includes('claude-haiku-5.5'), 'claude-code listed');
  assert.ok(ids.includes('codex-test'), 'codex listed');
  assert.ok(ids.includes('kiro-test'), 'acp:kiro listed');
  assert.ok(ids.includes('api-test'), 'api listed');

  // Owner can choose Codex or Kiro as the listening triage model without restriction.
  const setCodex = await h.owner.req('PUT', '/api/listen-model', { value: 'codex-test' });
  assert.equal(setCodex.status, 200);
  assert.equal(setCodex.data.effective, 'codex-test');
  const setKiro = await h.owner.req('PUT', '/api/listen-model', { value: 'kiro-test' });
  assert.equal(setKiro.status, 200);
  assert.equal(setKiro.data.effective, 'kiro-test');
  await h.owner.req('PUT', '/api/listen-model', { value: '' });
});

// ---- context, reset, compact ----

test('context use is shown per member; reset starts over, compact asks the runtime', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = async function* () {
    yield { type: 'context', used: 150_000, window: 200_000 };
    yield* reply('好', 'sess-1');
  };
  await h.say(g.id, '开始');
  await h.idle(g.id);
  const owner = (await h.group(g.id)).members.find((m: any) => m.kind === 'agent');
  assert.deepEqual([owner.context.used, owner.context.window], [150_000, 200_000]);

  const compact = await h.owner.req('POST', `/api/groups/${g.id}/members/${owner.id}/compact`);
  assert.equal(compact.status, 200);
  assert.deepEqual(h.fake.compacted.map(c => [c.sessionId, c.model]), [['sess-1', 'claude-opus-5-5']]);
  assert.equal(compact.data.group.members.find((m: any) => m.id === owner.id).context.used, 20_000);
  assert.ok((await h.messages(g.id)).some(m => m.body === '🗜 alice 压缩了 claude-opus-5.5 的上下文（150k → 20k）'));
  assert.ok(Math.abs(compact.data.group.spentUsd - 0.06) < 1e-9); // the turn + the compaction

  h.fake.compactResult = { ok: false, message: '会话太短' };
  await h.owner.req('POST', `/api/groups/${g.id}/members/${owner.id}/compact`);
  assert.ok((await h.messages(g.id)).some(m => m.body.startsWith('⚠ 压缩 claude-opus-5.5 的上下文没有成功：会话太短')));
  h.fake.compactResult = { ok: true, message: '', used: 20_000, window: 200_000, costUsd: 0.05 };

  const other = await h.newGroup(['claude-sonnet-5.5']);
  assert.equal((await h.owner.req('POST', `/api/groups/${other.id}/members/${owner.id}/reset`)).status, 404);
  const reset = await h.owner.req('POST', `/api/groups/${g.id}/members/${owner.id}/reset`);
  assert.equal(reset.status, 200);
  assert.equal(reset.data.group.members.find((m: any) => m.id === owner.id).context, null);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members/${owner.id}/compact`)).status, 400); // no session now

  // The next turn starts fresh, with the recent history.
  await h.say(g.id, '继续');
  await h.idle(g.id);
  const last = h.fake.turns[h.fake.turns.length - 1]!;
  assert.equal(last.resumeId, null);
  assert.match(last.prompt, /【最近的群消息】/);
});

// ---- DeepSeek ----

test('DeepSeek: listed with or without a key, Claude Code pointed at its endpoint, cost from tokens', () => {
  const prev = process.env.DEEPSEEK_API_KEY;
  try {
    delete process.env.DEEPSEEK_API_KEY;
    let snap = new ModelCatalog({ detect: false }).snapshot();
    const rt = snap.runtimes.find(r => r.runtime === 'claude-code:deepseek')!;
    assert.equal(rt.available, false);
    assert.match(rt.reason!, /DEEPSEEK_API_KEY/);
    assert.deepEqual(snap.models.filter(m => m.provider === 'DeepSeek').map(m => m.id).sort(), ['deepseek-flash', 'deepseek-flash-api', 'deepseek-v4-pro', 'deepseek-v4-pro-api']);

    process.env.DEEPSEEK_API_KEY = 'sk-test';
    snap = new ModelCatalog({ detect: false }).snapshot();
    assert.equal(snap.runtimes.find(r => r.runtime === 'api:deepseek')!.available, true);
    const pro = snap.models.find(m => m.id === 'deepseek-v4-pro')!;
    assert.equal(pro.model, 'deepseek-v4-pro[1m]');
    assert.equal(pro.tags!.cost, 'low');

    const s = providerSetup('claude-code:deepseek', pro.model);
    assert.equal(s.env.ANTHROPIC_BASE_URL, 'https://api.deepseek.com/anthropic');
    assert.equal(s.env.ANTHROPIC_AUTH_TOKEN, 'sk-test');
    assert.equal(s.env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'deepseek-v4-pro[1m]');
    assert.equal(s.env.CLAUDE_CODE_SUBAGENT_MODEL, 'deepseek-flash');
    assert.deepEqual(s.settingSources, ['project', 'local']); // your own ~/.claude env must not win
    assert.equal(providerSetup('claude-code', 'claude-opus-5-5').settingSources, undefined);
  } finally {
    if (prev === undefined) delete process.env.DEEPSEEK_API_KEY; else process.env.DEEPSEEK_API_KEY = prev;
  }
  // Half price off-peak (Saturday), full price at peak (Monday 02:00 UTC).
  const u = { input: 1_000_000, cached: 1_000_000, output: 1_000_000 };
  const p = DEEPSEEK_PRICES['deepseek-flash']!;
  assert.ok(Math.abs(costOf(p, u, new Date('2026-11-30T02:00:00Z')) - 1.506) < 1e-9);
  assert.ok(Math.abs(costOf(p, u, new Date('2026-11-28T02:00:00Z')) - 0.753) < 1e-9);
});

test('GET /api/listen-model?refresh=1 works cleanly for both owner and regular members without triggering unguarded probes', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const bob = await person(g.id);
  const rOwner = await h.owner.req('GET', '/api/listen-model?refresh=1');
  assert.equal(rOwner.status, 200);
  assert.ok(Array.isArray(rOwner.data.options));
  const rMember = await bob.c.req('GET', '/api/listen-model?refresh=1');
  assert.equal(rMember.status, 200);
  assert.ok(Array.isArray(rMember.data.options));
});
