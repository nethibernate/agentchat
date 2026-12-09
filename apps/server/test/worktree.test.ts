import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { reply, callTool, type Script } from '../src/agents/fake.ts';
import type { AgentEvent, TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let n = 0;
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const OPUS = 'claude-opus-5-5', SONNET = 'claude-sonnet-5-5';
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

// A fresh repo with one commit, in its own workspace.
async function repoWorkspace(files: Record<string, string> = { 'README.md': '# demo\n' }, extraDirs: string[] = []) {
  const repo = join(h.srv.dir, `repo${++n}`);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  for (const [f, c] of Object.entries(files)) writeFileSync(join(repo, f), c);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const ws = (await h.owner.req('POST', '/api/workspaces', { name: `ws${n}`, dirs: [repo, ...extraDirs] })).data.workspace;
  return { repo, wsId: ws.id as string };
}
const write = (req: TurnRequest, file: string, content: string) => writeFileSync(join(req.cwds[0]!, file), content);
const sys = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);
const gate = () => { let open!: () => void; const p = new Promise<void>(r => (open = r)); return { p, open }; };
// Wait for a gate, but give up if the turn is stopped (so a failed test cannot leave a turn hanging).
const until = (g: { p: Promise<void> }, req: TurnRequest) =>
  Promise.race([g.p, new Promise<void>(r => req.signal.addEventListener('abort', () => r()))]);

test("an agent writes in its own worktree, and its work is committed and merged into main when the turn ends", async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  script = req => { write(req, 'hello.txt', 'hi\n'); return reply('写好了 hello.txt'); };
  await h.say(g.id, '写个 hello.txt');
  await h.idle(g.id);
  const cwd = h.fake.turns[0]!.cwds[0]!;
  assert.notEqual(cwd.toLowerCase(), repo.toLowerCase());
  assert.ok(cwd.startsWith(join(h.srv.dir, 'wt')), cwd);
  assert.ok(h.fake.turns[0]!.editsAllowed);
  assert.equal(readFileSync(join(repo, 'hello.txt'), 'utf8'), 'hi\n', 'main checkout has the file');
  assert.equal(git(repo, 'status', '--porcelain'), '', 'and it is committed');
  assert.equal(git(repo, 'log', '-1', '--format=%an|%s'), 'claude-opus-5.5|写好了 hello.txt');
  assert.match(git(repo, 'log', '-1', '--format=%b'), /AgentChat · 群聊「g[\d.]+」· claude-opus-5\.5/);
  assert.ok((await sys(g.id)).some(b => /^🔀 已把 claude-opus-5\.5 的改动合并到 repo\d+：hello\.txt（[0-9a-f]{7}）$/.test(b)));
  const wt = (await h.group(g.id)).worktrees[0];
  assert.deepEqual([wt.state, wt.lastMergeFiles, wt.branch.startsWith('agentchat/')], ['clean', 1, true]);
  assert.match(h.fake.turns[0]!.prompt, /你的工作副本：/);
});

test("the merge notice records what changed; the diff of each file can be opened, nothing else", async () => {
  const { repo, wsId } = await repoWorkspace({ 'README.md': '# demo\n', 'a.txt': 'one\ntwo\nthree\n' });
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  script = req => {
    write(req, 'a.txt', 'one\nTWO\nthree\nfour\n');
    mkdirSync(join(req.cwds[0]!, 'src'), { recursive: true });
    write(req, 'src/new.ts', 'export const x = 1;\n');
    writeFileSync(join(req.cwds[0]!, 'logo.bin'), Buffer.from([0, 1, 2, 0, 255]));
    return reply('改好了');
  };
  await h.say(g.id, '改一下');
  await h.idle(g.id);
  const notice = (await h.messages(g.id)).find(m => m.kind === 'system' && m.body.startsWith('🔀'))!;
  const merge = notice.meta.merge;
  assert.equal(merge.repo.toLowerCase(), repo.toLowerCase());
  assert.match(merge.base, /^[0-9a-f]{40}$/);
  assert.equal(merge.tip, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(merge.memberId, g.member('claude-opus-5.5').id);
  const byPath = Object.fromEntries(merge.files.map((f: any) => [f.path, f]));
  assert.deepEqual([byPath['a.txt'].added, byPath['a.txt'].deleted], [2, 1]);
  assert.deepEqual([byPath['src/new.ts'].added, byPath['src/new.ts'].deleted], [1, 0], 'paths use forward slashes');
  assert.equal(byPath['logo.bin'].binary, true);

  const diff = (gid: string, message: number, file: string) =>
    h.owner.req('GET', `/api/groups/${gid}/diff?message=${message}&file=${encodeURIComponent(file)}`);
  const a = await diff(g.id, notice.id, 'a.txt');
  assert.equal(a.status, 200);
  assert.equal(a.data.binary, false);
  assert.equal(a.data.truncated, false);
  assert.match(a.data.diff, /^-two$/m);
  assert.match(a.data.diff, /^\+TWO$/m);
  assert.match(a.data.diff, /^\+four$/m);
  assert.match((await diff(g.id, notice.id, 'src/new.ts')).data.diff, /^new file mode/m);
  assert.deepEqual((await diff(g.id, notice.id, 'logo.bin')).data, { path: 'logo.bin', diff: '', binary: true, truncated: false });

  // Only files the notice recorded, only through the group the notice is in, only merge notices.
  assert.equal((await diff(g.id, notice.id, 'README.md')).status, 404);
  assert.equal((await diff(g.id, notice.id, '*.txt')).status, 404);
  const other = await h.newGroup(['claude-sonnet-5.5'], wsId);
  assert.equal((await diff(other.id, notice.id, 'a.txt')).status, 404);
  const text = (await h.messages(g.id)).find(m => m.kind === 'text')!;
  assert.equal((await diff(g.id, text.id, 'a.txt')).status, 404);
  assert.equal((await h.owner.req('GET', `/api/groups/${g.id}/diff?message=abc&file=a.txt`)).status, 400);

  // The repository left the workspace: gone.
  const ws = (await h.owner.req('GET', '/api/workspaces')).data.workspaces.find((w: any) => w.id === wsId);
  const plain = join(h.srv.dir, `plain-${n}`);
  mkdirSync(plain);
  await h.owner.req('PUT', `/api/workspaces/${wsId}`, { name: ws.name, dirs: [plain] });
  assert.equal((await diff(g.id, notice.id, 'a.txt')).status, 410);
  await h.owner.req('PUT', `/api/workspaces/${wsId}`, { name: ws.name, dirs: [repo] });
  assert.equal((await diff(g.id, notice.id, 'a.txt')).status, 200);

  // Main's history rewritten and the old commits pruned: gone, said plainly.
  const wt = (await h.group(g.id)).worktrees[0];
  git(repo, 'reset', '-q', '--hard', merge.base);
  git(repo, 'worktree', 'remove', '--force', wt.path);
  git(repo, 'branch', '-D', wt.branch);
  git(repo, 'reflog', 'expire', '--expire=now', '--all');
  git(repo, 'gc', '-q', '--prune=now');
  const gone = await diff(g.id, notice.id, 'a.txt');
  assert.equal(gone.status, 410);
  assert.match(gone.data.error, /历史可能被改写过/);
});

test("the repository's git hooks do not run for AgentChat's own worktrees, commits and merges", async () => {
  const { repo, wsId } = await repoWorkspace();
  const marker = join(h.srv.dir, `hooked${n}.txt`).replace(/\\/g, '/');
  for (const hook of ['post-checkout', 'post-commit', 'post-merge']) {
    writeFileSync(join(repo, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} >> "${marker}"\n`, { mode: 0o755 });
  }
  // They do run for a person's own git.
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'a');
  assert.ok(existsSync(marker), 'the hook ran for a plain commit');
  rmSync(marker);

  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  script = req => { write(req, 'b.txt', 'b\n'); return reply('写好了 b.txt'); };
  await h.say(g.id, '写 b.txt');
  await h.idle(g.id);
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'b\n', 'merged into main');
  assert.ok(!existsSync(marker), 'no hook ran');
});

test('two agents write at the same time; both changes land in main', async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], wsId);
  let running = 0, maxRunning = 0;
  const both = gate();
  script = async function* (req) {
    running++; maxRunning = Math.max(maxRunning, running);
    if (running === 2) both.open();
    await until(both, req);
    write(req, req.model === OPUS ? 'a.txt' : 'b.txt', req.model + '\n');
    running--;
    yield* reply('完成');
  };
  await h.say(g.id, '@claude-opus-5.5 @claude-sonnet-5.5 各写一个文件');
  await h.idle(g.id);
  assert.equal(maxRunning, 2, 'the two turns overlapped');
  assert.ok(existsSync(join(repo, 'a.txt')) && existsSync(join(repo, 'b.txt')));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  const authors = git(repo, 'log', '--format=%an').split('\n');
  assert.ok(authors.includes('claude-opus-5.5') && authors.includes('claude-sonnet-5.5'));
});

test('the next turn starts from the merged work of others', async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], wsId);
  let sawOpusFile = false, opusTurns = 0;
  script = req => {
    if (req.model === OPUS && ++opusTurns > 1) return reply('收到');
    if (req.model === OPUS) { write(req, 'api.ts', 'export {}\n'); return reply('接口好了 @claude-sonnet-5.5'); }
    sawOpusFile = existsSync(join(req.cwds[0]!, 'api.ts'));
    return reply('前端好了');
  };
  await h.say(g.id, '@claude-opus-5.5 开始');
  await h.idle(g.id);
  assert.ok(sawOpusFile, "sonnet's worktree was brought up to main before its turn");
  void repo;
});

test('a conflict goes back to the agent that caused it; once resolved it merges and the reply is routed', async () => {
  const { repo, wsId } = await repoWorkspace({ 'shared.txt': 'value = 1\n' });
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], wsId);
  const sonnetStarted = gate(), opusMerged = gate();
  let conflictSeen = '', opusTurns = 0;
  script = async function* (req, i) {
    if (req.model === OPUS) {
      if (++opusTurns > 1) { yield* reply('收到'); return; }
      await until(sonnetStarted, req);
      write(req, 'shared.txt', 'value = 2\n');
      yield* reply('改成 2 了');
      return;
    }
    if (!req.prompt.includes('【请先解决合并冲突】')) {
      sonnetStarted.open();
      await until(opusMerged, req);
      write(req, 'shared.txt', 'value = 3\n');
      yield* reply('改成 3 了 @claude-opus-5.5');
      return;
    }
    conflictSeen = readFileSync(join(req.cwds[0]!, 'shared.txt'), 'utf8');
    write(req, 'shared.txt', 'value = 5\n');
    yield* reply('冲突已解决，取 5 @claude-opus-5.5');
    void i;
  };
  await h.say(g.id, '@claude-opus-5.5 @claude-sonnet-5.5 改 value');
  await h.until(async () => (await sys(g.id)).some(b => b.startsWith('🔀 已把 claude-opus-5.5')));
  opusMerged.open();
  await h.idle(g.id);

  const msgs = await sys(g.id);
  assert.ok(msgs.some(b => b.startsWith('⚠ claude-sonnet-5.5 的改动和 repo') && b.includes('shared.txt')), msgs.join('\n'));
  assert.match(conflictSeen, /<<<<<<< /, 'the conflict was put in the worktree for sonnet');
  assert.equal(readFileSync(join(repo, 'shared.txt'), 'utf8'), 'value = 5\n');
  assert.equal(git(repo, 'status', '--porcelain'), '');
  // Both start together (either may register first), then sonnet resolves,
  // then opus — woken only by the resolved reply.
  const order = h.fake.turns.map(t => t.model);
  assert.deepEqual(order.slice(0, 2).sort(), [OPUS, SONNET].sort());
  assert.deepEqual(order.slice(2), [SONNET, OPUS]);
  assert.equal((await h.group(g.id)).worktrees.find((w: any) => w.memberId === g.member('claude-sonnet-5.5').id).state, 'clean');
});

test('writes to the main checkout are refused with a hint; reads in the workspace need no approval', async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  const results: { allow: boolean; message?: string }[] = [];
  script = async function* (req) {
    results.push(await req.approve({ tool: 'Write', input: { file_path: join(repo, 'src', 'x.ts') }, signal: req.signal }));
    results.push(await req.approve({ tool: 'Read', input: { file_path: join(repo, 'README.md') }, signal: req.signal }));
    yield* reply('好');
  };
  await h.say(g.id, '看看');
  await h.idle(g.id);
  assert.equal(results[0]!.allow, false);
  assert.ok(results[0]!.message!.includes(join(h.fake.turns[0]!.cwds[0]!, 'src', 'x.ts')), results[0]!.message);
  assert.equal(results[1]!.allow, true);
  assert.equal((await h.cards(g.id)).length, 0, 'no approval requests');
});

test('a non-git dir has one writer at a time; the other agent runs read-only', async () => {
  const docs = join(h.srv.dir, `docs${++n}`);
  mkdirSync(docs);
  const ws = (await h.owner.req('POST', '/api/workspaces', { name: 'docs', dirs: [docs] })).data.workspace;
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5'], ws.id);
  const opusIn = gate(), release = gate();
  const sonnet: { editsAllowed?: boolean; write?: { allow: boolean; message?: string }; read?: { allow: boolean } } = {};
  script = async function* (req) {
    if (req.model === OPUS) { opusIn.open(); await until(release, req); yield* reply('写完了'); return; }
    sonnet.editsAllowed = req.editsAllowed;
    sonnet.write = await req.approve({ tool: 'Edit', input: { file_path: join(docs, 'a.md') }, signal: req.signal });
    sonnet.read = await req.approve({ tool: 'Read', input: { file_path: join(docs, 'a.md') }, signal: req.signal });
    yield* reply('只看了一下');
  };
  await h.say(g.id, '@claude-opus-5.5 写文档');
  await opusIn.p;
  await h.say(g.id, '@claude-sonnet-5.5 也看看');
  await h.until(async () => sonnet.read !== undefined);
  release.open();
  await h.idle(g.id);
  assert.equal(sonnet.editsAllowed, false);
  assert.equal(sonnet.write!.allow, false);
  assert.match(sonnet.write!.message!, /正被 claude-opus-5\.5 修改/);
  assert.equal(sonnet.read!.allow, true);
});

test('local changes in main that clash block the merge; the creator is told and a later turn retries', async () => {
  const { repo, wsId } = await repoWorkspace({ 'README.md': 'line\n' });
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  writeFileSync(join(repo, 'README.md'), 'my local edit\n');            // uncommitted, in main
  script = (req, i) => { if (i === 1) write(req, 'README.md', 'agent edit\n'); return reply(i === 1 ? '改了 README' : '再试一次'); };
  await h.say(g.id, '改 README');
  await h.idle(g.id);
  const blocked = (await h.messages(g.id)).find(m => m.body.startsWith('⚠ 无法把 claude-opus-5.5 的改动合并到'));
  assert.ok(blocked, 'blocked notice');
  assert.equal(blocked.mentions.length, 1, 'mentions the creator');
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'my local edit\n', 'local work untouched');
  assert.equal((await h.group(g.id)).worktrees[0].state, 'blocked');

  git(repo, 'checkout', '--', 'README.md');                              // the person drops their edit
  await h.say(g.id, '@claude-opus-5.5 我处理好了，再合并一次');
  await h.idle(g.id);
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'agent edit\n');
  assert.equal((await h.group(g.id)).worktrees[0].state, 'clean');
});

test('a commit made while working on a task is named after the task', async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  script = async function* (req) {
    await callTool(req, 'create_tasks', { tasks: [{ title: '新增导出接口', assignee: 'claude-opus-5.5' }] });
    await callTool(req, 'update_task', { id: 1, status: 'done' });
    write(req, 'export.ts', 'export {}\n');
    yield* reply('@alice 接口加好了');
  };
  await h.say(g.id, '加个导出接口');
  await h.idle(g.id);
  assert.equal(git(repo, 'log', '-1', '--format=%s'), '#1 新增导出接口');
});

test('a turn that fails leaves its changes pending in the worktree, not in main', async () => {
  const { repo, wsId } = await repoWorkspace();
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  script = req => {
    write(req, 'half.txt', 'half done\n');
    return [{ type: 'result', text: '本轮花费达到上限，已停止', isError: true, budgetExceeded: true, costUsd: 0, durationMs: 1 } as AgentEvent];
  };
  await h.say(g.id, '做个大的');
  await h.idle(g.id);
  assert.ok(!existsSync(join(repo, 'half.txt')));
  const wt = (await h.group(g.id)).worktrees[0];
  assert.equal(wt.state, 'pending');
  assert.match(wt.note, /1 个文件的改动还没合并/);
});

test('worktrees made under an earlier root move to the new one, work in progress included', async () => {
  const { FakeAdapter } = await import('../src/agents/fake.ts');
  const { startServer } = await import('./helpers.ts');
  let step: Script = req => { write(req, 'wip.txt', 'wip\n'); return [{ type: 'result', text: '停了', isError: true, budgetExceeded: true, costUsd: 0, durationMs: 1 } as AgentEvent]; };
  const fake = new FakeAdapter((req, i) => step(req, i));
  const adapters = { 'claude-code': fake, codex: fake, acp: fake, api: fake };
  let srv = await startServer({ adapters, worktreeRoot: join(h.srv.dir, 'old-root') });
  let c = srv.client();
  await c.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
  const repo = join(srv.dir, 'moved-repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  const ws = (await c.req('POST', '/api/workspaces', { name: 'mv', dirs: [repo] })).data.workspace;
  const g = (await c.req('POST', '/api/groups', { workspaceId: ws.id, name: 'mv' })).data.group;
  await c.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5' }] });
  const settle = async () => { for (let i = 0; i < 200 && !srv.runner.isQuiet(); i++) await new Promise(r => setTimeout(r, 15)); };
  await c.req('POST', `/api/groups/${g.id}/messages`, { body: '开始' });
  await settle();
  const oldPath = fake.turns[0]!.cwds[0]!;
  assert.ok(oldPath.startsWith(join(h.srv.dir, 'old-root')), oldPath);
  await srv.app.close();
  await new Promise(r => setTimeout(r, 200)); // let pooled connections notice the restart

  srv = await startServer({ adapters, dir: srv.dir, port: srv.port, worktreeRoot: join(h.srv.dir, 'new-root') });
  c = srv.client();
  await c.req('POST', '/api/login', { name: 'alice', password: 'password123' });
  let sawWip = false;
  step = req => { sawWip = existsSync(join(req.cwds[0]!, 'wip.txt')); return reply('继续做完了'); };
  await c.req('POST', `/api/groups/${g.id}/messages`, { body: '继续' });
  await settle();
  const newPath = fake.turns[1]!.cwds[0]!;
  assert.ok(newPath.startsWith(join(h.srv.dir, 'new-root')), newPath);
  assert.ok(sawWip, 'the unfinished change came along');
  assert.ok(!existsSync(oldPath));
  assert.equal(readFileSync(join(repo, 'wip.txt'), 'utf8'), 'wip\n');
  await srv.app.close();
});

test('deleting a group stops its AI, refuses what waits, removes worktrees and keeps the repo intact', async () => {
  const { repo, wsId } = await repoWorkspace({ 'README.md': '# demo\n', '.gitignore': 'node_modules/\n' });
  mkdirSync(join(repo, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  const g = await h.newGroup(['claude-opus-5.5'], wsId);
  // First turn: writes and merges. Second turn: waits on an approval.
  let answer: boolean | undefined;
  script = async function* (req, n) {
    if (n === 1) { write(req, 'kept.txt', 'merged\n'); yield* reply('写好了'); return; }
    yield { type: 'segment' } as AgentEvent;
    answer = (await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal })).allow;
    yield* reply('结束');
  };
  await h.say(g.id, '写 kept.txt');
  await h.idle(g.id);
  const wt = (await h.group(g.id)).worktrees[0];
  assert.ok(existsSync(join(wt.path, 'node_modules')), 'the worktree links node_modules');
  await h.say(g.id, '推送');
  await h.until(async () => (await h.cards(g.id)).some(c => c.meta.approval.state === 'pending'));

  const sock = await h.owner.socket();
  const r = await h.owner.req('DELETE', `/api/groups/${g.id}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.keptBranches, []);
  await sock.waitFor(e => e.type === 'group.deleted' && e.groupId === g.id);
  sock.ws.close();
  assert.equal(answer, false, 'the waiting request was refused');
  assert.equal(await h.group(g.id), undefined);
  assert.equal((await h.owner.req('GET', `/api/groups/${g.id}/messages`)).status, 404);
  assert.ok(!existsSync(wt.path), 'worktree removed');
  assert.equal(git(repo, 'branch', '--list', 'agentchat/*'), '', 'merged branch deleted');
  assert.equal(readFileSync(join(repo, 'kept.txt'), 'utf8'), 'merged\n', 'merged work stays in main');
  assert.ok(existsSync(join(repo, 'node_modules', 'dep', 'index.js')), "the repo's node_modules is untouched");
  assert.ok(h.srv.runner.isQuiet());
});
