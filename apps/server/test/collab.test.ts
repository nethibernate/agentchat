import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { callTool, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

// People and AIs working together: questions to people, the group's goal and
// decisions, task detail, changing a new member before approving, the queue.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

const who = (req: TurnRequest) => /AI 成员 (\S+)。/.exec(req.systemAppend)?.[1] ?? '?';
const isOwnerTurn = (req: TurnRequest) => req.prompt.includes('你的角色：群主');
const notices = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

// ---- ask_human ----

test('ask_human: the question hangs on the reply, which @s the person; one answer wins and wakes the asker', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  const results: { ok: boolean; text: string }[] = [];
  script = async function* (req) {
    if (req.prompt.includes('要不要加缓存')) {
      results.push(await callTool(req, 'ask_human', { question: '缓存用哪种？', options: [{ label: '内存', description: '重启就没了' }, { label: 'Redis' }] }));
      results.push(await callTool(req, 'ask_human', { question: '第二个问题' }));
      yield* reply('有两种做法，等你选。');
      return;
    }
    yield* reply('收到，按你选的做。');
  };
  await h.say(g.id, '要不要加缓存');
  await h.idle(g.id);
  assert.equal(results[0]!.ok, true);
  assert.match(results[0]!.text, /问题会附在你这条回复下面/);
  assert.equal(results[1]!.ok, false, 'one question per turn');
  assert.match(results[1]!.text, /本轮已经问过一个问题/);

  const askMsg = (await h.messages(g.id)).find(m => m.meta.question)!;
  const q = askMsg.meta.question;
  assert.equal(askMsg.body, '有两种做法，等你选。\n\n@alice', 'the person asked is @-mentioned');
  assert.deepEqual([q.question, q.options.map((o: any) => o.label), q.multi, q.state], ['缓存用哪种？', ['内存', 'Redis'], false, 'pending']);
  let grp = await h.group(g.id);
  assert.equal(grp.state, 'need-user');
  assert.deepEqual(grp.questions.map((x: any) => [x.messageId, x.question]), [[askMsg.id, '缓存用哪种？']]);
  const notes = (await h.owner.req('GET', '/api/notifications')).data.notifications;
  assert.ok(notes.some((n: any) => n.messageId === askMsg.id), 'alice is notified');

  const answer = (body: unknown) => h.owner.req('POST', `/api/messages/${askMsg.id}/answer`, body);
  assert.equal((await answer({ choices: [5] })).status, 400);
  assert.equal((await answer({ choices: [0, 1] })).status, 400, 'only one may be picked');
  assert.equal((await answer({})).status, 400, 'nothing picked, nothing written');
  const turns = h.fake.turns.length;
  const ok = await answer({ choices: [1], text: '用现成的那台' });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.answer.body, '@claude-opus-5.5 回答「缓存用哪种？」：Redis。补充：用现成的那台');
  assert.equal((await answer({ choices: [0] })).status, 409, 'answered already');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, turns + 1, 'the asker is woken by the answer');
  const next = h.fake.turns.at(-1)!.prompt;
  assert.match(next, /\[#\d+ alice\]: @claude-opus-5\.5 回答「缓存用哪种？」：Redis/);
  grp = await h.group(g.id);
  assert.deepEqual(grp.questions, []);
  assert.notEqual(grp.state, 'need-user');
  const settled = (await h.messages(g.id)).find(m => m.id === askMsg.id)!.meta.question;
  assert.deepEqual([settled.state, settled.answer.choices, settled.answer.by], ['answered', [1], 'alice']);

  // Later prompts show how it was answered.
  await h.owner.req('POST', `/api/groups/${g.id}/members/${g.member('claude-opus-5.5').id}/reset`);
  await h.say(g.id, '继续');
  await h.idle(g.id);
  assert.match(h.fake.turns.at(-1)!.prompt, /（提问 alice：缓存用哪种？；选项：1\. 内存 \/ 2\. Redis。alice 已回答：Redis；用现成的那台）/);
});

test('ask_human: only people can be asked; a declined question leaves the tray without waking anyone', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  const results: { ok: boolean; text: string }[] = [];
  script = async function* (req) {
    if (req.prompt.includes('问一下')) {
      results.push(await callTool(req, 'ask_human', { question: 'x', to: 'claude-sonnet-5.5' }));
      results.push(await callTool(req, 'ask_human', { question: '可以上线吗？', to: 'alice', options: [{ label: '可以' }, { label: '再等等' }, { label: '先灰度' }], multi: true }));
    }
    yield* reply('问了');
  };
  await h.say(g.id, '问一下');
  await h.idle(g.id);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.text, /只能问人类/);
  const askMsg = (await h.messages(g.id)).find(m => m.meta.question)!;
  assert.equal(askMsg.meta.question.multi, true);
  const turns = h.fake.turns.length;
  assert.equal((await h.owner.req('POST', `/api/messages/${askMsg.id}/answer`, { skip: true })).status, 200);
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, turns);
  assert.deepEqual((await h.group(g.id)).questions, []);
  assert.equal((await h.messages(g.id)).find(m => m.id === askMsg.id)!.meta.question.state, 'skipped');
});

test('ask_human: only targeted human(s) may answer or skip, unless all targets have left the group', async () => {
  // Invite a second human user "bob" and add them to the group.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const reg = await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' });
  assert.equal(reg.status, 200, JSON.stringify(reg.data));
  const bobUser = reg.data.user;

  const g = await h.newGroup(['claude-opus-5.5']);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobUser.id] })).status, 200);

  script = async function* (req) {
    if (req.prompt.includes('问alice')) {
      await callTool(req, 'ask_human', { question: '方案选哪一个？', to: 'alice', options: [{ label: 'A' }, { label: 'B' }] });
      yield* reply('等 alice 确认。');
      return;
    }
    if (req.prompt.includes('问bob')) {
      await callTool(req, 'ask_human', { question: '客户端分支是哪个？', to: 'bob', options: [{ label: 'main' }, { label: 'dev' }] });
      yield* reply('等 bob 确认。');
      return;
    }
    yield* reply('收到。');
  };

  // Question addressed to alice: bob cannot answer or skip; alice can.
  await h.say(g.id, '问alice');
  await h.idle(g.id);
  const qAlice = (await h.messages(g.id)).find(m => m.meta.question?.question === '方案选哪一个？')!;
  const bobAns = await bob.req('POST', `/api/messages/${qAlice.id}/answer`, { choices: [0] });
  assert.equal(bobAns.status, 403);
  assert.match(bobAns.data.error, /alice/);
  assert.equal((await bob.req('POST', `/api/messages/${qAlice.id}/answer`, { skip: true })).status, 403);
  assert.equal((await h.owner.req('POST', `/api/messages/${qAlice.id}/answer`, { choices: [0] })).status, 200);
  await h.idle(g.id);

  // Question addressed to bob: alice is blocked while bob is active,
  // but can answer as fallback after bob's account is disabled.
  await h.say(g.id, '问bob');
  await h.idle(g.id);
  const qBob = (await h.messages(g.id)).find(m => m.meta.question?.question === '客户端分支是哪个？')!;
  assert.equal((await h.owner.req('POST', `/api/messages/${qBob.id}/answer`, { choices: [1] })).status, 403);
  assert.equal((await h.owner.req('PATCH', `/api/users/${bobUser.id}`, { disabled: true })).status, 200);
  assert.equal((await h.owner.req('POST', `/api/messages/${qBob.id}/answer`, { choices: [1] })).status, 200);
  await h.idle(g.id);
});

test('non-owner AI members also see every AI member bound directories in the prompt roster', async () => {
  const g = await h.newGroup(['claude-opus-5.5'], [{ path: h.srv.repo, mode: 'direct' }]);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    agents: [{ id: 'claude-sonnet-5.5', dirs: [{ path: h.srv.plain, mode: 'direct', access: 'read' }] }],
  })).status, 200);
  await h.say(g.id, '@claude-sonnet-5.5 看一下成员目录');
  await h.idle(g.id);
  const sonnetTurn = h.fake.turns.filter(t => who(t) === 'claude-sonnet-5.5').at(-1)!;
  assert.ok(!isOwnerTurn(sonnetTurn));
  assert.ok(sonnetTurn.prompt.includes(h.srv.repo), 'non-owner AI sees peer AI bound directory');
  assert.ok(sonnetTurn.prompt.includes(`${h.srv.plain}（只读参考）`), 'non-owner AI sees read-only access label');
});

// ---- goal and decisions ----

test('the goal is in every prompt; decisions are recorded and shown to a member starting over', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  script = async function* (req) {
    if (isOwnerTurn(req) && req.prompt.includes('定一下')) {
      await callTool(req, 'set_goal', { goal: '一周内上线登录页' });
      await callTool(req, 'record_decision', { text: '登录用邮箱，不用手机号' });
    }
    yield* reply('好');
  };
  await h.say(g.id, '定一下');
  await h.idle(g.id);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/decisions`, { text: '密码至少 8 位' })).status, 200);
  let grp = await h.group(g.id);
  assert.equal(grp.goal, '一周内上线登录页');
  assert.deepEqual(grp.decisions.map((d: any) => [d.text, d.by]), [['登录用邮箱，不用手机号', 'claude-opus-5.5'], ['密码至少 8 位', 'alice']]);
  assert.ok((await notices(g.id)).includes('🎯 claude-opus-5.5 把群目标改为：一周内上线登录页'));
  assert.ok((await notices(g.id)).includes('📌 已定：密码至少 8 位（alice）'));

  // People can change the goal too.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { goal: '两周内上线登录页' })).status, 200);
  grp = await h.group(g.id);
  assert.equal(grp.goal, '两周内上线登录页');

  // A member joining now: goal and decisions; the owner on a later turn: the goal, not the list again.
  script = () => reply('好');
  await h.say(g.id, '@claude-sonnet-5.5 你看看');
  await h.say(g.id, '@claude-opus-5.5 你也看看');
  await h.idle(g.id);
  const sonnet = h.fake.turns.filter(t => who(t) === 'claude-sonnet-5.5').at(-1)!.prompt;
  assert.match(sonnet, /群目标：两周内上线登录页/);
  assert.match(sonnet, /【已定的事】（按时间先后）\n- 登录用邮箱，不用手机号（claude-opus-5\.5）\n- 密码至少 8 位（alice）/);
  const opus = h.fake.turns.filter(t => who(t) === 'claude-opus-5.5').at(-1)!.prompt;
  assert.match(opus, /群目标：两周内上线登录页/);
  assert.doesNotMatch(opus, /【已定的事】/);
});

// ---- task detail and files ----

test('tasks carry detail and the files they own; the assignee sees its own detail', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  let refused = { ok: true, text: '' };
  script = async function* (req) {
    if (isOwnerTurn(req) && req.prompt.includes('拆一下')) {
      await callTool(req, 'create_tasks', { tasks: [{ title: '登录接口', assignee: 'claude-sonnet-5.5', detail: 'POST /login，错误返回 401', files: ['src/api/', 'src/auth.ts'] }] });
    }
    if (who(req) === 'claude-sonnet-5.5') refused = await callTool(req, 'update_task', { id: 1, detail: '我想改说明' });
    yield* reply('好');
  };
  await h.say(g.id, '拆一下');
  await h.idle(g.id);
  const t = (await h.group(g.id)).tasks[0];
  assert.deepEqual([t.detail, t.files], ['POST /login，错误返回 401', ['src/api/', 'src/auth.ts']]);
  await h.say(g.id, '@claude-sonnet-5.5 开始 #1');
  await h.idle(g.id);
  const p = h.fake.turns.filter(x => who(x) === 'claude-sonnet-5.5').at(-1)!.prompt;
  assert.match(p, /#1 \[待办\] 登录接口 → claude-sonnet-5\.5（写） · 负责 src\/api\/、src\/auth\.ts/);
  assert.match(p, /【你的任务】\n#1 登录接口：POST \/login，错误返回 401/);
  assert.equal(refused.ok, false);
  assert.match(refused.text, /只有群主可以更改负责人、说明和负责的文件/);
});

// ---- a new member, changed before approving ----

test("the creator can change a new member's model, access and instructions before approving", async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  let n = 0;
  script = async function* (req) {
    if (isOwnerTurn(req) && req.prompt.includes('需要文档') && n++ === 0) {
      await callTool(req, 'create_member', { name: '文档', description: '写文档', instructions: '写文档。', model: 'claude-haiku-5.5', reason: '缺文档' });
      await callTool(req, 'create_member', { name: '审查', description: '审查代码', instructions: '审查。', model: 'claude-haiku-5.5', reason: '缺审查' });
    }
    yield* reply('等批准');
  };
  await h.say(g.id, '需要文档');
  await h.idle(g.id);
  const cards = (await h.cards(g.id)).filter(c => c.meta.approval.kind === 'member');
  const [doc, review] = cards.map(c => c.meta.approval);
  assert.deepEqual(doc.spec, { name: '文档', description: '写文档', instructions: '写文档。', model: 'claude-haiku-5.5', effort: doc.spec.effort, access: 'write' });

  const decide = (id: string, body: unknown) => h.owner.req('POST', `/api/approvals/${id}`, body);
  assert.equal((await decide(doc.id, { allow: true, edits: { instructions: '' } })).status, 400, 'edits are checked');
  assert.equal((await decide(doc.id, { allow: true, edits: { model: 'claude-sonnet-5.5', access: 'read', instructions: '只写中文文档。' } })).status, 200);
  await h.idle(g.id);
  const m = (await h.group(g.id)).members.find((x: any) => x.name === '文档');
  assert.deepEqual([m.def.modelId, m.def.access], ['claude-sonnet-5.5', 'read']);
  assert.ok((await notices(g.id)).some(b => /创建了新成员 文档（claude-sonnet-5\.5 · \w+，只读）.*创建者批准前改了它的设定/.test(b)));

  // A model that is not there: nothing is created, and the owner hears why.
  assert.equal((await decide(review.id, { allow: true, edits: { model: 'no-such-model' } })).status, 200);
  await h.idle(g.id);
  assert.equal((await h.group(g.id)).members.some((x: any) => x.name === '审查'), false);
  assert.ok((await notices(g.id)).some(b => b.startsWith('⚠ 创建 审查没有成功：不能用 no-such-model')));
});

test('edits only apply to cards about a new member', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  script = async function* (req) { await req.approve({ tool: 'Bash', input: { command: 'git push' }, signal: req.signal }); yield* reply('ok'); };
  await h.say(g.id, '推');
  const card = await h.until(async () => (await h.cards(g.id)).find(c => c.meta.approval.state === 'pending'));
  assert.equal((await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: true, edits: { access: 'read' } })).status, 400);
  await h.owner.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
  await h.idle(g.id);
});

// ---- the queue ----

test('a member woken while it works shows as queued until its next turn starts', async () => {
  const g = await h.newGroup(['claude-opus-5.5']);
  let open!: () => void;
  const gate = new Promise<void>(r => (open = r));
  script = async function* (req, n) {
    if (n === 1) await Promise.race([gate, new Promise(r => req.signal.addEventListener('abort', r))]);
    yield* reply('好');
  };
  await h.say(g.id, '第一件事');
  await h.until(async () => h.fake.turns.length === 1);
  await h.say(g.id, '第二件事');
  const id = g.member('claude-opus-5.5').id;
  await h.until(async () => (await h.group(g.id)).queued.includes(id));
  open();
  await h.idle(g.id);
  assert.deepEqual((await h.group(g.id)).queued, []);
  assert.equal(h.fake.turns.length, 2);
});
