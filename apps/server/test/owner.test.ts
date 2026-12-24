import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reply, callTool, type Script } from '../src/agents/fake.ts';
import type { AgentEvent } from '../src/agents/adapter.ts';
import { LIMITS } from '../src/agents/runner.ts';
import { agentHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

const OPUS = 'claude-opus-5-5', SONNET = 'claude-sonnet-5-5';
const sysBodies = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);
const textBodies = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'text').map(m => m.body as string);

test('owner is optional until set; only the creator can change it, and only to an agent', async () => {
  const noOwner = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], undefined, { setOwner: false });
  assert.equal((await h.group(noOwner.id)).ownerId, null);

  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  const grp = await h.group(g.id);
  assert.equal(grp.ownerId, g.member('claude-opus-5.5').id);
  assert.ok((await sysBodies(g.id)).includes('alice 将 claude-opus-5.5 设为群主'));

  const sonnet = g.member('claude-sonnet-5.5').id;
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { ownerId: sonnet })).status, 200);
  assert.equal((await h.group(g.id)).ownerId, sonnet);
  const alice = (await h.group(g.id)).members.find((m: any) => m.name === 'alice').id;
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { ownerId: alice })).status, 400);

  // A member (not the creator) cannot change the owner.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' });
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [(await bob.req('GET', '/api/me')).data.user.id] });
  assert.equal((await bob.req('PATCH', `/api/groups/${g.id}`, { ownerId: g.member('claude-opus-5.5').id })).status, 403);
  assert.equal((await bob.req('PATCH', `/api/groups/${g.id}`, { name: 'bob 改的名' })).status, 200);
});

test('a message with no @ goes to the owner; one that @s only a person wakes nobody', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  await h.say(g.id, '后台要一个订单导出功能');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [OPUS]);
  await h.say(g.id, '@alice 自言自语');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1);
});

test('prompts tell each agent its role, the owner, the creators and the task board', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = async function* (req) {
    if (req.model === OPUS) await callTool(req, 'create_tasks', { tasks: [{ title: '写前端', assignee: 'claude-sonnet-5.5' }] });
    yield* reply(req.model === OPUS ? '@claude-sonnet-5.5 #1 交给你' : '好');
  };
  await h.say(g.id, '开始');
  await h.idle(g.id);
  const [ownerTurn, workerTurn] = h.fake.turns;
  assert.match(ownerTurn!.prompt, /你的角色：群主/);
  assert.match(ownerTurn!.prompt, /创建者：alice/);
  assert.deepEqual(ownerTurn!.tools.map(t => t.name).sort(), ['ask_human', 'confirm_doc', 'create_member', 'create_tasks', 'invite_member', 'list_docs', 'mark_done', 'read_doc', 'read_message', 'record_decision', 'set_duty', 'set_goal', 'stop_member', 'update_task', 'write_doc']);
  // Tool names may be rewritten before the model sees them; descriptions carry the name.
  for (const t of ownerTurn!.tools) assert.ok(t.description.startsWith(`【群工具 ${t.name}】`), t.name);
  assert.match(ownerTurn!.prompt, /【群工具 create_tasks】/);
  assert.match(workerTurn!.prompt, /你的角色：成员/);
  assert.match(workerTurn!.prompt, /群主是 claude-opus-5\.5/);
  assert.match(workerTurn!.prompt, /#1 \[待办\] 写前端 → claude-sonnet-5\.5（写）/);
  assert.deepEqual(workerTurn!.tools.map(t => t.name), ['update_task', 'read_message', 'ask_human', 'list_docs', 'read_doc', 'write_doc'], 'members get update_task, read_message and ask_human');
});

test('task board: owner creates and reassigns; a member updates only its own task', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5']);
  const results: Record<string, { ok: boolean; text: string }> = {};
  script = async function* (req, n) {
    if (req.model === OPUS && n === 1) {
      results.create = await callTool(req, 'create_tasks', { tasks: [
        { title: '后端接口', assignee: 'claude-sonnet-5.5' },
        { title: '评审', assignee: '@claude-haiku-5.5', mode: 'read' },
      ] });
      results.badName = await callTool(req, 'create_tasks', { tasks: [{ title: 'x', assignee: 'gpt' }] });
      yield* reply('@claude-sonnet-5.5 先做 #1');
    } else if (req.model === SONNET) {
      results.own = await callTool(req, 'update_task', { id: 1, status: 'done', note: '接口已合并' });
      results.other = await callTool(req, 'update_task', { id: 2, status: 'done' });
      results.reassign = await callTool(req, 'update_task', { id: 1, assignee: 'claude-haiku-5.5' });
      yield* reply('@claude-opus-5.5 #1 做完了');
    } else {
      yield* reply('收到');
    }
  };
  await h.say(g.id, '做导出');
  await h.idle(g.id);
  assert.ok(results.create!.ok && results.create!.text.includes('#1 后端接口') && results.create!.text.includes('#2 评审'));
  assert.ok(!results.badName!.ok && results.badName!.text.includes('没有名为「gpt」的成员'));
  assert.ok(results.own!.ok);
  assert.ok(!results.other!.ok && results.other!.text.includes('不是分给你的任务'));
  assert.ok(!results.reassign!.ok);
  const tasks = (await h.group(g.id)).tasks;
  assert.deepEqual(tasks.map((t: any) => [t.id, t.title, t.status, t.mode, t.note]),
    [[1, '后端接口', 'done', 'write', '接口已合并'], [2, '评审', 'todo', 'read', '']]);
});

test('mark_done sets the group done and notifies the creator; the next human message reopens it', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = async function* (req) {
    const r = await callTool(req, 'mark_done', { summary: '导出功能上线' });
    assert.ok(r.ok);
    yield* reply('@alice 已完成，请验收');
  };
  await h.say(g.id, '做完了吗');
  await h.idle(g.id);
  const grp = await h.group(g.id);
  assert.equal(grp.state, 'done');
  const notice = (await h.messages(g.id)).find(m => m.body.startsWith('✅ 群主 claude-opus-5.5 标记需求已完成'));
  assert.ok(notice);
  assert.deepEqual(notice.mentions, [grp.members.find((m: any) => m.name === 'alice').id]);

  script = () => reply('好的');
  await h.say(g.id, '还要加一个按日期筛选');
  await h.idle(g.id);
  assert.equal((await h.group(g.id)).state, 'idle');
});

test('an AI asking a person puts the group in need-user, and one reminder follows', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = () => reply('@alice 用方案 A 还是 B？');
  await h.say(g.id, '修一下支付回调');
  await h.idle(g.id);
  assert.equal((await h.group(g.id)).state, 'need-user');
  LIMITS.remindMs = 50;
  await h.until(async () => (await sysBodies(g.id)).some(b => b.startsWith('⏰ 这里还在等 @alice 回复')));
  await new Promise(r => setTimeout(r, 200));
  assert.equal((await sysBodies(g.id)).filter(b => b.startsWith('⏰')).length, 1, 'only one reminder');
  script = () => reply('好，用 A');
  await h.say(g.id, 'A');
  await h.idle(g.id);
  assert.equal((await h.group(g.id)).state, 'idle');
});

test('a person replying within the hand-off window takes over from the owner', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  LIMITS.unclaimedMs = 400;
  script = req => reply(req.model === OPUS ? '我来看' : '写完了');
  await h.say(g.id, '@claude-sonnet-5.5 写个函数');
  await h.until(async () => (await textBodies(g.id)).includes('写完了'));
  await h.say(g.id, '@alice 先别动，我自己看看');
  await new Promise(r => setTimeout(r, 600));
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [SONNET], 'the owner was not called');
});

test('approval requests stay out of the chat and out of what other AIs read', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = async function* (req) {
    if (req.model === SONNET) {
      yield { type: 'segment' } as AgentEvent;
      await req.approve({ tool: 'PowerShell', input: { command: 'git push origin main' }, signal: req.signal });
      yield* reply('测试通过');
      return;
    }
    yield* reply('验收完毕');
  };
  await h.say(g.id, '@claude-sonnet-5.5 跑测试');
  const card = await h.until(async () => (await h.cards(g.id)).find(m => m.meta?.approval?.state === 'pending'));
  const sonnetReply = (await h.messages(g.id)).find(m => m.senderId === g.member('claude-sonnet-5.5').id);
  assert.equal(card.meta.approval.replyId, sonnetReply.id);
  assert.equal(card.meta.approval.memberId, g.member('claude-sonnet-5.5').id);
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true });
  await h.idle(g.id);   // sonnet names nobody → the owner is woken
  const ownerPrompt = h.fake.turns.find(t => t.model === OPUS)!.prompt;
  assert.match(ownerPrompt, /\[#\d+ claude-sonnet-5\.5\]: 测试通过/);
  assert.doesNotMatch(ownerPrompt, /请求执行|请求过批准|git push origin/);
  assert.ok(!(await h.messages(g.id)).some(m => m.meta?.approval));
  const grp = await h.group(g.id);
  assert.notEqual(grp.lastMessage.meta?.approval !== undefined, true);
});

test('a failing member is retried once, then handed to the owner', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = req => req.model === SONNET
    ? [{ type: 'result', text: 'API Error: 529 overloaded', isError: true, costUsd: 0, durationMs: 1 } as AgentEvent]
    : reply('我换个方式处理');
  await h.say(g.id, '@claude-sonnet-5.5 跑测试');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [SONNET, SONNET, OPUS]);
  const sys = await sysBodies(g.id);
  assert.ok(sys.some(b => b.includes('claude-sonnet-5.5 这一轮出错（API Error: 529 overloaded），自动重试一次')));
  assert.ok(sys.some(b => b.includes('已交给群主 claude-opus-5.5 处理')));
  assert.match(h.fake.turns[1]!.prompt, /\[#\d+ alice\]: @claude-sonnet-5\.5 跑测试/, 'the retry sees the original request');
});

test('a failing owner is reported to the creator, and a budget overrun is not retried', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = () => [{ type: 'result', text: '本轮花费达到上限，已停止', isError: true, budgetExceeded: true, costUsd: 0, durationMs: 1 } as AgentEvent];
  await h.say(g.id, '做个大功能');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1, 'no automatic retry after a budget stop');
  const notice = (await h.messages(g.id)).find(m => m.body.startsWith('⚠ 群主 claude-opus-5.5 出错'));
  assert.ok(notice);
  assert.equal(notice.mentions.length, 1);
  assert.equal((await h.group(g.id)).state, 'need-user');
});

test('a silent member is reported to the owner, which can stop it', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  LIMITS.silentMs = 150;
  let stopResult = '';
  script = async function* (req) {
    if (req.model === SONNET) {
      yield { type: 'segment' } as AgentEvent;
      await new Promise<void>(r => req.signal.addEventListener('abort', () => r()));
      return;
    }
    stopResult = (await callTool(req, 'stop_member', { name: 'claude-sonnet-5.5' })).text;
    yield* reply('sonnet 卡住了，我已停止它');
  };
  await h.say(g.id, '@claude-sonnet-5.5 长任务');
  await h.idle(g.id);
  assert.equal(stopResult, '已停止 claude-sonnet-5.5。');
  const all = await h.messages(g.id);
  assert.ok(all.some(m => m.kind === 'system' && /claude-sonnet-5\.5 已经 \d+ 秒没有任何输出，已请群主 claude-opus-5\.5 查看/.test(m.body)));
  const stopped = all.find(m => m.senderId === g.member('claude-sonnet-5.5').id);
  assert.equal(stopped.meta.error, '已被群主停止');
  assert.deepEqual(h.fake.turns.map(t => t.model), [SONNET, OPUS], 'a stop by the owner is not retried');
});

test('when the group budget is spent, agents pause until the creator raises it', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: 0.015 });
  await h.say(g.id, '第一件事'); await h.idle(g.id);   // costs 0.01
  await h.say(g.id, '第二件事'); await h.idle(g.id);   // costs 0.01 → 0.02 spent
  await h.say(g.id, '第三件事'); await h.idle(g.id);   // blocked
  assert.equal(h.fake.turns.length, 2);
  const grp = await h.group(g.id);
  assert.equal(grp.spentUsd, 0.02);
  assert.ok((await sysBodies(g.id)).some(b => b.startsWith('⏸ 本群已花费 $0.02，达到预算 $0.015')));
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { budgetUsd: 1 });
  await h.say(g.id, '继续'); await h.idle(g.id);
  assert.equal(h.fake.turns.length, 3);
  assert.match(h.fake.turns[2]!.prompt, /第三件事/, 'the blocked message is not lost');
});

test('@all from a person wakes every AI and notifies every other person; from an AI it only notifies people', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5']);
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const carl = h.srv.client();
  const carlId = (await carl.req('POST', `/api/invites/${code}/redeem`, { name: 'carl', password: 'password123' })).data.user.id;
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [carlId] });

  await h.say(g.id, '@all 今天下午五点前把进度同步一下');
  await h.idle(g.id);
  // Every AI answers (the owner may also be called back to sum up the replies).
  assert.deepEqual([...new Set(h.fake.turns.map(t => t.model))].sort(), [OPUS, 'claude-haiku-5-5', SONNET].sort());
  const notes = (await carl.req('GET', '/api/notifications')).data.notifications as any[];
  assert.ok(notes.some(n => n.kind === 'mention' && n.body.includes('@all')));

  // An AI's @all: people hear it, other AIs stay quiet unless named.
  h.reset();
  h.setScript((req) => reply(req.model === OPUS ? '@all 我开始合并，大家先别动主目录' : '收到'));
  await h.say(g.id, '@claude-opus-5.5 开始合并');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [OPUS]);
  let said = false;
  h.setScript((req) => reply(req.model !== OPUS ? '测试通过' : said ? '好' : (said = true, '@all 合并完了，@claude-haiku-5.5 跑一下测试')));
  await h.say(g.id, '@claude-opus-5.5 好了吗');
  await h.idle(g.id);
  // Only the named AI was woken (then the owner, to judge its unaddressed reply).
  assert.deepEqual(h.fake.turns.map(t => t.model), [OPUS, OPUS, 'claude-haiku-5-5', OPUS]);

  // Nobody may take the name.
  const { code: c2 } = (await h.owner.req('POST', '/api/invites')).data;
  const r = await h.srv.client().req('POST', `/api/invites/${c2}/redeem`, { name: 'All', password: 'password123' });
  assert.equal(r.status, 400);
});

test('layered escalation prompts and direct-reply routing avoid unnecessary owner relays', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5']);
  let ownerPhase = 0;
  let workerPhase = 0;
  script = async function* (req) {
    if (req.model === OPUS) {
      ownerPhase++;
      if (ownerPhase === 1) {
        assert.match(req.prompt, /不要当纯传话筒/);
        assert.match(req.prompt, /包括成员直接向人类确认的结论/);
        yield* reply('@claude-sonnet-5.5 实现订单导出接口');
      } else {
        // When worker finishes and hands back, owner receives the full Q&A context via lastSeenId.
        assert.match(req.prompt, /是否包含已退款订单/);
        assert.match(req.prompt, /需要包含，单独加一列状态/);
        yield* reply('已复核，完成');
      }
      return;
    }
    if (req.model === SONNET) {
      workerPhase++;
      if (workerPhase === 1) {
        assert.match(req.prompt, /不要绕道 @ 群主转达/);
        assert.match(req.prompt, /只有涉及范围或方案变更.*才 @ claude-opus-5\.5/);
        yield* reply('@alice 导出是否包含已退款订单？');
      } else {
        assert.match(req.prompt, /需要包含，单独加一列状态/);
        yield* reply('@claude-opus-5.5 已按确认包含已退款订单并实现完成');
      }
      return;
    }
    yield* reply('收到');
  };

  // 1. Alice sends request → owner dispatches sonnet → sonnet asks @alice directly.
  await h.say(g.id, '实现订单导出');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [OPUS, SONNET]);

  // 2. Alice answers WITHOUT @sonnet → routes directly to sonnet (not owner!), then sonnet hands back to owner.
  await h.say(g.id, '需要包含，单独加一列状态');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [OPUS, SONNET, SONNET, OPUS]);

  // 3. Ambiguous case: both sonnet and haiku ask @alice → un-@ reply falls back to owner.
  h.reset();
  h.setScript((req, n) => script(req, n));
  script = async function* (req) {
    if (req.model === SONNET) yield* reply('@alice 问题 1？');
    else if (req.model === 'claude-haiku-5-5') yield* reply('@alice 问题 2？');
    else yield* reply('我来汇总');
  };
  await h.say(g.id, '@claude-sonnet-5.5 @claude-haiku-5.5 各自检查一下');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.map(t => t.model).sort(), ['claude-haiku-5-5', SONNET]);
  const beforeAmbig = h.fake.turns.length;
  await h.say(g.id, '都按默认来');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.slice(beforeAmbig).map(t => t.model), [OPUS], 'ambiguous waiting AIs fall back to owner');

  // 4. Ownerless multi-AI 1-human group: single awaiting AI receives un-@ reply directly.
  const noOwner = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], undefined, { setOwner: false });
  h.reset();
  h.setScript((req, n) => script(req, n));
  let sCount = 0;
  script = async function* (req) {
    if (req.model === SONNET) {
      sCount++;
      yield* reply(sCount === 1 ? '@alice 字段默认值选 0 还是 null？' : '收到，用 0');
      return;
    }
    yield* reply('ok');
  };
  await h.say(noOwner.id, '@claude-sonnet-5.5 改一下订单表');
  await h.idle(noOwner.id);
  await h.say(noOwner.id, '选 0');
  await h.idle(noOwner.id);
  assert.deepEqual(h.fake.turns.map(t => t.model), [SONNET, SONNET], 'ownerless 1-human reply wakes the sole awaiting AI');

  // 5. Multi-human group: un-@ message does NOT bypass listen/triage to auto-wake a waiting AI.
  const multi = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const dave = h.srv.client();
  const daveId = (await dave.req('POST', `/api/invites/${code}/redeem`, { name: 'dave', password: 'password123' })).data.user.id;
  await h.owner.req('POST', `/api/groups/${multi.id}/members`, { userIds: [daveId] });
  await h.owner.req('PATCH', `/api/groups/${multi.id}`, { listen: false });
  h.reset();
  h.setScript((req, n) => script(req, n));
  script = () => reply('@alice 确认下方案？');
  await h.say(multi.id, '@claude-sonnet-5.5 看一下');
  await h.idle(multi.id);
  const beforeMulti = h.fake.turns.length;
  await h.say(multi.id, 'dave 你觉得呢');
  await h.idle(multi.id);
  assert.equal(h.fake.turns.length, beforeMulti, 'multi-human un-@ chat must not auto-wake the waiting AI');

  // 6. Plain completion report @alice from a worker does NOT hijack the next un-@ new requirement from owner.
  h.reset();
  h.setScript((req, n) => script(req, n));
  script = async function* (req) {
    if (req.model === SONNET) yield* reply('@alice 端口已改成 8081 并重启验证通过。');
    else yield* reply('收到新需求，我来统筹');
  };
  await h.say(g.id, '@claude-sonnet-5.5 帮我把端口改成 8081');
  await h.idle(g.id);
  const beforeNewReq = h.fake.turns.length;
  await h.say(g.id, '接下来做一个用户排行榜功能');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.slice(beforeNewReq).map(t => t.model), [OPUS], 'completion report @alice must not hijack new requirement from owner');

  // 7. Out-of-order streaming completion: worker starts streaming before a side human message, finishes after with a question (seq > human.seq).
  h.reset();
  h.setScript((req, n) => script(req, n));
  let releaseSonnet!: () => void;
  const sonnetGate = new Promise<void>(r => { releaseSonnet = r; });
  let sonnetCalls = 0;
  script = async function* (req) {
    if (req.model === SONNET) {
      sonnetCalls++;
      if (sonnetCalls === 1) {
        await sonnetGate;
        yield* reply('@alice 迁移历史数据时需要保留已删除记录吗？');
      } else {
        yield* reply('@claude-opus-5.5 已按确认不保留');
      }
      return;
    }
    yield* reply('收到');
  };
  await h.say(g.id, '@claude-sonnet-5.5 查一下历史数据迁移方案');
  await h.until(async () => h.fake.turns.some(t => t.model === SONNET));
  // Side message from alice to haiku while sonnet is still streaming (gets higher id than sonnet's streaming row).
  await h.say(g.id, '@claude-haiku-5.5 顺手检查下样式');
  await h.until(async () => h.fake.turns.some(t => t.model === 'claude-haiku-5-5') && (await h.group(g.id)).members.find((m: any) => m.name === 'claude-haiku-5.5').state === 'idle');
  // Now sonnet finishes AFTER the side message with a question (higher completion seq).
  releaseSonnet();
  await h.idle(g.id);
  const beforeAnswer = h.fake.turns.length;
  await h.say(g.id, '不需要保留');
  await h.idle(g.id);
  assert.deepEqual(h.fake.turns.slice(beforeAnswer).map(t => t.model), [SONNET, OPUS], 'out-of-order finished AI question still receives un-@ direct reply');
});
