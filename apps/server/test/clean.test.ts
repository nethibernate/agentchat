import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

// Freeing the disk worktrees take: sizes, saving what was never committed,
// keeping branches with unmerged work, skipping members mid-turn, and who may.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let bob: ReturnType<typeof h.srv.client>;
let bobId = '';
let n = 0;
before(async () => {
  h = await agentHarness();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  bob = h.srv.client();
  await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' });
  bobId = (await bob.req('GET', '/api/me')).data.user.id;
});
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const AI = 'claude-opus-5.5';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// A group on a fresh repo whose AI has made its worktree (one turn, merged).
async function groupWithTree() {
  const repo = join(h.srv.dir, `crepo${++n}`);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const wsId = (await h.owner.req('POST', '/api/workspaces', { name: `cws${n}`, dirs: [repo] })).data.workspace.id;
  const g = await h.newGroup([AI], wsId);
  script = req => { writeFileSync(join(req.cwds[0]!, 'a.txt'), 'a\n'); return reply('写了 a.txt'); };
  await h.say(g.id, `@${AI} 写 a.txt`);
  await h.idle(g.id);
  const wt = (await h.group(g.id)).worktrees[0];
  assert.ok(wt && existsSync(wt.path), 'the worktree exists');
  return { g, repo, wt, member: g.member(AI) };
}
const clean = (gid: string, memberIds?: string[], who = h.owner) =>
  who.req('POST', `/api/groups/${gid}/worktrees/clean`, memberIds ? { memberIds } : {});

test('usage gives each worktree its size; a merged one is removed with its branch', async () => {
  const { g, repo, wt } = await groupWithTree();
  const u = (await h.owner.req('GET', `/api/groups/${g.id}/worktrees/usage`)).data.usage;
  assert.equal(u.length, 1);
  assert.ok(u[0].bytes > 0, 'it takes some space');

  const r = await clean(g.id);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.results.map((x: any) => [x.removed, x.branchKept, x.saved]), [[true, false, false]]);
  assert.equal(existsSync(wt.path), false, 'the folder is gone');
  assert.equal(git(repo, 'branch', '--list', wt.branch), '', 'and the merged branch');
  assert.deepEqual((await h.group(g.id)).worktrees, [], 'no record left');
  assert.ok((await h.messages(g.id)).some(m => m.kind === 'system' && /🧹 alice清理了 1 个工作副本/.test(m.body)));

  // The next turn makes it again.
  script = () => reply('ok');
  await h.say(g.id, `@${AI} 再来`);
  await h.idle(g.id);
  assert.ok(existsSync(join((await h.group(g.id)).worktrees[0].path, 'a.txt')));
});

test('uncommitted changes are saved onto the branch, which stays, and come back next turn', async () => {
  const { g, repo, wt } = await groupWithTree();
  writeFileSync(join(wt.path, 'draft.txt'), '没提交的\n');
  const r = await clean(g.id);
  assert.deepEqual(r.data.results.map((x: any) => [x.removed, x.branchKept, x.saved]), [[true, true, true]]);
  assert.equal(existsSync(wt.path), false);
  assert.equal(git(repo, 'show', `${wt.branch}:draft.txt`), '没提交的', 'the branch has it');
  assert.equal(existsSync(join(repo, 'draft.txt')), false, 'nothing reached main');
  const rec = (await h.group(g.id)).worktrees[0];
  assert.equal(rec.state, 'pending');
  assert.match(rec.note, /没合并的改动/);

  let seen = '';
  script = (req: TurnRequest) => { seen = readFileSync(join(req.cwds[0]!, 'draft.txt'), 'utf8'); return reply('ok'); };
  await h.say(g.id, `@${AI} 继续`);
  await h.idle(g.id);
  assert.equal(seen, '没提交的\n', 'checked out again, work included');
});

test('a member in a turn is left alone; the cleanup waits for nobody', async () => {
  const { g, wt } = await groupWithTree();
  let open!: () => void;
  const gate = new Promise<void>(r => (open = r));
  script = async function* (req) { await Promise.race([gate, new Promise(r => req.signal.addEventListener('abort', r))]); yield* reply('ok'); };
  await h.say(g.id, `@${AI} 慢慢做`);
  await h.until(async () => h.fake.turns.length >= 2);
  const r = await clean(g.id);
  assert.deepEqual(r.data.results.map((x: any) => [x.removed, x.note]), [[false, '正在工作，结束后再清理']]);
  assert.ok(existsSync(wt.path), 'its folder stays');
  open();
  await h.idle(g.id);
});

test('only the creator cleans other people\'s AIs', async () => {
  const { g, member, wt } = await groupWithTree();
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  assert.equal((await clean(g.id, [member.id], bob)).status, 403);
  assert.deepEqual((await clean(g.id, undefined, bob)).data.results, [], 'cleaning "all" cleans none of theirs');
  assert.ok(existsSync(wt.path));
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/worktrees/usage`)).status, 200, 'a member may see the sizes');
});
