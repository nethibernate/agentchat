import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

// M12b: a person's own AI brings their folders into a collaboration group.
// Each group it joins works on that group's branch (or, for a folder without
// git, on the main checkout, one group at a time), and the main checkout of a
// branch-mode group never moves.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let n = 0;
let defsDir = '';
before(async () => {
  h = await agentHarness();
  defsDir = join(h.srv.dir, 'global-defs', 'agents');
  mkdirSync(defsDir, { recursive: true });
  writeFileSync(join(defsDir, 'client-dev.md'), [
    '---', 'name: 客户端开发', 'description: 写客户端代码', 'model: claude-opus-5.5', 'access: write', '---',
    '你负责客户端代码。',
  ].join('\n'));
});
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
const write = (req: TurnRequest, file: string, content: string) => writeFileSync(join(req.cwds[0]!, file), content);

// A fresh repository with one commit.
function repo() {
  const dir = join(h.srv.dir, `myrepo${++n}`);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# demo\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

async function collabGroup(name = 'g' + n) {
  const r = await h.owner.req('POST', '/api/groups', { name });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.group as any;
}

async function myAgent(name: string, dirs: string[]) {
  const r = await h.owner.req('POST', '/api/my-agents', { name, defId: 'client-dev', dirs });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.agent as any;
}

async function bringIn(gid: string, agentId: string, dirs: { path: string; mode?: 'branch' | 'follow'; branch?: string }[]) {
  return h.owner.req('POST', `/api/groups/${gid}/my-agents`, { agentId, dirs });
}

const sys = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

test('a collaboration group needs no workspace', async () => {
  const g = await collabGroup();
  assert.equal(g.workspaceId, null);
  assert.equal(g.mode, 'collab');
});

test('one AI in two groups works on feature/a and feature/b; the main checkout never moves', async () => {
  const repoDir = repo();
  const mainHead = git(repoDir, 'rev-parse', 'HEAD');
  const gA = await collabGroup();
  const gB = await collabGroup();
  const agent = await myAgent('客户端AI', [repoDir]);
  assert.equal(agent.dirs[0].path, repoDir);

  assert.equal((await bringIn(gA.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/a' }])).status, 200);
  assert.equal((await bringIn(gB.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/b' }])).status, 200);

  // The worktree paths carry the group, so tell the two turns apart by order.
  const turns: string[] = [];
  script = req => { turns.push(req.cwds[0]!); write(req, turns.length === 1 ? 'a.txt' : 'b.txt', turns.length === 1 ? 'from a\n' : 'from b\n'); return reply('写好了'); };

  await h.say(gA.id, '@客户端AI 改客户端');
  await h.idle(gA.id);
  await h.say(gB.id, '@客户端AI 改客户端');
  await h.idle(gB.id);

  assert.equal(turns.length, 2);
  assert.notEqual(turns[0]!.toLowerCase(), turns[1]!.toLowerCase(), 'each group has its own worktree');

  // The main checkout is untouched: same HEAD, and neither file is there.
  assert.equal(git(repoDir, 'rev-parse', 'HEAD'), mainHead);
  assert.equal(git(repoDir, 'status', '--porcelain'), '');
  assert.throws(() => git(repoDir, 'cat-file', '-e', 'HEAD:a.txt'));
  assert.throws(() => git(repoDir, 'cat-file', '-e', 'HEAD:b.txt'));

  // Each group branch holds its own work, and no other group's.
  assert.equal(git(repoDir, 'show', 'feature/a:a.txt'), 'from a');
  assert.throws(() => git(repoDir, 'cat-file', '-e', 'feature/a:b.txt'));
  assert.equal(git(repoDir, 'show', 'feature/b:b.txt'), 'from b');
  assert.throws(() => git(repoDir, 'cat-file', '-e', 'feature/b:a.txt'));

  const wA = (await h.group(gA.id)).worktrees[0];
  const wB = (await h.group(gB.id)).worktrees[0];
  assert.deepEqual([wA.mergeTarget, wB.mergeTarget], ['feature/a', 'feature/b']);
  assert.ok((await sys(gA.id)).some(b => /🔀 已把\s*客户端AI 的改动合并到 .*的本群分支 feature\/a/.test(b)));
});

test('a folder without git follows the main checkout, and only one group at a time may', async () => {
  const plain = join(h.srv.dir, `plain${++n}`);
  mkdirSync(plain);
  const gA = await collabGroup();
  const gB = await collabGroup();
  const agent = await myAgent('策划AI', [plain]);

  const first = await bringIn(gA.id, agent.id, []);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.dirs[0].mode, 'follow', 'a non-git folder cannot use branches');

  script = req => { write(req, 'plan.md', '需求\n'); return reply('写好了'); };
  await h.say(gA.id, '@策划AI 整理需求');
  await h.idle(gA.id);
  assert.equal(readFileSync(join(plain, 'plan.md'), 'utf8'), '需求\n', 'a follow folder is written in place');

  const second = await bringIn(gB.id, agent.id, []);
  assert.equal(second.status, 409);
  assert.match(second.data.error, /同一时间只能有一个群用主目录/);
});

test('a git folder may follow the main checkout in one group, but a second group is refused', async () => {
  const repoDir = repo();
  const gA = await collabGroup();
  const gB = await collabGroup();
  const agent = await myAgent('服务端AI', [repoDir]);
  const first = await bringIn(gA.id, agent.id, [{ path: repoDir, mode: 'follow' }]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const second = await bringIn(gB.id, agent.id, [{ path: repoDir, mode: 'follow' }]);
  assert.equal(second.status, 409);

  // The same group may still use its own branch in the other group.
  const third = await bringIn(gB.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/x' }]);
  assert.equal(third.status, 200, JSON.stringify(third.data));
});

test('a personal AI cannot join a single-person group, and the same AI joins a group once', async () => {
  const repoDir = repo();
  const g = await collabGroup();
  const agent = await myAgent('唯一AI', [repoDir]);
  assert.equal((await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/one' }])).status, 200);
  const again = await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/one' }]);
  assert.equal(again.status, 409);

  const solo = (await h.owner.req('POST', '/api/groups', { workspaceId: h.wsId, name: 'solo' + n })).data.group;
  assert.equal((await bringIn(solo.id, agent.id, [])).status, 400);
});
