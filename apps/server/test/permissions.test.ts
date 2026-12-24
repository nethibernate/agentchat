import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

type R = { allow: boolean; message?: string };
const bash = (req: TurnRequest, command: string) => req.approve({ tool: 'Bash', input: { command }, signal: req.signal });
const cards = (gid: string) => h.cards(gid);
const audit = async (gid: string) => (await h.owner.req('GET', `/api/groups/${gid}/audit`)).data.entries as any[];
const setTier = (gid: string, permission: string) => h.owner.req('PATCH', `/api/groups/${gid}`, { permission });

test('default tier: everyday commands run, dangerous ones ask; "always allow" covers the next one', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const got: R[] = [];
  script = async function* (req, i) {
    if (i === 1) {
      got.push(await req.approve({ tool: 'Edit', input: { file_path: join(req.cwds[0]!, 'a.ts') }, signal: req.signal }));
      got.push(await bash(req, 'npm test'));
      got.push(await bash(req, 'git status && git diff'));
      got.push(await bash(req, 'git push origin main'));     // card → "always allow"
    } else {
      got.push(await bash(req, 'git push origin feature'));  // covered by the rule now
    }
    yield* reply('ok');
  };
  await h.say(g.id, '推送');
  const card = await h.until(async () => (await cards(g.id)).find(m => m.meta.approval.state === 'pending'));
  assert.equal(card.meta.approval.reason, '推送到远端');
  assert.equal(card.meta.approval.rule, 'git push');
  assert.equal((await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true, always: true })).status, 200);
  await h.idle(g.id);
  assert.deepEqual((await h.group(g.id)).rules, ['git push']);
  const decided = (await cards(g.id))[0];
  assert.equal(decided.meta.approval.always, true);

  await h.say(g.id, '再推一次');
  await h.idle(g.id);
  assert.deepEqual(got.map(r => r.allow), [true, true, true, true, true]);
  assert.equal((await cards(g.id)).length, 1, 'only the first push asked');

  const log = await audit(g.id);
  const find = (d: string) => log.find(e => e.detail === d);
  assert.equal(find('npm test').decision, 'auto-allow');
  assert.equal(find('git push origin main').decision, 'allowed');
  assert.match(find('git push origin main').decidedBy, /alice（始终允许「git push」）/);
  assert.equal(find('git push origin feature').decision, 'rule');

  // The creator can take the rule back.
  assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/rules?rule=${encodeURIComponent('git push')}`)).status, 200);
  assert.deepEqual((await h.group(g.id)).rules, []);
});

test('read-only tier: reads pass, everything else is refused without asking', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  assert.equal((await setTier(g.id, 'readonly')).status, 200);
  const got: Record<string, R> = {};
  let editsAllowed: boolean | undefined;
  script = async function* (req) {
    editsAllowed = req.editsAllowed;
    got.ls = await bash(req, 'ls -la && git log --oneline -3');
    got.test = await bash(req, 'npm test');
    got.edit = await req.approve({ tool: 'Edit', input: { file_path: join(req.cwds[0]!, 'a.ts') }, signal: req.signal });
    got.web = await req.approve({ tool: 'WebFetch', input: { url: 'https://example.com' }, signal: req.signal });
    yield* reply('只看了看');
  };
  await h.say(g.id, '看看');
  await h.idle(g.id);
  assert.equal(editsAllowed, false);
  assert.equal(got.ls!.allow, true);
  for (const k of ['test', 'edit', 'web']) {
    assert.equal(got[k]!.allow, false, k);
    assert.match(got[k]!.message!, /只读/, k);
  }
  assert.equal((await cards(g.id)).length, 0);
  assert.match(h.fake.turns[0]!.prompt, /权限：只读/);
});

test('full tier: commands run without asking, but paths outside the workspace still ask', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await setTier(g.id, 'full');
  const got: R[] = [];
  script = async function* (req) {
    got.push(await bash(req, 'rm -rf build && npm install left-pad'));
    got.push(await req.approve({ tool: 'WebFetch', input: { url: 'https://example.com' }, signal: req.signal }));
    got.push(await req.approve({ tool: 'Read', input: { file_path: 'C:\\Users\\x\\.ssh\\id_rsa' }, blockedPath: 'C:\\Users\\x\\.ssh\\id_rsa', signal: req.signal }));
    yield* reply('ok');
  };
  await h.say(g.id, '清理');
  const card = await h.until(async () => (await cards(g.id)).find(m => m.meta.approval.state === 'pending'));
  assert.equal(card.meta.approval.kind, 'outside');
  assert.equal(card.meta.approval.rule, null, 'no "always allow" for outside paths');
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
  assert.deepEqual(got.map(r => r.allow), [true, true, false]);
});

test('switching tiers settles pending cards: full approves them, read-only denies them', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const got: R[] = [];
  script = async function* (req) { got.push(await bash(req, 'git push')); yield* reply('ok'); };
  await h.say(g.id, '推');
  await h.until(async () => (await cards(g.id)).some(m => m.meta.approval.state === 'pending'));
  await setTier(g.id, 'full');
  await h.idle(g.id);
  assert.equal(got[0]!.allow, true);
  assert.match((await cards(g.id))[0].meta.approval.decidedBy, /alice（完全授权）/);

  await setTier(g.id, 'default');
  await h.say(g.id, '再推');
  await h.until(async () => (await cards(g.id)).some(m => m.meta.approval.state === 'pending'));
  await setTier(g.id, 'readonly');
  await h.idle(g.id);
  assert.equal(got[1]!.allow, false);
});

test("a blocked path inside the agent's own dir is not 'outside': rm there asks as a deletion", async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  let got: R | undefined;
  script = async function* (req) {
    // What Claude Code sends for `rm tmp.txt` in default mode.
    got = await req.approve({ tool: 'Bash', input: { command: 'rm tmp.txt' }, blockedPath: join(req.cwds[0]!, 'tmp.txt'), signal: req.signal });
    yield* reply('ok');
  };
  await h.say(g.id, '删掉临时文件');
  const card = await h.until(async () => (await cards(g.id)).find(m => m.meta.approval.state === 'pending'));
  assert.equal(card.meta.approval.reason, '删除文件');
  assert.equal(card.meta.approval.kind, 'command');
  assert.equal(card.meta.approval.rule, 'rm');
  assert.equal(card.meta.approval.detail, 'rm tmp.txt');
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
  assert.equal(got!.allow, false);
});

test('a new group can start read-only; only the creator changes tiers or reads the audit log', async () => {
  const g = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'ro', permission: 'readonly' })).data.group;
  assert.equal(g.permission, 'readonly');
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  await bob.req('POST', `/api/invites/${code}/redeem`, { name: `bob${Date.now() % 10000}`, password: 'password123' });
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [(await bob.req('GET', '/api/me')).data.user.id] });
  assert.equal((await bob.req('PATCH', `/api/groups/${g.id}`, { permission: 'full' })).status, 403);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/audit`)).status, 403);
  assert.equal((await bob.req('DELETE', `/api/groups/${g.id}/rules?rule=x`)).status, 403);
});

test('bypass tier: everything goes through without a card, outside the workspace too, and it is logged', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'codex-test']);
  assert.equal((await setTier(g.id, 'bypass')).status, 200);
  const got: R[] = [];
  script = async function* (req) {
    got.push(await bash(req, 'rm -rf build && git push --force'));
    got.push(await req.approve({ tool: 'Read', input: { file_path: 'D:/other/notes.md' }, blockedPath: 'D:/other/notes.md', signal: req.signal }));
    got.push(await req.approve({ tool: 'Write', input: { file_path: 'D:/other/out.md' }, signal: req.signal }));
    got.push(await req.approve({ tool: 'mcp__idea-mcp__read_file', input: {}, signal: req.signal }));
    yield* reply('ok');
  };
  await h.say(g.id, '@claude-opus-5.5 @codex-test 干活');
  await h.idle(g.id);
  assert.ok(got.length >= 8 && got.every(r => r.allow), JSON.stringify(got));
  assert.equal((await cards(g.id)).length, 0);
  const log = await audit(g.id);
  assert.ok(log.some(e => e.level === 'outside' && e.decision === 'auto-allow' && e.reason === '全部放行'));
  // Codex gets no sandbox limits on top; Claude Code has none to lift.
  const codexTurn = h.fake.turns.find(t => t.runtime === 'codex')!;
  assert.equal(codexTurn.fullAccess, true);
  assert.match(h.fake.turns[0]!.prompt, /权限：全部放行——/);

  // Switching to bypass also lets through what was already waiting.
  await setTier(g.id, 'default');
  script = async function* (req) { got.push(await req.approve({ tool: 'Read', input: { file_path: 'D:/x' }, blockedPath: 'D:/x', signal: req.signal })); yield* reply('ok'); };
  await h.say(g.id, '@claude-opus-5.5 读');
  await h.until(async () => (await cards(g.id)).some(m => m.meta.approval.state === 'pending'));
  await setTier(g.id, 'bypass');
  await h.idle(g.id);
  assert.equal(got.at(-1)!.allow, true);
});

test('per-turn spend cap: $5 by default, adjustable, 0 leaves only the group budget', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  assert.equal((await h.group(g.id)).turnBudgetUsd, 5);
  await h.say(g.id, '一');
  await h.idle(g.id);
  assert.equal(h.fake.turns.at(-1)!.budgetUsd, 5);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { turnBudgetUsd: 12 })).status, 200);
  await h.say(g.id, '二');
  await h.idle(g.id);
  assert.equal(h.fake.turns.at(-1)!.budgetUsd, 12);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { turnBudgetUsd: 0, budgetUsd: 30 });
  await h.say(g.id, '三');
  await h.idle(g.id);
  const left = 30 - (await h.group(g.id)).spentUsd + 0.01; // spent includes this last turn
  assert.ok(Math.abs(h.fake.turns.at(-1)!.budgetUsd - left) < 1e-9);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { turnBudgetUsd: -1 })).status, 400);
});

test('Claude Code members are told how to load deferred MCP tools, for themselves and their subagents', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'codex-test']);
  await h.say(g.id, '@claude-opus-5.5 @codex-test 看看');
  await h.idle(g.id);
  const claude = h.fake.turns.find(t => t.runtime === 'claude-code')!;
  const codex = h.fake.turns.find(t => t.runtime === 'codex')!;
  assert.match(claude.systemAppend, /ToolSearch/);
  assert.match(claude.systemAppend, /子 agent 也只看得到这些工具的名字/);
  // One garbled call ("No such tool available") must not make a member give up on the IDE's MCP.
  assert.match(claude.systemAppend, /No such tool available[^\n]*照列表里的原名[^\n]*再调用一次/);
  assert.doesNotMatch(codex.systemAppend, /ToolSearch/);
});

test('a group budget of $0 means no limit', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: 0.01 });
  await h.say(g.id, '一');
  await h.idle(g.id);            // spends $0.01: the budget is used up
  await h.say(g.id, '二');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1, 'paused at the budget');
  assert.ok((await h.messages(g.id)).some(m => m.body.startsWith('⏸ 本群已花费')));

  const r = await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: 0 });
  assert.equal(r.status, 200);
  assert.equal(r.data.group.budgetUsd, 0);
  assert.ok((await h.messages(g.id)).some(m => m.body === 'alice 取消了本群的预算上限'));
  await h.say(g.id, '三');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 2, 'runs again with no budget');
  assert.equal(h.fake.turns.at(-1)!.budgetUsd, 5, 'the per-turn cap still applies');

  await h.owner.req('PATCH', `/api/groups/${g.id}`, { turnBudgetUsd: 0 });
  await h.say(g.id, '四');
  await h.idle(g.id);
  assert.equal(h.fake.turns.at(-1)!.budgetUsd, Infinity, 'no cap at all');
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: -1 })).status, 400);
});

test('hardening: awk/perl/git -c and outside shell reads are denied in readonly and ask outside in full', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await setTier(g.id, 'readonly');
  const ro: R[] = [];
  script = async function* (req) {
    ro.push(await bash(req, `awk 'BEGIN { system("id") }'`));
    ro.push(await bash(req, `perl -e 'print 1'`));
    ro.push(await bash(req, 'cat C:\\Users\\x\\.ssh\\id_rsa'));
    ro.push(await bash(req, 'cat ../../.env'));
    ro.push(await bash(req, 'git -c core.pager=x status'));
    yield* reply('ok');
  };
  await h.say(g.id, '只读检查');
  await h.idle(g.id);
  assert.ok(ro.every(r => !r.allow), JSON.stringify(ro));
  assert.equal((await cards(g.id)).length, 0);

  // Even in full tier, shell commands reading outside the workspace still ask as 'outside' with no always-allow rule.
  await setTier(g.id, 'full');
  let fullRes: R | undefined;
  script = async function* (req) {
    fullRes = await bash(req, 'cat C:\\Users\\x\\.ssh\\id_rsa');
    yield* reply('ok');
  };
  await h.say(g.id, '完全授权读外部');
  const card = await h.until(async () => (await cards(g.id)).find(m => m.meta.approval.state === 'pending'));
  assert.equal(card.meta.approval.kind, 'outside');
  assert.equal(card.meta.approval.rule, null);
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
  assert.equal(fullRes?.allow, false);

  // Relative parent escape (../../) and ~/ on file tools are also caught as outside!
  let relRes: R | undefined;
  script = async function* (req) {
    relRes = await req.approve({ tool: 'Read', input: { file_path: '../../.ssh/id_rsa' }, signal: req.signal });
    yield* reply('ok');
  };
  await h.say(g.id, '相对路径读外部');
  const card2 = await h.until(async () => (await cards(g.id)).find(m => m.meta.approval.state === 'pending'));
  assert.equal(card2.meta.approval.kind, 'outside');
  assert.equal(card2.meta.approval.rule, null);
  await h.owner.req('POST', `/api/approvals/${card2.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
  assert.equal(relRes?.allow, false);
});

test('global group limits dynamically apply to uncustomized groups while preserving per-group overrides and enforcing maxRounds', async () => {
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  assert.equal((await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-limits', password: 'password123' })).status, 200);

  try {
    // Factory defaults are visible to any signed-in user; only owner may modify global defaults.
    const init = await bob.req('GET', '/api/settings/group-limits');
    assert.equal(init.status, 200);
    assert.deepEqual(init.data.limits, { budgetUsd: 20, turnBudgetUsd: 5, maxRounds: 20 });
    assert.equal((await bob.req('PATCH', '/api/settings/group-limits', { budgetUsd: 50 })).status, 403);
    assert.equal((await h.owner.req('PATCH', '/api/settings/group-limits', { maxRounds: 2.5 })).status, 400);
    assert.equal((await h.owner.req('PATCH', '/api/settings/group-limits', { maxRounds: 501 })).status, 400);

    // Group A stays uncustomized; Group B overrides budgetUsd and maxRounds individually.
    const gA = await h.newGroup(['claude-opus-5.5']);
    const gB = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
    assert.equal((await h.owner.req('PATCH', `/api/groups/${gB.id}`, { budgetUsd: 88, maxRounds: 2 })).status, 200);

    // Update global defaults → Group A updates immediately, Group B keeps custom budgetUsd=88 & maxRounds=2 while inheriting turnBudgetUsd=9!
    const upd = await h.owner.req('PATCH', '/api/settings/group-limits', { budgetUsd: 60, turnBudgetUsd: 9, maxRounds: 35 });
    assert.equal(upd.status, 200, JSON.stringify(upd.data));
    assert.deepEqual(upd.data.limits, { budgetUsd: 60, turnBudgetUsd: 9, maxRounds: 35 });

    const aAfter = await h.group(gA.id);
    assert.deepEqual([aAfter.budgetUsd, aAfter.turnBudgetUsd, aAfter.maxRounds], [60, 9, 35]);
    assert.deepEqual(aAfter.customLimits, { budgetUsd: false, turnBudgetUsd: false, maxRounds: false });

    const bAfter = await h.group(gB.id);
    assert.deepEqual([bAfter.budgetUsd, bAfter.turnBudgetUsd, bAfter.maxRounds], [88, 9, 2]);
    assert.deepEqual(bAfter.customLimits, { budgetUsd: true, turnBudgetUsd: false, maxRounds: true });

    // New group also inherits the updated global defaults automatically.
    const gC = await h.newGroup(['claude-opus-5.5']);
    const cInfo = await h.group(gC.id);
    assert.deepEqual([cInfo.budgetUsd, cInfo.turnBudgetUsd, cInfo.maxRounds], [60, 9, 35]);

    // Per-group maxRounds=2 on Group B actually pauses AI ping-pong after 2 autonomous rounds!
    script = req => reply(req.systemAppend.includes('claude-opus-5.5') ? '@claude-sonnet-5.5 你看下' : '@claude-opus-5.5 回给你');
    await h.say(gB.id, '@claude-opus-5.5 开始');
    await h.idle(gB.id);
    assert.equal(h.fake.turns.length, 3, '1 human-triggered turn + 2 autonomous rounds = 3 turns total');
    assert.ok((await h.messages(gB.id)).some(m => m.body.includes('已连续 2 轮没有人类参与')));

    // Resetting Group B back to null restores global defaults (budgetUsd=60, maxRounds=35).
    const rst = await h.owner.req('PATCH', `/api/groups/${gB.id}`, { budgetUsd: null, maxRounds: null });
    assert.equal(rst.status, 200, JSON.stringify(rst.data));
    assert.deepEqual([rst.data.group.budgetUsd, rst.data.group.maxRounds], [60, 35]);
    assert.deepEqual(rst.data.group.customLimits, { budgetUsd: false, turnBudgetUsd: false, maxRounds: false });

    // Non-owner group creator may set positive maxRounds, but gets 403 on maxRounds: 0.
    const ownerId = (await h.owner.req('GET', '/api/me')).data.user.id as string;
    const bobG = (await bob.req('POST', '/api/groups', { name: 'bob-rounds-g', userIds: [ownerId] })).data.group;
    assert.equal((await bob.req('PATCH', `/api/groups/${bobG.id}`, { maxRounds: 15 })).status, 200);
    assert.equal((await bob.req('PATCH', `/api/groups/${bobG.id}`, { maxRounds: 0 })).status, 403);

    // Replaying identical custom values must not post duplicate system notices.
    const countBefore = (await bob.req('GET', `/api/groups/${bobG.id}/messages?limit=50`)).data.messages.length;
    assert.equal((await bob.req('PATCH', `/api/groups/${bobG.id}`, { maxRounds: 15 })).status, 200);
    assert.equal((await bob.req('GET', `/api/groups/${bobG.id}/messages?limit=50`)).data.messages.length, countBefore);

    // Security boundary: when global default is 0 (unlimited), non-owner CANNOT use null ("恢复全局") to remove a hard cap!
    assert.equal((await h.owner.req('PATCH', '/api/settings/group-limits', { budgetUsd: 0, maxRounds: 0 })).status, 200);
    assert.equal((await h.owner.req('PATCH', `/api/groups/${bobG.id}`, { budgetUsd: 10 })).status, 200);
    assert.equal((await bob.req('PATCH', `/api/groups/${bobG.id}`, { budgetUsd: null })).status, 403);
    assert.equal((await bob.req('PATCH', `/api/groups/${bobG.id}`, { maxRounds: null })).status, 403);
    // Hub owner CAN reset bobG back to global 0 cleanly.
    const ownerRst = await h.owner.req('PATCH', `/api/groups/${bobG.id}`, { budgetUsd: null, maxRounds: null });
    assert.equal(ownerRst.status, 200, JSON.stringify(ownerRst.data));
    assert.deepEqual([ownerRst.data.group.budgetUsd, ownerRst.data.group.maxRounds], [0, 0]);
  } finally {
    await h.owner.req('PATCH', '/api/settings/group-limits', { budgetUsd: 20, turnBudgetUsd: 5, maxRounds: 20 });
  }
});
