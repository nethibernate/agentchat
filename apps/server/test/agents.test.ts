import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { reply } from '../src/agents/fake.ts';
import type { AgentEvent } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let srv: any, owner: import('./helpers.ts').Client, fake: any;
before(async () => { h = await agentHarness(); ({ srv, owner, fake } = h); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

const newGroup = (agents: string[]) => h.newGroup(agents);
const say = (gid: string, body: string) => h.say(gid, body);
const messages = (gid: string) => h.messages(gid);
const until = <T,>(fn: () => Promise<T | undefined | false>, ms?: number) => h.until(fn, ms);
const idle = (gid: string) => h.idle(gid);
let script: import('../src/agents/fake.ts').Script = () => reply('ok');

test('owner adds an agent; unknown models and bad efforts are rejected', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  const m = g.member('claude-opus-5.5');
  assert.equal(m.kind, 'agent');
  assert.equal(m.model, 'claude-opus-5-5');
  assert.equal(m.effort, 'high');
  assert.equal((await owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'gpt-9' }] })).status, 400);
  assert.equal((await owner.req('PATCH', `/api/groups/${g.id}/members/${m.id}`, { effort: 'ultra' })).status, 400);
  assert.equal((await owner.req('PATCH', `/api/groups/${g.id}/members/${m.id}`, { effort: 'xhigh' })).status, 200);
});

test('an @mentioned agent replies; an unmentioned one stays quiet', async () => {
  const g = await newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = req => reply(`收到：${req.prompt.split('\n').pop()}`);
  await say(g.id, '@claude-opus-5.5 你好');
  await idle(g.id);
  const msgs = await messages(g.id);
  const answer = msgs.find(m => m.senderId === g.member('claude-opus-5.5').id);
  assert.ok(answer, 'opus replied');
  assert.equal(answer.status, 'done');
  assert.match(answer.body, /收到：\[#\d+ alice\]: @claude-opus-5\.5 你好/);
  assert.equal(answer.meta.costUsd, 0.01);
  assert.ok(!msgs.some(m => m.senderId === g.member('claude-sonnet-5.5').id), 'sonnet stayed quiet');
  assert.equal(fake.turns.length, 1);
  // The turn got every workspace dir, the member's model and effort.
  assert.deepEqual(fake.turns[0]!.cwds, [srv.repo, srv.plain]);
  assert.equal(fake.turns[0]!.model, 'claude-opus-5-5');
  assert.equal(fake.turns[0]!.effort, 'high');
});

test('the second turn resumes the session and only sees new messages', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  script = (_req, n) => reply(`第${n}轮`, 'sess-A');
  await say(g.id, '@claude-opus-5.5 第一句');
  await idle(g.id);
  await say(g.id, '@claude-opus-5.5 第二句');
  await idle(g.id);
  const [t1, t2] = fake.turns;
  assert.equal(t1!.resumeId, null);
  assert.equal(t2!.resumeId, 'sess-A');
  assert.match(t1!.prompt, /第一句/);
  assert.match(t2!.prompt, /第二句/);
  assert.doesNotMatch(t2!.prompt, /第一句/, 'old messages are not resent');
  assert.doesNotMatch(t2!.prompt, /第1轮/, 'its own reply is not resent');
});

test('agents hand off by @mention; a worker reply naming nobody goes to the owner', async () => {
  const g = await newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = req => req.model === 'claude-opus-5-5'
    ? (req.prompt.includes('交付后没有指定下一位处理者') ? reply('前后端都好了，收工') : reply('接口写好了 @claude-sonnet-5.5 请写前端'))
    : reply('前端完成');
  await say(g.id, '@claude-opus-5.5 做导出功能');
  await idle(g.id);
  const all = await messages(g.id);
  const texts = all.filter(m => m.kind === 'text').map(m => m.body);
  assert.deepEqual(texts.slice(-4), ['@claude-opus-5.5 做导出功能', '接口写好了 @claude-sonnet-5.5 请写前端', '前端完成', '前后端都好了，收工']);
  assert.ok(all.some(m => m.kind === 'system' && m.body.includes('claude-sonnet-5.5 交付后没有指定下一位处理者')));
  const handoff = all.find(m => m.body.startsWith('接口写好了'));
  assert.deepEqual(handoff.mentions, [g.member('claude-sonnet-5.5').id]);
  assert.equal(fake.turns.length, 3, "the owner's own reply naming nobody ends the chain");
});

test('two agents mentioning each other forever are paused after 20 rounds', async () => {
  const g = await newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = req => req.model === 'claude-opus-5-5' ? reply('@claude-sonnet-5.5 你来') : reply('@claude-opus-5.5 你来');
  await say(g.id, '@claude-opus-5.5 开始');
  await until(async () => (await messages(g.id)).some(m => m.kind === 'system' && m.body.includes('已自动暂停')), 10000);
  await idle(g.id);
  assert.equal(fake.turns.length, 21);
});

test('streaming text reaches the browser before the turn ends', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  script = async function* () {
    yield { type: 'session', id: 's' } as AgentEvent;
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: '正在分析…' } as AgentEvent;
    yield { type: 'tool_call', id: 't1', name: 'Read', input: { file_path: 'D:\\x\\a.ts' } } as AgentEvent;
    await gate;
    yield { type: 'tool_result', id: 't1', ok: true } as AgentEvent;
    yield { type: 'result', text: '分析完成', isError: false, costUsd: 0.02, durationMs: 9 } as AgentEvent;
  };
  const sock = await owner.socket();
  await say(g.id, '@claude-opus-5.5 看看');
  const partial = await sock.waitFor(e => e.type === 'message.updated' && e.message.status === 'streaming' && e.message.body === '正在分析…');
  assert.deepEqual(partial.message.meta.tools.map((t: any) => [t.name, t.summary, t.status]), [['Read', 'D:\\x\\a.ts', 'running']]);
  const g1 = (await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id);
  assert.equal(g1.state, 'running');
  release();
  const final = await sock.waitFor(e => e.type === 'message.updated' && e.message.status === 'done');
  assert.equal(final.message.body, '分析完成');
  assert.equal(final.message.meta.tools[0].status, 'ok');
  sock.ws.close();
});

test('a report written before a later tool call stays in the reply; short narration does not', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  const report = '## 阶段 1 报告\n' + '调研结论。'.repeat(60);
  script = async function* () {
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: '我先读文档。' } as AgentEvent;
    yield { type: 'tool_call', id: 't1', name: 'Read', input: { file_path: 'D:/x/a.md' } } as AgentEvent;
    yield { type: 'tool_result', id: 't1', ok: true } as AgentEvent;
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: report } as AgentEvent;
    yield { type: 'tool_call', id: 't2', name: 'Read', input: { file_path: 'D:/x/b.md' } } as AgentEvent;
    yield { type: 'tool_result', id: 't2', ok: true } as AgentEvent;
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: '任务 #1 已完成。' } as AgentEvent;
    yield { type: 'result', text: '任务 #1 已完成。', isError: false, costUsd: 0, durationMs: 1 } as AgentEvent;
  };
  await say(g.id, '@claude-opus-5.5 调研');
  await idle(g.id);
  const m = (await messages(g.id)).find(x => x.senderId === g.member('claude-opus-5.5').id);
  assert.equal(m.body, `${report.trim()}\n\n任务 #1 已完成。`);
});

test('a dangerous tool waits for the owner; deny is passed back to the agent', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  let decision: boolean | undefined;
  script = async function* (req) {
    yield { type: 'segment' } as AgentEvent;
    decision = (await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal })).allow;
    yield { type: 'result', text: decision ? '已推送' : '没有推送', isError: false, costUsd: 0, durationMs: 1 } as AgentEvent;
  };
  await say(g.id, '@claude-opus-5.5 推送');
  const card = await until(async () => (await h.cards(g.id)).find(m => m.meta?.approval?.state === 'pending'));
  assert.equal(card.meta.approval.tool, 'Bash');
  assert.equal(card.meta.approval.detail, 'git push origin main');
  const grp = (await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id);
  assert.equal(grp.state, 'need-user');
  assert.deepEqual(grp.approvals.map((a: any) => a.id), [card.meta.approval.id], 'pending requests come with the group');
  assert.ok(!(await messages(g.id)).some(m => m.meta?.approval), 'and are not chat messages');

  assert.equal((await owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false })).status, 200);
  await idle(g.id);
  assert.equal(decision, false);
  const after = await messages(g.id);
  const decided = (await h.cards(g.id)).find(m => m.id === card.id);
  assert.equal(decided.meta.approval.state, 'denied');
  assert.equal(decided.meta.approval.decidedBy, 'alice');
  assert.ok(after.some(m => m.body === '没有推送'));
  const preview = (await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id).lastMessage;
  assert.equal(preview.body, '没有推送', 'the preview follows the reply that finished last, not the earlier approval card');
  assert.equal((await owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true })).status, 409, 'cannot decide twice');
});

test('stop aborts a running turn and the message is marked stopped', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  script = async function* (req) {
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: '开始…' } as AgentEvent;
    await new Promise<void>(r => req.signal.addEventListener('abort', () => r()));
    yield { type: 'text_delta', text: '不会出现' } as AgentEvent;
  };
  await say(g.id, '@claude-opus-5.5 长任务');
  const id = g.member('claude-opus-5.5').id;
  await until(async () => srv.runner.isRunning(id));
  assert.deepEqual((await owner.req('POST', `/api/groups/${g.id}/members/${id}/stop`)).data, { stopped: true });
  await idle(g.id);
  const m = (await messages(g.id)).find(x => x.senderId === id);
  assert.equal(m.status, 'error');
  assert.equal(m.meta.error, '已被停止');
  assert.equal(m.body, '开始…');
});

test('a message that arrives while the agent is busy is handled in the next turn', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  let release!: () => void;
  const gate = new Promise<void>(r => (release = r));
  script = async function* (req, n) {
    if (n === 1) await gate;
    yield* reply(`回合${n}`);
    void req;
  };
  await say(g.id, '@claude-opus-5.5 第一件事');
  await until(async () => fake.turns.length === 1);
  await say(g.id, '@claude-opus-5.5 第二件事');
  release();
  await until(async () => fake.turns.length === 2);
  await idle(g.id);
  assert.match(fake.turns[1]!.prompt, /第二件事/);
  assert.doesNotMatch(fake.turns[1]!.prompt, /第一件事/);
});

test('a failed resume clears the stored session; the automatic retry starts fresh', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  script = (_req, n) => n === 1 ? reply('一', 'sess-old') : n === 2
    ? [{ type: 'error', message: 'No conversation found with session ID sess-old', resumeFailed: true }]
    : reply('三', 'sess-new');
  await say(g.id, '@claude-opus-5.5 a'); await idle(g.id);
  await say(g.id, '@claude-opus-5.5 b'); await idle(g.id);
  assert.equal(fake.turns.length, 3, 'turn 2 failed and was retried once');
  assert.equal(fake.turns[1]!.resumeId, 'sess-old');
  assert.equal(fake.turns[2]!.resumeId, null);
  assert.match(fake.turns[2]!.prompt, /刚加入/, 'a fresh session gets the recent history again');
  assert.match(fake.turns[2]!.prompt, /\[#\d+ alice\]: @claude-opus-5\.5 b/, 'the retry still sees the request');
  assert.ok((await messages(g.id)).some(m => m.kind === 'system' && m.body.includes('自动重试一次')));
});

test('each step keeps its timing and the start of its result; failures keep more', async () => {
  const g = await newGroup(['claude-opus-5.5']);
  const long = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n');
  script = async function* () {
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'tool_call', id: 't1', name: 'Read', input: { file_path: 'D:/x/a.ts' } } as AgentEvent;
    yield { type: 'tool_result', id: 't1', ok: true, text: long } as AgentEvent;
    yield { type: 'tool_call', id: 't2', name: 'Bash', input: { command: 'npm test' } } as AgentEvent;
    yield { type: 'tool_result', id: 't2', ok: false, text: '退出码 1\n' + long } as AgentEvent;
    yield { type: 'tool_call', id: 't3', name: 'Bash', input: { command: 'node -e "console.log(2)"' } } as AgentEvent;
    yield { type: 'tool_result', id: 't3', ok: true, text: '\u001b[33m2\u001b[39m\n' } as AgentEvent;
    yield* reply('完成');
  };
  await say(g.id, '@claude-opus-5.5 干活');
  await idle(g.id);
  const msg = (await messages(g.id)).find(m => m.body === '完成');
  const [read, bash, colored] = msg.meta.tools;
  assert.equal(colored.result, '2', 'terminal colours are stripped');
  assert.equal(read.status, 'ok');
  assert.ok(read.startedAt <= read.endedAt);
  assert.equal(read.result, Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join('\n') + '\n…');
  assert.equal(bash.status, 'error');
  assert.equal(bash.result.split('\n').length, 21, 'a failure keeps 20 lines (+ …)');
  assert.ok(bash.result.startsWith('退出码 1\nline 1'));
});

test('concurrent replies finishing out of order: the faster agent still sees the slower agent handoff', async () => {
  const g = await newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  let releaseOpus!: () => void;
  const opusWait = new Promise<void>(r => { releaseOpus = r; });
  let sonnetTurns = 0;
  let sonnetSecondPrompt = '';
  script = async function* (req) {
    if (req.model === 'claude-opus-5-5') {
      await opusWait;
      yield* reply('方案写好了，@claude-sonnet-5.5 请评审');
    } else {
      sonnetTurns++;
      if (sonnetTurns === 1) {
        // Finishes first while opus is still streaming an earlier message ID!
        yield* reply('先收到 @alice');
        setTimeout(() => releaseOpus(), 30);
      } else {
        sonnetSecondPrompt = req.prompt;
        yield* reply('评审完成 @alice');
      }
    }
  };
  await say(g.id, '@claude-opus-5.5 @claude-sonnet-5.5 各自准备');
  await idle(g.id);
  assert.equal(sonnetTurns, 2, 'sonnet was woken by opus handoff');
  assert.match(sonnetSecondPrompt, /方案写好了/, 'sonnet did not skip opus reply with an earlier message id');
});

test('a long-running streaming peer does not stall other agents cursors or replay old messages', async () => {
  const g = await newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  let releaseOpus!: () => void;
  const opusWait = new Promise<void>(r => { releaseOpus = r; });
  const sonnetPrompts: string[] = [];
  script = async function* (req) {
    if (req.model === 'claude-opus-5-5') {
      await opusWait;
      yield* reply('长任务结束 @claude-sonnet-5.5 请收尾');
    } else {
      sonnetPrompts.push(req.prompt);
      yield* reply(`收到第 ${sonnetPrompts.length} 轮 @alice`, 'sess-sonnet');
    }
  };
  // Opus starts a long-running streaming turn first.
  await say(g.id, '@claude-opus-5.5 跑一个很慢的任务');
  await until(async () => fake.turns.some((t: any) => t.model === 'claude-opus-5-5'));

  // While opus is still streaming, alice and sonnet exchange two full turns.
  await say(g.id, '@claude-sonnet-5.5 第一条独立消息');
  await until(async () => sonnetPrompts.length === 1);
  await until(async () => (await h.group(g.id)).members.find((m: any) => m.name === 'claude-sonnet-5.5').state === 'idle');

  await say(g.id, '@claude-sonnet-5.5 第二条独立消息');
  await until(async () => sonnetPrompts.length === 2);
  await until(async () => (await h.group(g.id)).members.find((m: any) => m.name === 'claude-sonnet-5.5').state === 'idle');

  assert.match(sonnetPrompts[1]!, /第二条独立消息/);
  assert.doesNotMatch(sonnetPrompts[1]!, /第一条独立消息/, 'cursor advanced cleanly despite opus still streaming');

  // Now opus finally finishes and hands off to sonnet: sonnet still receives it!
  releaseOpus();
  await idle(g.id);
  assert.equal(sonnetPrompts.length, 3);
  assert.match(sonnetPrompts[2]!, /长任务结束/);
  assert.doesNotMatch(sonnetPrompts[2]!, /第二条独立消息/);
});
