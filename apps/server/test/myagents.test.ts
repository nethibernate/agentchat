import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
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

async function bringIn(gid: string, agentId: string, dirs: { path: string; mode?: 'direct' | 'worktree' | 'branch'; access?: 'write' | 'read'; branch?: string }[]) {
  return h.owner.req('POST', `/api/groups/${gid}/my-agents`, { agentId, dirs });
}

const sys = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

test('a group needs no folder or workspace', async () => {
  const g = await collabGroup();
  assert.equal(g.folderId, null);
  assert.equal(g.collabFlow, false);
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

test('a folder defaults to direct editing, and multiple groups may bind it concurrently without locking', async () => {
  const plain = join(h.srv.dir, `plain${++n}`);
  mkdirSync(plain);
  const gA = await collabGroup();
  const gB = await collabGroup();
  const agent = await myAgent('策划AI', [plain]);

  const first = await bringIn(gA.id, agent.id, []);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.dirs[0].mode, 'direct', 'defaults to direct mode');

  script = req => { write(req, 'plan.md', '需求\n'); return reply('写好了'); };
  await h.say(gA.id, '@策划AI 整理需求');
  await h.idle(gA.id);
  assert.equal(readFileSync(join(plain, 'plan.md'), 'utf8'), '需求\n', 'direct folder is written in place');

  // Second group can also bind the exact same folder in direct mode (no 409 lock).
  const second = await bringIn(gB.id, agent.id, []);
  assert.equal(second.status, 200, JSON.stringify(second.data));
  assert.equal(second.data.dirs[0].mode, 'direct');
});

test('a git folder defaults to direct mode and can also opt into worktree or branch per group', async () => {
  const repoDir = repo();
  const gA = await collabGroup();
  const gB = await collabGroup();
  const agent = await myAgent('服务端AI', [repoDir]);
  const first = await bringIn(gA.id, agent.id, [{ path: repoDir, mode: 'direct' }]);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const second = await bringIn(gB.id, agent.id, [{ path: repoDir, mode: 'direct' }]);
  assert.equal(second.status, 200, JSON.stringify(second.data));

  const gC = await collabGroup();
  const third = await bringIn(gC.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/x' }]);
  assert.equal(third.status, 200, JSON.stringify(third.data));
  assert.equal(third.data.dirs[0].mode, 'branch');
});

test('a personal AI can join any group, and the same AI joins a group once', async () => {
  const repoDir = repo();
  const g = await collabGroup();
  const agent = await myAgent('唯一AI', [repoDir]);
  assert.equal((await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/one' }])).status, 200);
  const again = await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/one' }]);
  assert.equal(again.status, 409);

  const inFolder = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'folder-g' + n })).data.group;
  assert.equal((await bringIn(inFolder.id, agent.id, [])).status, 200);
});

test('a folder set to check out only some paths gets a sparse worktree; the main checkout stays whole', async () => {
  const repoDir = repo();
  for (const f of ['Assets/Scripts/a.cs', 'Assets/Art/big.png', 'Library/cache.bin', 'Config/game.json']) {
    mkdirSync(join(repoDir, f, '..'), { recursive: true });
    writeFileSync(join(repoDir, f), f);
  }
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-q', '-m', 'unity');

  const bad = await h.owner.req('POST', '/api/my-agents', { name: '坏路径', defId: 'client-dev', dirs: [{ path: repoDir, sparse: ['../x'] }] });
  assert.equal(bad.status, 400);
  const r = await h.owner.req('POST', '/api/my-agents', {
    name: 'UnityAI', defId: 'client-dev', dirs: [{ path: repoDir, sparse: ['Assets\\Scripts/', 'Config'] }],
  });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.agent.dirs[0].sparse, ['Assets/Scripts', 'Config']);

  const g = await collabGroup();
  const joined = await bringIn(g.id, r.data.agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/sparse' }]);
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  let cwd = '';
  let prompt = '';
  script = req => {
    cwd = req.cwds[0]!;
    prompt = req.systemAppend + '\n' + req.prompt;
    writeFileSync(join(cwd, 'Assets', 'Scripts', 'b.cs'), 'new');
    // Told not to, it still writes outside the folders: that work is kept too.
    mkdirSync(join(cwd, 'Library'));
    writeFileSync(join(cwd, 'Library', 'stray.txt'), 'stray');
    return reply('写好了');
  };
  await h.say(g.id, '@UnityAI 加个脚本');
  await h.idle(g.id);

  assert.ok(existsSync(join(cwd, 'Assets', 'Scripts', 'a.cs')));
  assert.ok(existsSync(join(cwd, 'Config', 'game.json')));
  assert.ok(existsSync(join(cwd, 'README.md')), 'files at the top are always there');
  assert.equal(existsSync(join(cwd, 'Library', 'cache.bin')), false);
  assert.equal(existsSync(join(cwd, 'Assets', 'Art')), false);
  assert.match(prompt, /只检出了 Assets\/Scripts、Config/);
  // The work is merged as usual, and the branch still has every file.
  assert.equal(git(repoDir, 'show', 'feature/sparse:Assets/Scripts/b.cs'), 'new');
  assert.equal(git(repoDir, 'show', 'feature/sparse:Library/stray.txt'), 'stray');
  assert.equal(git(repoDir, 'show', 'feature/sparse:Library/cache.bin'), 'Library/cache.bin');
  assert.ok(existsSync(join(repoDir, 'Library', 'cache.bin')), 'the main checkout is not sparse');
  assert.equal(git(repoDir, 'status', '--porcelain'), '');
});

test('the group branch: its owner switches the main checkout to it, and merges it into develop', async () => {
  const repoDir = repo();
  git(repoDir, 'branch', 'develop');
  const g = await collabGroup();
  const agent = await myAgent('合并AI', [repoDir]);
  assert.equal((await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', base: 'develop', branch: 'feature/m' } as any])).status, 200);
  script = req => { write(req, 'm.txt', 'from the group\n'); return reply('写好了'); };
  await h.say(g.id, '@合并AI 写');
  await h.idle(g.id);

  const list = (await h.owner.req('GET', `/api/groups/${g.id}/branches`)).data.branches;
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].branch, list[0].current, list[0].into, list[0].ahead, list[0].behind], ['feature/m', 'main', 'develop', 1, 0]);
  const memberId = list[0].memberId;

  // Merge while develop is not checked out: the main checkout stays on main, untouched.
  const merged = await h.owner.req('POST', `/api/groups/${g.id}/branches/merge`, { memberId, repo: repoDir });
  assert.equal(merged.status, 200, JSON.stringify(merged.data));
  assert.equal(merged.data.result.ok, true, merged.data.result.note);
  assert.equal(git(repoDir, 'show', 'develop:m.txt'), 'from the group');
  assert.equal(git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  assert.equal(git(repoDir, 'status', '--porcelain'), '');
  assert.equal(merged.data.branches[0].ahead, 0);
  assert.ok((await sys(g.id)).some(b => /合并到了 .* 的 develop/.test(b)));

  // A main checkout with uncommitted changes is not switched.
  writeFileSync(join(repoDir, 'README.md'), '# changed\n');
  const refused = await h.owner.req('POST', `/api/groups/${g.id}/branches/checkout`, { memberId, repo: repoDir });
  assert.equal(refused.data.result.ok, false);
  assert.match(refused.data.result.note, /还没提交/);
  git(repoDir, 'checkout', '--', 'README.md');

  const sw = await h.owner.req('POST', `/api/groups/${g.id}/branches/checkout`, { memberId, repo: repoDir });
  assert.equal(sw.data.result.ok, true, sw.data.result.note);
  assert.equal(git(repoDir, 'rev-parse', '--abbrev-ref', 'HEAD'), 'feature/m');
  assert.equal(readFileSync(join(repoDir, 'm.txt'), 'utf8'), 'from the group\n');

  // The next turn moves the checked-out group branch along with its files.
  script = req => { write(req, 'n.txt', 'next\n'); return reply('又写了'); };
  await h.say(g.id, '@合并AI 再写');
  await h.idle(g.id);
  assert.equal(readFileSync(join(repoDir, 'n.txt'), 'utf8'), 'next\n');

  // Merging into the checked-out branch works through the checkout; a conflict is backed out.
  git(repoDir, 'checkout', '-q', 'develop');
  writeFileSync(join(repoDir, 'n.txt'), 'develop says otherwise\n');
  git(repoDir, 'add', '-A'); git(repoDir, 'commit', '-q', '-m', 'clash');
  const clash = await h.owner.req('POST', `/api/groups/${g.id}/branches/merge`, { memberId, repo: repoDir });
  assert.equal(clash.data.result.ok, false);
  assert.deepEqual(clash.data.result.conflictFiles, ['n.txt']);
  assert.equal(git(repoDir, 'status', '--porcelain'), '', 'nothing left half merged');

  // Someone else's AI: another person in the group may look, not touch.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob' + n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/branches`)).status, 200);
  const other = await bob.req('POST', `/api/groups/${g.id}/branches/checkout`, { memberId, repo: repoDir });
  assert.equal(other.status, 403);
});

test('the cap its owner set counts everything the AI spent in the group, not just one turn', async () => {
  const repoDir = repo();
  const g = await collabGroup();
  // Each fake reply costs $0.01: two turns fit under $0.015, the third does not.
  const r = await h.owner.req('POST', '/api/my-agents', { name: '省钱AI', defId: 'client-dev', dirs: [repoDir], groupBudgetUsd: 0.015 });
  const agent = r.data.agent;
  assert.equal((await bringIn(g.id, agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/cap' }])).status, 200);
  const budgets: number[] = [];
  script = req => { budgets.push(req.budgetUsd ?? Infinity); return reply('ok'); };
  for (const i of [1, 2, 3]) {
    await h.say(g.id, `@省钱AI 第${i}次`);
    await h.idle(g.id);
  }
  assert.equal(budgets.length, 2, 'the third turn does not start');
  assert.ok(Math.abs(budgets[1]! - 0.005) < 1e-9, `the second turn gets what is left, got ${budgets[1]}`);
  const notes = (await sys(g.id)).filter(b => b.includes('达到它的主人设的上限'));
  assert.equal(notes.length, 1);

  // Raising the cap lets it go on.
  assert.equal((await h.owner.req('PUT', `/api/my-agents/${agent.id}`, { name: '省钱AI', defId: 'client-dev', dirs: [repoDir], groupBudgetUsd: 1 })).status, 200);
  await h.say(g.id, '@省钱AI 继续');
  await h.idle(g.id);
  assert.equal(budgets.length, 3);
});

test('deleting a personal AI that is in a group soft-archives it, keeping owner, ceiling, shareDiff and budget intact', async () => {
  const repoDir = repo();
  const g = await collabGroup();
  // Invite bob and pair bob's node so bob owns the personal AI on his own machine.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-arch' + ++n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  // Set group permission to bypass, while bob's AI has ceiling 'readonly', shareDiff false, budget $0.015.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'bypass' })).status, 200);

  let bobScript: Script = () => reply('ok');
  const bobFake = new FakeAdapter((req, i) => bobScript(req, i));
  const pr = await bob.req('POST', '/api/nodes/pairing', { name: 'bob-arch-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-arch-node-'));
  await new NodeAgent({
    adapters: { 'claude-code': bobFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [repoDir], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-arch-host');

  try {
    const created = await bob.req('POST', '/api/my-agents', {
      name: '归档测试AI', defId: 'client-dev', dirs: [repoDir], nodeId, ceiling: 'readonly', shareDiff: false, groupBudgetUsd: 0.015,
    });
    assert.equal(created.status, 200, JSON.stringify(created.data));
    const agentId = created.data.agent.id as string;
    assert.equal((await bob.req('POST', `/api/groups/${g.id}/my-agents`, { agentId, dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/arch' }] })).status, 200);

    // Bob deletes the AI from "我的 AI": it disappears from the list, and bob can reuse the name.
    const del = await bob.req('DELETE', `/api/my-agents/${agentId}`);
    assert.equal(del.status, 200);
    assert.equal(del.data.archived, true);
    assert.equal((await bob.req('GET', '/api/my-agents')).data.agents.some((a: any) => a.id === agentId), false);
    const reused = await bob.req('POST', '/api/my-agents', { name: '归档测试AI', defId: 'client-dev', dirs: [repoDir], nodeId });
    assert.equal(reused.status, 200, 'archived AI frees its name for reuse');

    // The existing instance in the group still keeps bob as owner and enforces readonly ceiling!
    const grp = await h.group(g.id);
    const member = grp.members.find((m: any) => m.name === '归档测试AI');
    assert.equal(member.agentOwnerId, bobId, 'owner stays bob, not Hub creator');
    let editAllowed: boolean | undefined;
    bobScript = async function* (req) {
      editAllowed = (await req.approve({ tool: 'Edit', input: { file_path: join(req.cwds[0]!, 'x.ts') }, signal: req.signal })).allow;
      yield* reply('readonly still holds');
    };
    await h.say(g.id, '@归档测试AI 改文件');
    await h.idle(g.id);
    assert.equal(editAllowed, false, 'readonly ceiling still enforced after delete');

    // Bob can also cleanly remove the archived AI instance from the group (no orphan deadlock).
    const rm = await bob.req('DELETE', `/api/groups/${g.id}/members/${member.id}`);
    assert.equal(rm.status, 200, JSON.stringify(rm.data));
    assert.equal((await h.group(g.id)).members.some((m: any) => m.id === member.id), false);
  } finally {
    ws.close();
  }
});

test('shareDiff=false keeps personal AI diffs private to its owner even on the Hub', async () => {
  const repoDir = repo();
  const g = await collabGroup();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-diff' + ++n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);

  const created = await h.owner.req('POST', '/api/my-agents', { name: '私密AI', defId: 'client-dev', dirs: [repoDir], shareDiff: false });
  assert.equal((await bringIn(g.id, created.data.agent.id, [{ path: repoDir, mode: 'branch', branch: 'feature/priv' }])).status, 200);
  script = req => { write(req, 'secret.txt', 'top secret\n'); return reply('done'); };
  await h.say(g.id, '@私密AI 写');
  await h.idle(g.id);

  const mergeMsg = (await h.messages(g.id)).find((m: any) => m.meta?.merge);
  assert.ok(mergeMsg);
  // Owner can view their own AI's diff; bob gets 403.
  const own = await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`);
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.match(own.data.diff, /top secret/);
  const other = await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`);
  assert.equal(other.status, 403);
  assert.match(other.data.error, /没有开启/);

  // Turning shareDiff on lets bob view it.
  assert.equal((await h.owner.req('PUT', `/api/my-agents/${created.data.agent.id}`, {
    name: '私密AI', defId: 'client-dev', dirs: [repoDir], shareDiff: true,
  })).status, 200);
  const shared = await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`);
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.match(shared.data.diff, /top secret/);
});

test('removing the group owner clears ownerId and expires pending member approval cards', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5']);
  const opus = g.member('claude-opus-5.5');
  assert.equal((await h.group(g.id)).ownerId, opus.id);

  // Approve-mode invite creates a lingering kind:'member' approval card after opus finishes its turn.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { ownerInvite: 'approve' })).status, 200);
  h.setScript(async function* (req) {
    const invite = req.tools.find(t => t.name === 'invite_member')!;
    await invite.run({ member: 'client-dev', reason: '需要客户端' });
    yield* reply('已申请拉入');
  });
  await h.say(g.id, '@claude-opus-5.5 拉个客户端');
  await h.idle(g.id);
  const pendingBefore = (await h.group(g.id)).approvals.filter((a: any) => a.state === 'pending' && a.kind === 'member');
  assert.equal(pendingBefore.length, 1);

  // Removing opus expires its pending member card and clears ownerId (owner is optional).
  const rm = await h.owner.req('DELETE', `/api/groups/${g.id}/members/${opus.id}`);
  assert.equal(rm.status, 200, JSON.stringify(rm.data));
  const after = await h.group(g.id);
  assert.equal(after.ownerId, null, 'owner cleared without forced auto-promotion');
  assert.equal(after.approvals.filter((a: any) => a.state === 'pending').length, 0, 'member approval card expired');
});

test('group-level admin: regular members can create and manage groups without Hub-owner escalation', async () => {
  const mkUser = async (name: string) => {
    const { code } = (await h.owner.req('POST', '/api/invites')).data;
    const c = h.srv.client();
    const r = await c.req('POST', `/api/invites/${code}/redeem`, { name, password: 'password123' });
    assert.equal(r.status, 200);
    return { c, id: r.data.user.id as string };
  };
  const bob = await mkUser('bob-admin' + ++n);
  const carol = await mkUser('carol-peer' + ++n);

  // Regular member cannot bind Hub-local dirs to a Hub AI, nor open a group in 'bypass'.
  const hubDirDenied = await bob.c.req('POST', '/api/groups', { name: 'nope', owner: { def: 'captain', dirs: [h.srv.plain] } });
  assert.equal(hubDirDenied.status, 403);
  const bypassCreate = await bob.c.req('POST', '/api/groups', { name: 'bypass-nope', permission: 'bypass' });
  assert.equal(bypassCreate.status, 403);

  // Regular member CAN create a collaboration group (even with starterDocs: false) and becomes its group admin.
  const created = await bob.c.req('POST', '/api/groups', { name: 'bob自建协作群', starterDocs: false });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;
  assert.equal(created.data.group.createdBy, bob.id);

  // Bob can invite human colleague carol, adjust budget/permission/listen, and view audit.
  assert.equal((await bob.c.req('POST', `/api/groups/${gid}/members`, { userIds: [carol.id] })).status, 200);
  assert.equal((await bob.c.req('PATCH', `/api/groups/${gid}`, { budgetUsd: 50, permission: 'full', listen: false })).status, 200);
  assert.equal((await bob.c.req('GET', `/api/groups/${gid}/audit`)).status, 200);

  // Bob CANNOT escalate to 'bypass', remove budget cap (0), add Hub bare AI models, or change ownerInvite/ownerCreate.
  assert.equal((await bob.c.req('PATCH', `/api/groups/${gid}`, { permission: 'bypass' })).status, 403);
  assert.equal((await bob.c.req('PATCH', `/api/groups/${gid}`, { budgetUsd: 0 })).status, 403);
  assert.equal((await bob.c.req('POST', `/api/groups/${gid}/members`, { agents: [{ id: 'claude-opus-5.5' }] })).status, 403);
  assert.equal((await bob.c.req('PATCH', `/api/groups/${gid}`, { ownerInvite: 'allow' })).status, 403);

  // Non-admin member carol cannot change budget/permission, invite others, view audit, or delete bob's group.
  assert.equal((await carol.c.req('PATCH', `/api/groups/${gid}`, { budgetUsd: 1 })).status, 403);
  assert.equal((await carol.c.req('GET', `/api/groups/${gid}/audit`)).status, 403);
  assert.equal((await carol.c.req('DELETE', `/api/groups/${gid}`)).status, 403);

  // Carol sets a personal def as collab group owner: even though group permission is 'full',
  // a Hub-hosted def role brought in by a non-owner is clamped to 'readonly' on the Hub host.
  const carolDef = ['---', 'name: Carol群主', 'model: claude-opus-5.5', '---', '统筹'].join('\n');
  assert.equal((await carol.c.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'carol-cap', content: carolDef })).status, 200);
  const setOwner = await carol.c.req('POST', `/api/groups/${gid}/owner`, { def: 'carol-cap' });
  assert.equal(setOwner.status, 200, JSON.stringify(setOwner.data));
  let shellAllowed: boolean | undefined;
  let seenCwd = '';
  h.setScript(async function* (req) {
    seenCwd = req.cwds[0] ?? '';
    shellAllowed = (await req.approve({ tool: 'Bash', input: { command: 'rm -rf /tmp/x' }, signal: req.signal })).allow;
    yield* reply('blocked');
  });
  await carol.c.req('POST', `/api/groups/${gid}/messages`, { body: '@Carol群主 删掉' });
  await h.until(async () => {
    const gr = (await bob.c.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
    return gr?.members.every((m: any) => m.state === 'idle') && h.srv.runner.isQuiet() && shellAllowed !== undefined ? gr : undefined;
  });
  assert.equal(shellAllowed, false, 'non-owner Hub-hosted def is clamped to readonly even in full group');
  assert.ok(seenCwd.includes('group-docs') && seenCwd !== process.cwd(), `empty collab group must isolate cwd from process.cwd(), got ${seenCwd}`);

  // Even after Carol clears owner first, she can still remove the def AI she added (addedBy persists).
  assert.equal((await carol.c.req('DELETE', `/api/groups/${gid}/owner`)).status, 200);
  assert.equal((await carol.c.req('DELETE', `/api/groups/${gid}/members/${setOwner.data.memberId}`)).status, 200);

  // Bob (group admin) can delete the collaboration group he created.
  assert.equal((await bob.c.req('DELETE', `/api/groups/${gid}`)).status, 200);
});
