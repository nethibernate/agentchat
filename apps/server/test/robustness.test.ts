import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import type { Member, Message } from '@agentchat/shared';
import { callTool, FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { LIMITS } from '../src/agents/runner.ts';
import { agentEnv, registerSecret } from '../src/agents/env.ts';
import { isUsageLimit, translate } from '../src/agents/claude-code.ts';
import { groupTools, normalizeGroupToolInput, parseTextTools, runTextCall, textToolGuide } from '../src/agents/group-tools.ts';
import { HISTORY, renderPrompt, type PromptContext } from '../src/agents/prompt.ts';
import { agentHarness } from './harness.ts';
import { startServer } from './helpers.ts';

// Keys kept from what AIs run, runtimes that stall or run out of usage,
// compaction next to a turn, how much history a turn carries.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
// The member a fake turn runs as (systemAppend opens with its name).
const who = (req: TurnRequest) => /AI 成员 (\S+)。/.exec(req.systemAppend)?.[1] ?? '?';
const notices = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

// ---- environment ----

test("agentEnv: AgentChat's keys stay out of what AIs run; each runtime keeps only its own login", () => {
  registerSecret('TEST_SECRET_KEY');
  const base = {
    TEST_SECRET_KEY: 's', ANTHROPIC_API_KEY: 'a', CLAUDE_CODE_OAUTH_TOKEN: 'o', OPENAI_API_KEY: 'k', AGENTCHAT_DB: 'db', HOME: '/home/x',
    PATH: ['C:\\tools', 'C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps', 'C:\\bin'].join(';'),
  };
  const cc = agentEnv('claude-code', base);
  assert.deepEqual([cc.TEST_SECRET_KEY, cc.OPENAI_API_KEY, cc.AGENTCHAT_DB], [undefined, undefined, undefined]);
  assert.deepEqual([cc.ANTHROPIC_API_KEY, cc.CLAUDE_CODE_OAUTH_TOKEN, cc.HOME], ['a', 'o', '/home/x'], 'its own login stays');
  assert.equal(cc.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, '1', 'and Claude Code keeps it out of its Bash');
  assert.equal(cc.PYTHONUTF8, '1');

  // Codex keeps the keys (a custom provider may read one); its commands get them removed.
  const cx = agentEnv('codex', base);
  assert.deepEqual([cx.TEST_SECRET_KEY, cx.OPENAI_API_KEY, cx.AGENTCHAT_DB], ['s', 'k', undefined]);
  if (process.platform === 'win32') assert.equal(cx.PATH, 'C:\\tools;C:\\bin', 'WindowsApps aliases are left out');

  for (const kind of ['acp', 'command', 'git'] as const) {
    const e = agentEnv(kind, base);
    assert.deepEqual([e.TEST_SECRET_KEY, e.ANTHROPIC_API_KEY, e.CLAUDE_CODE_OAUTH_TOKEN, e.OPENAI_API_KEY, e.AGENTCHAT_DB], [undefined, undefined, undefined, undefined, undefined], kind);
    assert.equal(e.HOME, '/home/x', kind);
  }

  // Started from inside a Claude Code session: that session's variables are dropped.
  const nested = agentEnv('claude-code', { ...base, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' });
  assert.deepEqual([nested.CLAUDECODE, nested.CLAUDE_CODE_ENTRYPOINT, nested.ANTHROPIC_API_KEY], [undefined, undefined, undefined]);
});

test("file tools cannot read or write AgentChat's own data, whatever the tier", async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'bypass' });
  const db = join(h.srv.dir, 'test.db');
  const got: { allow: boolean; message?: string }[] = [];
  script = async function* (req) {
    for (const [tool, file] of [['Read', db], ['Write', db + '-wal'], ['Read', join(h.srv.dir, 'api-sessions', 'x.json')]] as const) {
      got.push(await req.approve({ tool, input: { file_path: file }, signal: req.signal }));
    }
    got.push(await req.approve({ tool: 'Read', input: { file_path: join(h.srv.repo, 'README.md') }, signal: req.signal }));
    yield* reply('ok');
  };
  await h.say(g.id, '看看数据库');
  await h.idle(g.id);
  assert.deepEqual(got.map(r => r.allow), [false, false, false, true]);
  assert.match(got[0]!.message!, /AgentChat 自己的数据/);
});

// ---- runtimes that stall or stop ----

test('a subagent, tool progress or thinking counts as activity; usage-limit wording is recognised', () => {
  const sub = translate({ type: 'assistant', parent_tool_use_id: 'toolu_1', message: { content: [{ type: 'tool_use', id: 'x', name: 'Read', input: {} }] } } as any);
  assert.deepEqual(sub, [{ type: 'activity' }]);
  assert.deepEqual(translate({ type: 'tool_progress' } as any), [{ type: 'activity' }]);
  assert.deepEqual(translate({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '…' } } } as any), [{ type: 'activity' }]);
  assert.deepEqual(translate({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } } } as any), [{ type: 'text_delta', text: 'hi' }]);
  assert.equal(isUsageLimit("You've hit your limit · resets 3pm (Asia/Shanghai)"), true);
  assert.equal(isUsageLimit('API Error: 529 overloaded'), false);
});

test('activity keeps a long turn from being reported as silent', async () => {
  Object.assign(LIMITS, { silentMs: 150 });
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = async function* (req) {
    if (who(req) === 'claude-sonnet-5.5') {
      for (let i = 0; i < 6; i++) { await sleep(60); yield { type: 'activity' }; }
    }
    yield* reply('好');
  };
  await h.say(g.id, '@claude-sonnet-5.5 跑很久的子任务');
  await h.idle(g.id);
  assert.ok(!(await notices(g.id)).some(b => b.startsWith('⏳')), 'no "no output" notice');
});

test('out of usage: no retry, members on that account wait, one notice; a person asking or the reset time resumes', async () => {
  Object.assign(LIMITS, { usageLimitMarginMs: 0 });
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5', 'codex-test']);
  let limited = true;
  let resetsAt = Date.now() + 60_000;
  const ran: string[] = [];
  script = async function* (req) {
    const name = who(req);
    ran.push(name);
    if (name === 'claude-sonnet-5.5' && limited) {
      yield { type: 'result', text: "You've hit your limit · resets 3pm", isError: true, costUsd: 0, durationMs: 1, usageLimit: { resetsAt } };
      return;
    }
    if (name === 'codex-test') { yield* reply('@claude-haiku-5.5 请接着做'); return; }
    yield* reply('好');
  };
  await h.say(g.id, '@claude-sonnet-5.5 做');
  await h.idle(g.id);
  assert.deepEqual(ran, ['claude-sonnet-5.5'], 'not retried; the owner on the same account is not woken either');
  const limitNotes = (await notices(g.id)).filter(b => b.startsWith('⏸'));
  assert.equal(limitNotes.length, 1);
  assert.match(limitNotes[0]!, /claude-sonnet-5\.5 的账号额度用完了.*预计 .*\d\d:\d\d 恢复，到时自动继续.*@alice/);
  assert.ok(!(await notices(g.id)).some(b => b.includes('自动重试')));

  // Another AI hands work to a member on the same account: it waits.
  await h.say(g.id, '@codex-test 请交给 haiku');
  await h.idle(g.id);
  assert.deepEqual(ran, ['claude-sonnet-5.5', 'codex-test']);

  // A person asks again: the account is tried at once, and whoever waited runs too.
  limited = false;
  await h.say(g.id, '@claude-sonnet-5.5 再试');
  await h.idle(g.id);
  assert.equal(ran.filter(n => n === 'claude-sonnet-5.5').length, 2);
  assert.ok(ran.includes('claude-haiku-5.5'));

  // With a reset time, it comes back by itself.
  limited = true;
  resetsAt = Date.now() + 300;
  await h.say(g.id, '@claude-sonnet-5.5 第三次');
  await h.until(async () => ran.filter(n => n === 'claude-sonnet-5.5').length === 3);
  limited = false;
  await h.until(async () => ran.filter(n => n === 'claude-sonnet-5.5').length === 4, 3000);
  await h.idle(g.id);
});

// ---- compaction ----

test('compacting holds the member: a message meanwhile waits, then runs; stop ends the compaction', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = () => reply('好', 'sess-1');
  await h.say(g.id, '开始');
  await h.idle(g.id);
  const owner = g.member('claude-opus-5.5');
  const compactUrl = `/api/groups/${g.id}/members/${owner.id}/compact`;

  let open!: () => void;
  h.fake.compactWait = new Promise<void>(r => (open = r));
  const compacting = h.owner.req('POST', compactUrl);
  await h.until(async () => h.fake.compacted.length === 1);
  await h.say(g.id, '@claude-opus-5.5 继续');
  await sleep(150);
  assert.equal(h.fake.turns.length, 1, 'no turn next to the compaction');
  open();
  assert.equal((await compacting).status, 200);
  await h.until(async () => h.fake.turns.length === 2);
  await h.idle(g.id);

  h.fake.compactWait = new Promise<void>(() => {});
  const second = h.owner.req('POST', compactUrl);
  await h.until(async () => h.fake.compacted.length === 2);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members/${owner.id}/stop`)).data.stopped, true);
  assert.equal((await second).status, 200);
  assert.ok((await notices(g.id)).includes('⏹ 已停止压缩 claude-opus-5.5 的上下文'));
  h.fake.compactWait = null;
});

// ---- approvals ----

test('a tier change leaves cards about members alone', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  let asked = '';
  script = async function* (req) {
    if (req.prompt.includes('你的角色：群主') && !asked) {
      asked = (await callTool(req, 'create_member', { name: '文档', description: '写文档', instructions: '写文档。', model: 'claude-haiku-5.5', reason: '缺文档' })).text;
    }
    yield* reply('等批准');
  };
  await h.say(g.id, '需要有人写文档');
  await h.idle(g.id);
  assert.match(asked, /已请创建者批准/);
  for (const permission of ['full', 'bypass', 'readonly']) {
    await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission });
    const card = (await h.cards(g.id)).find(c => c.meta.approval.kind === 'member');
    assert.equal(card.meta.approval.state, 'pending', permission);
  }
  // Settle it (its 30-minute expiry timer would keep the test process alive).
  const card = (await h.cards(g.id)).find(c => c.meta.approval.kind === 'member');
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
});

// ---- history ----

const person = (id: string, name: string, kind: Member['kind']) =>
  ({ id, kind, userId: null, name, model: null, runtime: null, effort: null, state: 'idle', def: null, context: null }) as Member;
const alice = person('h1', 'alice', 'human'), me = person('a1', 'opus', 'agent'), other = person('a2', 'sonnet', 'agent');
const msg = (id: number, sender: Member | null, body: string, mentions: string[] = []) =>
  ({ id, groupId: 'g', senderId: sender?.id ?? null, kind: sender ? 'text' : 'system', body, mentions, status: 'done', meta: {}, createdAt: 0 }) as Message;
const ctx = (history: Message[], extra: Partial<PromptContext> = {}): PromptContext => ({
  me, groupName: 'g', members: [alice, me, other], ownerId: me.id, creators: [alice], dirLines: [], conflicts: [], usesWorktrees: false,
  permission: 'default', tasks: [], history, fresh: false, canReadFull: true, ...extra,
});
const historyOf = (prompt: string) => prompt.split('\n').filter(l => /^\[#\d+ /.test(l));

test('history: people and @me in full, other AIs shortened, the oldest folded into one line past the budget', () => {
  const p = renderPrompt(ctx([
    msg(1, alice, '人'.repeat(5000)),
    msg(2, other, 'A'.repeat(2000)),
    msg(3, other, '@opus ' + 'B'.repeat(2000), [me.id]),
    msg(4, null, '系统提示'),
  ], { omitted: 7 }));
  const [l1, l2, l3, l4] = historyOf(p);
  assert.equal(l1, `[#1 alice]: ${'人'.repeat(HISTORY.full)}…（共 5000 字，全文用 【群工具 read_message】 #1）`);
  assert.equal(l2, `[#2 sonnet]: ${'A'.repeat(HISTORY.short)}…（共 2000 字，全文用 【群工具 read_message】 #2）`);
  assert.equal(l3, `[#3 sonnet]: @opus ${'B'.repeat(2000)}`);
  assert.equal(l4, '[#4 系统]: 系统提示');
  assert.match(p, /消息格式为「\[#编号 发送者\]: 内容」。.*read_message/);
  assert.match(p, /（更早还有 7 条消息没有列出）/);

  // Without read_message the hint says so.
  const noTool = renderPrompt(ctx([msg(1, other, 'A'.repeat(2000))], { canReadFull: false }));
  assert.match(historyOf(noTool)[0]!, /…（共 2000 字，后面省略）$/);
  assert.doesNotMatch(noTool, /read_message/);

  // Past the budget: the oldest AI messages become one line; the last few stay.
  const many = Array.from({ length: 60 }, (_, i) => msg(i + 1, other, `${i}:` + 'x'.repeat(700)));
  const lines = historyOf(renderPrompt(ctx(many)));
  assert.equal(lines.length, 60);
  assert.ok(lines[0]!.length < 120, lines[0]);
  assert.ok(lines.at(-1)!.includes('x'.repeat(HISTORY.short - 4)));
  assert.ok(lines.reduce((n, l) => n + l.length, 0) <= HISTORY.budget + HISTORY.keepRecent * 700);
});

test('read_message reads a message of this group in full, not one of another group; a pass after reading still passes', async () => {
  const a = await h.newGroup(['claude-opus-5.5']);
  const b = await h.newGroup(['claude-sonnet-5.5']);
  const long = '长'.repeat(5000);
  await h.say(b.id, '另一个群：' + long);
  await h.idle(b.id);
  const bMsg = (await h.messages(b.id)).find(m => m.body.startsWith('另一个群'));
  let firstPrompt = '';
  script = async function* (req) { firstPrompt ||= req.prompt; yield* reply('记下了'); };
  await h.say(a.id, '先记下：' + long);
  await h.idle(a.id);
  const aMsg = (await h.messages(a.id)).find(m => m.body.startsWith('先记下'));
  assert.match(firstPrompt, new RegExp(`…（共 5004 字，全文用 【群工具 read_message】 #${aMsg.id}）`));

  const results: { ok: boolean; text: string }[] = [];
  script = async function* (req) {
    results.push(await callTool(req, 'read_message', { id: aMsg.id }));
    results.push(await callTool(req, 'read_message', { id: bMsg.id }));
    yield* reply('[[PASS]]');
  };
  const before = (await h.messages(a.id)).length;
  await h.say(a.id, '@claude-opus-5.5 回头看看那条');
  await h.idle(a.id);
  assert.equal(results[0]!.ok, true);
  assert.equal(results[0]!.text, `[#${aMsg.id} alice]: 先记下：${long}`);
  assert.equal(results[1]!.ok, false);
  assert.match(results[1]!.text, /本群没有编号为/);
  const after = await h.messages(a.id);
  assert.equal(after.length, before + 1, 'only the person\'s message: the pass left no reply');
  assert.ok(!after.some(m => m.body.includes('[[PASS]]')));
});

// ---- restarts ----

test('a streaming reply is saved as it goes; after a restart it keeps what it had, unfinished steps marked failed', async () => {
  const save = LIMITS.streamSaveMs;
  Object.assign(LIMITS, { streamSaveMs: 0 });
  let release!: () => void;
  const hold = new Promise<void>(r => (release = r));
  const fake = new FakeAdapter(async function* (req) {
    yield { type: 'session', id: 's' };
    yield { type: 'segment' };
    yield { type: 'text_delta', text: '做到一半' };
    yield { type: 'tool_call', id: 't1', name: 'Bash', input: { command: 'npm test' } };
    await Promise.race([hold, new Promise(r => req.signal.addEventListener('abort', r))]);
    yield* reply('完成');
  });
  const a = await startServer({ adapters: { 'claude-code': fake } });
  try {
    const c = a.client();
    await c.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
    const g = (await c.req('POST', '/api/groups', { name: 'g' })).data.group;
    await c.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5', dirs: [a.plain] }] });
    await c.req('POST', `/api/groups/${g.id}/messages`, { body: '开始' });
    await h.until(async () => fake.turns.length === 1);
    await sleep(200); // a few flushes

    // A second server on the same data, as after a restart.
    const b = await startServer({ dir: a.dir, adapters: { 'claude-code': new FakeAdapter(() => reply('x')) } });
    try {
      const c2 = b.client();
      await c2.req('POST', '/api/login', { name: 'alice', password: 'password123' });
      const msgs = (await c2.req('GET', `/api/groups/${g.id}/messages?limit=50`)).data.messages as Message[];
      const r = msgs.find(m => m.senderId && m.status === 'error')!;
      assert.equal(r.body, '做到一半');
      assert.equal(r.meta.error, '服务重启，这一轮已中断');
      assert.deepEqual(r.meta.tools!.map(t => [t.name, t.status]), [['Bash', 'error']]);
    } finally {
      await b.app.close();
    }
  } finally {
    release();
    await a.app.close();
    Object.assign(LIMITS, { streamSaveMs: save });
  }
});

// ---- ask_human schema & string-option tolerance ----

test('textToolGuide exposes nested schemas and ask_human accepts string[] options without failing', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const ownerAgent = g.member('claude-opus-5.5');
  const aliceMember = (await h.group(g.id)).members.find((m: Member) => m.kind === 'human')!;

  // 1) textToolGuide renders full nested shapes for ask_human, create_tasks, and update_task.
  const asked: any[] = [];
  const fakeStore = {
    members: () => [aliceMember, ownerAgent],
    creatorMembers: () => [aliceMember],
  } as any;
  const tools = groupTools({
    store: fakeStore,
    hub: { groupChanged() {} } as any,
    groupId: g.id,
    me: ownerAgent,
    isOwner: true,
    stopMember: () => false,
    onMarkedDone: () => {},
    ask: q => { asked.push(q); return '已附问题'; },
  });
  const guide = textToolGuide(tools);
  assert.match(guide, /ask_human \{question: string, options\?: \[\{label: string, description\?: string\}\], multi\?: boolean, to\?: string\}/);
  assert.match(guide, /create_tasks \{tasks: \[\{title: string, assignee: string, mode\?: "read"\|"write", detail\?: string, files\?: \[string\], phase\?: integer\}\]\}/);
  assert.match(guide, /update_task \{id: integer, status\?: "todo"\|"doing"\|"blocked"\|"done"/);

  // 2) Text-mode ACP reply with string[] options succeeds (both normal and >80-char strings).
  const longOpt = '方案四：' + '详细说明'.repeat(25);
  const { rest, calls } = parseTextTools([
    '请确认具体实现方式。',
    '```agentchat',
    JSON.stringify({ question: '请选择实现方式？', options: ['方案A', '方案B', { label: ' 方案C ', description: '  说明C  ' }, longOpt] }).replace(/^/, 'ask_human '),
    '```',
  ].join('\n'));
  assert.equal(rest, '请确认具体实现方式。');
  assert.equal(calls.length, 1);
  const okRes = await runTextCall(tools, calls[0]!);
  assert.equal(okRes.ok, true, okRes.text);
  assert.equal(asked.length, 1);
  assert.deepEqual(asked[0].options.slice(0, 3), [
    { label: '方案A' },
    { label: '方案B' },
    { label: '方案C', description: '说明C' },
  ]);
  assert.ok(asked[0].options[3].label.length <= 80 && asked[0].options[3].label.endsWith('…'));
  assert.equal(asked[0].options[3].description, longOpt.slice(0, 200));

  // 3) Truly invalid inputs (empty string option, non-string/object, >6 items) are still rejected.
  assert.equal((await runTextCall(tools, { name: 'ask_human', input: { question: 'q', options: ['   '] } })).ok, false);
  assert.equal((await runTextCall(tools, { name: 'ask_human', input: { question: 'q', options: [123] } })).ok, false);
  assert.equal((await runTextCall(tools, { name: 'ask_human', input: { question: 'q', options: ['1', '2', '3', '4', '5', '6', '7'] } })).ok, false);

  // 4) Direct tool.run() (used by Codex / API adapters) also normalizes string[] options cleanly,
  //    and non-object top-level input returns a readable validation error instead of throwing TypeError.
  const askTool = tools.find(t => t.name === 'ask_human')!;
  const directOut = await askTool.run({ question: '直接调用？', options: ['同意', '再讨论'] });
  assert.equal(directOut, '已附问题');
  assert.deepEqual(asked[1].options, [{ label: '同意' }, { label: '再讨论' }]);
  assert.deepEqual(normalizeGroupToolInput('update_task', { id: 1 }), { id: 1 });
  assert.equal(normalizeGroupToolInput('ask_human', null), null);
  assert.deepEqual(normalizeGroupToolInput('ask_human', ['bad']), ['bad']);
  await assert.rejects(() => askTool.run(null as any), /参数不对/);

  // 5) End-to-end turn: ACP text block `ask_human` with string[] options attaches QuestionCard cleanly with zero error notice.
  script = () => reply('请看下面选项：\n```agentchat\nask_human {"question": "采用哪种方案？", "options": ["A", "B", "C", "D"]}\n```');
  await h.say(g.id, '@claude-opus-5.5 帮我评估一下');
  await h.idle(g.id);
  const msgs = await h.messages(g.id);
  assert.ok(!msgs.some((m: any) => m.kind === 'system' && m.body.includes('群工具调用没有成功')), 'no tool failure notice');
  const qMsg = msgs.find((m: any) => m.meta?.question?.question === '采用哪种方案？');
  assert.ok(qMsg, 'question card attached to reply');
  assert.deepEqual(qMsg.meta.question.options, [{ label: 'A' }, { label: 'B' }, { label: 'C' }, { label: 'D' }]);
});
