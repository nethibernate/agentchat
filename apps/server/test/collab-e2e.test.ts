import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, callTool, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { agentHarness } from './harness.ts';
import type { Client } from './helpers.ts';

// The acceptance run from docs/collaboration.md §11, end to end on one Hub:
// alice (planner) writes the requirement; bob's client AI and carol's server
// AI each run on their owner's own computer, in their own repository; the
// Captain on the Hub walks the four phases. The two sides never see each
// other's code: they agree through protocol/login.md, confirmed by a person.

let h: Awaited<ReturnType<typeof agentHarness>>;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

interface Person { name: string; client: Client; id: string }
interface Computer { fake: FakeAdapter; repo: string; ws: WebSocket; nodeId: string }
const people: Record<string, Person> = {};
const computers: Record<string, Computer> = {};
let captain: Script = () => reply('ok');
const scripts: Record<string, Script> = { bob: () => reply('ok'), carol: () => reply('ok') };

async function person(name: string): Promise<Person> {
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const client = h.srv.client();
  assert.equal((await client.req('POST', `/api/invites/${code}/redeem`, { name, password: 'password123' })).status, 200);
  return { name, client, id: (await client.req('GET', '/api/me')).data.user.id };
}

// A repository with one commit, on that person's "computer".
function repo(home: string, name: string) {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), `# ${name}\n`);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

// Pair a computer as that person, connect it, and run its turns with its own fake runtime.
async function computer(p: Person, repoName: string): Promise<Computer> {
  const home = mkdtempSync(join(tmpdir(), `agentchat-${p.name}-`));
  const dir = repo(home, repoName);
  const pair = await p.client.req('POST', '/api/nodes/pairing', { name: `${p.name}-pc` });
  assert.equal(pair.status, 200, JSON.stringify(pair.data));
  const claim = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pair.data.code }),
  }).then(r => r.json() as Promise<any>);
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claim.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const fake = new FakeAdapter((req, i) => scripts[p.name]!(req, i));
  const agent = new NodeAgent({ adapters: { 'claude-code': fake }, dataDir: home, worktreeRoot: join(home, 'wt'), allowedDirs: () => [dir], catalog: new ModelCatalog({ detect: false }) });
  const hello = await agent.attach(new Peer(ws as unknown as Wire), `${p.name}-pc`);
  assert.equal(hello.user, p.name);
  return { fake, repo: dir, ws, nodeId: claim.node.id };
}

before(async () => {
  h = await agentHarness();
  h.setScript((req, i) => captain(req, i));
  const defs = join(h.srv.dir, 'global-defs', 'agents');
  mkdirSync(defs, { recursive: true });
  writeFileSync(join(defs, 'dev.md'), ['---', 'name: 开发', 'model: claude-opus-5.5', 'access: write', '---', '你负责自己这一端的代码。'].join('\n'));
  people.bob = await person('bob');
  people.carol = await person('carol');
  computers.bob = await computer(people.bob, 'client');
  computers.carol = await computer(people.carol, 'server');
});
after(() => { for (const c of Object.values(computers)) c.ws.close(); h.srv.app.close(); });

const write = (req: TurnRequest, file: string, content: string) => {
  const p = join(req.cwds[0]!, file);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
};
const must = async (req: TurnRequest, tool: string, input: Record<string, unknown>) => {
  const r = await callTool(req, tool, input);
  assert.equal(r.ok, true, `${tool}: ${r.text}`);
  return r.text;
};
const notices = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

// Each actor plays a list of steps, once each: the first one not yet played
// whose cue is in this turn's prompt. A turn with no cue just says ok.
interface Step { cue: RegExp; run: (req: TurnRequest) => Promise<string> }
const played: string[] = [];
function actor(who: string, steps: Record<string, Step>): Script {
  const left = new Map(Object.entries(steps));
  return async function* (req) {
    const hit = [...left].find(([, s]) => s.cue.test(req.prompt));
    if (!hit) { yield* reply('ok'); return; }
    left.delete(hit[0]);
    played.push(`${who}:${hit[0]}`);
    yield* reply(await hit[1].run(req));
  };
}

const REQUIREMENT = '手机号 + 验证码登录。登录成功返回 token，客户端保存后带在请求头里。';
const PROTO_V1 = 'POST /login {phone, code} -> {token}';
const PROTO_V2 = 'POST /login {phone, code} -> {token, expires_in}';

test('planner → protocol agreed and confirmed → both sides build on their own computers → joint test → done', async () => {
  const { bob, carol } = people;
  const alice = h.owner;

  // ---- set up: the planner opens the group with the requirement, collabFlow and a Captain ----
  const created = await alice.req('POST', '/api/groups', { name: '登录', collabFlow: true, starterDocs: true, featureBranch: 'feature/login', requirement: REQUIREMENT, owner: { def: 'captain' } });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;
  const cap = created.data.group.members.find((m: any) => m.name === 'Captain');
  assert.equal(created.data.group.ownerId, cap?.id, 'asking for an owner at creation makes it the owner');
  assert.equal((await alice.req('POST', `/api/groups/${gid}/members`, { userIds: [bob!.id, carol!.id] })).status, 200);
  for (const [p, name] of [[bob!, '客户端AI'], [carol!, '服务端AI']] as const) {
    const c = computers[p.name]!;
    const a = await p.client.req('POST', '/api/my-agents', { name, defId: 'dev', dirs: [c.repo], nodeId: c.nodeId });
    assert.equal(a.status, 200, JSON.stringify(a.data));
    const r = await p.client.req('POST', `/api/groups/${gid}/my-agents`, { agentId: a.data.agent.id, dirs: [{ path: c.repo, mode: 'branch' }] });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.deepEqual(r.data.dirs.map((d: any) => [d.mode, d.branch]), [['branch', 'feature/login']]);
  }
  const mains = { bob: git(computers.bob!.repo, 'rev-parse', 'HEAD'), carol: git(computers.carol!.repo, 'rev-parse', 'HEAD') };

  let captainPrompt = '';
  captain = actor('captain', {
    clarify: { cue: /开始/, run: async req => {
      captainPrompt = req.prompt;
      assert.match(await must(req, 'read_doc', { path: '需求.md' }), /手机号/);
      await must(req, 'set_goal', { goal: '手机号验证码登录，客户端和服务端按同一份协议对接', phase: 1 });
      await must(req, 'set_goal', { phase: 2 });
      await must(req, 'create_tasks', { tasks: [
        { title: '写登录协议 protocol/login.md', assignee: '服务端AI', files: ['protocol/login.md'] },
        { title: '审登录协议', assignee: '客户端AI', mode: 'read' },
      ] });
      return '需求清楚。@服务端AI 先写 protocol/login.md，写完请 @客户端AI 看。';
    } },
    build: { cue: /开始实现/, run: async req => {
      await must(req, 'set_goal', { phase: 3 });
      await must(req, 'create_tasks', { tasks: [
        { title: '服务端实现 /login', assignee: '服务端AI', files: ['server/'] },
        { title: '客户端登录页', assignee: '客户端AI', files: ['client/'] },
      ] });
      return '@服务端AI @客户端AI 按已确认的 protocol/login.md 各自实现。';
    } },
    joint: { cue: /进入联调/, run: async req => {
      await must(req, 'set_goal', { phase: 4 });
      await must(req, 'create_tasks', { tasks: [{ title: '联调登录', assignee: '客户端AI', mode: 'read' }] });
      return '@客户端AI 对着服务端联调，结果记在 联调.md。';
    } },
    finish: { cue: /联调通过/, run: async req => {
      await must(req, 'mark_done', { summary: '手机号验证码登录：协议 v2 已确认，双方实现并联调通过' });
      return '@alice 可以验收了。';
    } },
  });

  const task = async (title: string) => (await h.group(gid)).tasks.find((t: any) => t.title === title).id as number;
  let serverAsk = '';
  scripts.carol = actor('carol', {
    protocol: { cue: /先写 protocol\/login\.md/, run: async req => {
      await must(req, 'read_doc', { path: '需求.md' });
      await must(req, 'write_doc', { path: 'protocol/login.md', body: PROTO_V1, note: '登录协议初稿' });
      await must(req, 'update_task', { id: await task('写登录协议 protocol/login.md'), status: 'done' });
      return '协议写好了，@客户端AI 请看 protocol/login.md。';
    } },
    implement: { cue: /各自实现/, run: async req => {
      write(req, 'server/login.ts', `// ${PROTO_V1}\n`);
      const ran = await req.approve({ tool: 'Bash', input: { command: 'git push origin feature/login' }, signal: req.signal });
      assert.equal(ran.allow, true);
      // The token needs an expiry: the confirmed protocol cannot just change.
      const refused = await callTool(req, 'write_doc', { path: 'protocol/login.md', body: PROTO_V2, note: '加 expires_in' });
      assert.equal(refused.ok, false);
      assert.match(refused.text, /先用 ask_human/);
      serverAsk = await must(req, 'ask_human', { question: 'protocol/login.md 返回里加 expires_in（秒）可以吗？客户端要跟着改', options: [{ label: '可以' }, { label: '不行' }], to: 'carol' });
      return '服务端写好了，测试通过。协议想加 expires_in，等你们回答。';
    } },
    amend: { cue: /回答「protocol\/login\.md 返回里加 expires_in/, run: async req => {
      assert.match(await must(req, 'write_doc', { path: 'protocol/login.md', body: PROTO_V2, note: '加 expires_in' }), /v2/);
      write(req, 'server/login.ts', `// ${PROTO_V2}\n`);
      await must(req, 'update_task', { id: await task('服务端实现 /login'), status: 'done' });
      return '协议改成 v2，服务端也改好了。';
    } },
  });
  scripts.bob = actor('bob', {
    review: { cue: /请看 protocol\/login\.md/, run: async req => {
      assert.match(await must(req, 'read_doc', { path: 'protocol/login.md' }), /POST \/login/);
      await must(req, 'update_task', { id: await task('审登录协议'), status: 'done' });
      return '协议没问题，客户端能按它做。';
    } },
    implement: { cue: /各自实现/, run: async req => {
      write(req, 'client/login.ts', `// ${PROTO_V1}\n`);
      return '客户端登录页写好了。';
    } },
    follow: { cue: /你们读过旧版本/, run: async req => {
      assert.match(await must(req, 'read_doc', { path: 'protocol/login.md' }), /expires_in/);
      write(req, 'client/login.ts', `// ${PROTO_V2}\n`);
      await must(req, 'update_task', { id: await task('客户端登录页'), status: 'done' });
      return '按协议 v2 改好了，会在过期前刷新 token。';
    } },
    joint: { cue: /对着服务端联调/, run: async req => {
      await must(req, 'write_doc', { path: '联调.md', body: '登录：通过（token、expires_in 都对上）', note: '登录联调' });
      await must(req, 'update_task', { id: await task('联调登录'), status: 'done' });
      return '@Captain 联调通过，记在 联调.md。';
    } },
  });

  // Settled: the named steps have run and nobody is working. Idle alone can be
  // seen between one AI handing off and the next turn reaching its computer.
  const settled = async (...steps: string[]) => {
    await h.until(async () => steps.every(x => played.includes(x)));
    await h.idle(gid);
  };

  // ---- phases 1 and 2: the Captain reads the requirement, the server side writes the protocol, the client side reviews ----
  await h.say(gid, '@Captain 开始吧');
  await settled('bob:review');
  assert.match(captainPrompt, /按下面四个阶段推进/);
  assert.match(captainPrompt, /bob/, 'the Captain is told whose AI each member is');
  assert.deepEqual(played, ['captain:clarify', 'carol:protocol', 'bob:review']);
  let g = await h.group(gid);
  assert.equal(g.phase, 2);

  // A person on the other side confirms the protocol.
  assert.equal((await bob!.client.req('POST', `/api/groups/${gid}/doc/confirm`, { path: 'protocol/login.md', confirm: true })).status, 200);

  // ---- phase 3: each side builds on its own computer; approvals go to each AI's owner ----
  await h.say(gid, '@Captain 协议定了，开始实现');
  const ap = await h.until(async () => (await alice.req('GET', `/api/groups/${gid}/approvals`)).data.approvals?.[0]);
  assert.match(ap.detail, /git push/);
  assert.equal((await alice.req('POST', `/api/approvals/${ap.id}`, { allow: true })).status, 403, 'not the planner');
  assert.equal((await bob!.client.req('POST', `/api/approvals/${ap.id}`, { allow: true })).status, 403, 'not the other side');
  assert.equal((await carol!.client.req('POST', `/api/approvals/${ap.id}`, { allow: true })).status, 200);
  await h.until(async () => serverAsk);
  await settled('bob:implement', 'carol:implement');
  assert.ok(serverAsk, 'the server AI asked before changing the confirmed protocol');

  // carol agrees; the protocol becomes v2 and the client AI, which read v1, is woken to follow.
  const ask = (await h.messages(gid)).filter(m => m.meta.question).pop()!;
  assert.equal((await carol!.client.req('POST', `/api/messages/${ask.id}/answer`, { choices: [0] })).status, 200);
  await settled('carol:amend', 'bob:follow');
  g = await h.group(gid);
  const proto = g.docs.find((d: any) => d.path === 'protocol/login.md');
  assert.deepEqual([proto.rev, proto.confirmedRev], [2, 1], 'changed with consent; the old confirmation stays on v1');
  assert.ok((await notices(gid)).some(b => b.includes('你们读过旧版本') && b.includes('@客户端AI')));
  assert.equal((await bob!.client.req('POST', `/api/groups/${gid}/doc/confirm`, { path: 'protocol/login.md', confirm: true })).status, 200);

  // ---- phase 4: joint test, then the Captain declares it done ----
  await h.say(gid, '@Captain 进入联调');
  await settled('captain:finish');
  assert.deepEqual(played.slice(-3), ['captain:joint', 'bob:joint', 'captain:finish'], played.join(' '));
  assert.ok(played.indexOf('carol:amend') < played.indexOf('bob:follow'), played.join(' '));
  assert.deepEqual([...played].sort(), ['bob:follow', 'bob:implement', 'bob:joint', 'bob:review', 'captain:build', 'captain:clarify', 'captain:finish', 'captain:joint', 'carol:amend', 'carol:implement', 'carol:protocol'], played.join(' '));

  g = await h.group(gid);
  assert.equal(g.phase, 4);
  assert.equal(g.state, 'done');
  assert.deepEqual(g.tasks.filter((t: any) => t.status !== 'done').map((t: any) => t.title), []);
  assert.deepEqual(g.tasks.map((t: any) => t.phase), [2, 2, 3, 3, 4]);
  const protoNow = g.docs.find((d: any) => d.path === 'protocol/login.md');
  assert.deepEqual([protoNow.rev, protoNow.confirmedRev, protoNow.confirmedBy], [2, 2, 'bob']);

  // Each side's work is on feature/login in its own repository; neither main checkout moved.
  for (const [who, file] of [['bob', 'client/login.ts'], ['carol', 'server/login.ts']] as const) {
    const dir = computers[who]!.repo;
    assert.equal(git(dir, 'rev-parse', 'HEAD'), mains[who], `${who}'s main checkout did not move`);
    assert.equal(git(dir, 'status', '--porcelain'), '');
    assert.equal(git(dir, 'show', `feature/login:${file}`), `// ${PROTO_V2}`);
  }
  assert.throws(() => git(computers.bob!.repo, 'cat-file', '-e', 'feature/login:server/login.ts'), 'the client repo never sees server code');

  // Only the Captain ran on the Hub; each AI ran on its owner's computer, with the documents there read-only.
  assert.ok(h.fake.turns.length >= 4);
  for (const c of Object.values(computers)) {
    assert.ok(c.fake.turns.length >= 2);
    for (const t of c.fake.turns) {
      assert.ok(!t.cwds[0]!.startsWith(h.srv.dir), `ran on its computer: ${t.cwds[0]}`);
      assert.ok(t.cwds.some(x => x.includes('group-docs')));
    }
  }
  const doc = h.fake.turns.at(-1)!.cwds.find(x => x.includes('group-docs'));
  if (doc) assert.match(readFileSync(join(doc, 'protocol', 'login.md'), 'utf8'), /expires_in/);
});
