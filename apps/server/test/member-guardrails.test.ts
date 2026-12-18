import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import WebSocket from 'ws';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { openDb } from '../src/db.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { agentHarness } from './harness.ts';

// AI members join groups directly from the role library (with per-group dirs,
// optional branch/worktree mode, and computer-node default guardrails that can
// be overridden on join or later in member settings).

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

async function newGroup(name = 'g' + ++n) {
  const r = await h.owner.req('POST', '/api/groups', { name });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.group as any;
}

type DirSpec = string | { path: string; mode?: 'direct' | 'worktree' | 'branch'; access?: 'write' | 'read'; base?: string; branch?: string; sparse?: string[] };
async function addRole(
  gid: string,
  opts: { name?: string; def?: string; dirs?: DirSpec[]; ceiling?: 'readonly' | 'default' | 'full' | 'bypass' | null; shareDiff?: boolean; groupBudgetUsd?: number; nodeId?: string },
  client = h.owner,
) {
  return client.req('POST', `/api/groups/${gid}/members`, {
    agents: [{ def: opts.def ?? 'client-dev', ...opts }],
  });
}

const sys = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

test('a group needs no folder or workspace', async () => {
  const g = await newGroup();
  assert.equal(g.folderId, null);
  assert.equal(g.collabFlow, false);
});

test('one role in two groups works on feature/a and feature/b; the main checkout never moves', async () => {
  const repoDir = repo();
  const mainHead = git(repoDir, 'rev-parse', 'HEAD');
  const gA = await newGroup();
  const gB = await newGroup();

  assert.equal((await addRole(gA.id, { name: '客户端AI', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/a' }] })).status, 200);
  assert.equal((await addRole(gB.id, { name: '客户端AI', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/b' }] })).status, 200);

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
  const gA = await newGroup();
  const gB = await newGroup();

  const first = await addRole(gA.id, { name: '策划AI', dirs: [plain] });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const memA = first.data.group.members.find((m: any) => m.name === '策划AI');
  assert.equal(memA.dirs[0].mode, 'direct', 'defaults to direct mode');

  script = req => { write(req, 'plan.md', '需求\n'); return reply('写好了'); };
  await h.say(gA.id, '@策划AI 整理需求');
  await h.idle(gA.id);
  assert.equal(readFileSync(join(plain, 'plan.md'), 'utf8'), '需求\n', 'direct folder is written in place');

  // Second group can also bind the exact same folder in direct mode (no 409 lock).
  const second = await addRole(gB.id, { name: '策划AI', dirs: [plain] });
  assert.equal(second.status, 200, JSON.stringify(second.data));
  const memB = second.data.group.members.find((m: any) => m.name === '策划AI');
  assert.equal(memB.dirs[0].mode, 'direct');
});

test('a git folder defaults to direct mode and can also opt into worktree or branch per group', async () => {
  const repoDir = repo();
  const gA = await newGroup();
  const gB = await newGroup();
  const first = await addRole(gA.id, { name: '服务端AI', dirs: [{ path: repoDir, mode: 'direct' }] });
  assert.equal(first.status, 200, JSON.stringify(first.data));
  const second = await addRole(gB.id, { name: '服务端AI', dirs: [{ path: repoDir, mode: 'direct' }] });
  assert.equal(second.status, 200, JSON.stringify(second.data));

  const gC = await newGroup();
  const third = await addRole(gC.id, { name: '服务端AI', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/x' }] });
  assert.equal(third.status, 200, JSON.stringify(third.data));
  const memC = third.data.group.members.find((m: any) => m.name === '服务端AI');
  assert.equal(memC.dirs[0].mode, 'branch');
});

test('duplicate custom AI name in one group is rejected with 409, while other groups allow reuse', async () => {
  const repoDir = repo();
  const g = await newGroup();
  assert.equal((await addRole(g.id, { name: '唯一AI', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/one' }] })).status, 200);
  const again = await addRole(g.id, { name: '唯一AI', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/one' }] });
  assert.equal(again.status, 409);

  // Giving a distinct custom name lets the same role join the same group twice.
  const renamed = await addRole(g.id, { name: '唯一AI-2', dirs: [{ path: repoDir, mode: 'direct' }] });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.data));

  const inFolder = (await h.owner.req('POST', '/api/groups', { folderId: h.folderId, name: 'folder-g' + ++n })).data.group;
  assert.equal((await addRole(inFolder.id, { name: '唯一AI', dirs: [repoDir] })).status, 200);
});

test('a folder set to check out only some paths gets a sparse worktree; the main checkout stays whole', async () => {
  const repoDir = repo();
  for (const f of ['Assets/Scripts/a.cs', 'Assets/Art/big.png', 'Library/cache.bin', 'Config/game.json']) {
    mkdirSync(join(repoDir, f, '..'), { recursive: true });
    writeFileSync(join(repoDir, f), f);
  }
  git(repoDir, 'add', '-A');
  git(repoDir, 'commit', '-q', '-m', 'unity');

  const g = await newGroup();
  const bad = await addRole(g.id, { name: '坏路径', dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/bad', sparse: ['../x'] }] });
  assert.equal(bad.status, 400);

  const joined = await addRole(g.id, {
    name: 'UnityAI',
    dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/sparse', sparse: ['Assets\\Scripts/', 'Config'] }],
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  const unity = joined.data.group.members.find((m: any) => m.name === 'UnityAI');
  assert.deepEqual(unity.dirs[0].sparse, ['Assets/Scripts', 'Config']);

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
  const g = await newGroup();
  assert.equal((await addRole(g.id, { name: '合并AI', dirs: [{ path: repoDir, mode: 'branch', base: 'develop', branch: 'feature/m' }] })).status, 200);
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
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob' + ++n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/branches`)).status, 200);
  const other = await bob.req('POST', `/api/groups/${g.id}/branches/checkout`, { memberId, repo: repoDir });
  assert.equal(other.status, 403);
});

test('the cap its owner set counts everything the AI spent in the group, not just one turn', async () => {
  const repoDir = repo();
  const g = await newGroup();
  // Each fake reply costs $0.01: two turns fit under $0.015, the third does not.
  const joined = await addRole(g.id, {
    name: '省钱AI',
    dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/cap' }],
    groupBudgetUsd: 0.015,
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  const memberId = joined.data.memberIds[0] as string;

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

  // Raising the cap via member settings lets it go on.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${memberId}`, { groupBudgetUsd: 1 })).status, 200);
  await h.say(g.id, '@省钱AI 继续');
  await h.idle(g.id);
  assert.equal(budgets.length, 3);
});

test('node default guardrails are inherited on join, overridable per join, editable in member settings, and recent dirs are scoped per computer', async () => {
  const repoDir = repo();
  const hubDir = repo();
  const g = await newGroup();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-guard' + ++n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'bypass' })).status, 200);

  let bobScript: Script = () => reply('ok');
  const bobFake = new FakeAdapter((req, i) => bobScript(req, i));
  const pr = await bob.req('POST', '/api/nodes/pairing', { name: 'bob-guard-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-guard-node-'));
  await new NodeAgent({
    adapters: { 'claude-code': bobFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [repoDir], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-guard-host');

  try {
    // 1. Bob sets default guardrails on his computer node via PATCH /api/nodes/:id.
    const patchedNode = await bob.req('PATCH', `/api/nodes/${nodeId}`, {
      name: 'Bob主力本', ceiling: 'readonly', shareDiff: false, groupBudgetUsd: 0.015,
    });
    assert.equal(patchedNode.status, 200, JSON.stringify(patchedNode.data));
    assert.equal(patchedNode.data.node.name, 'Bob主力本');
    assert.equal(patchedNode.data.node.ceiling, 'readonly');
    assert.equal(patchedNode.data.node.shareDiff, false);
    assert.equal(patchedNode.data.node.groupBudgetUsd, 0.015);
    // Another user (even Hub owner) cannot modify Bob's computer defaults.
    assert.equal((await h.owner.req('PATCH', `/api/nodes/${nodeId}`, { ceiling: 'bypass' })).status, 404);

    // 2. Pulling an AI on that computer WITHOUT explicit guardrails inherits the computer's defaults!
    const inherited = await addRole(g.id, {
      name: '继承默认AI', nodeId, dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/inh' }],
    }, bob);
    assert.equal(inherited.status, 200, JSON.stringify(inherited.data));
    const inhId = inherited.data.memberIds[0] as string;
    const inhMember = inherited.data.group.members.find((m: any) => m.id === inhId);
    assert.equal(inhMember.agentOwnerId, bobId);
    assert.equal(inhMember.ceiling, 'readonly');
    assert.equal(inhMember.shareDiff, false);
    assert.equal(inhMember.groupBudgetUsd, 0.015);

    // Despite group permission = 'bypass', inherited readonly ceiling blocks Edit.
    let editAllowed: boolean | undefined;
    bobScript = async function* (req) {
      editAllowed = (await req.approve({ tool: 'Edit', input: { file_path: join(req.cwds[0]!, 'x.ts') }, signal: req.signal })).allow;
      yield* reply('readonly holds');
    };
    await h.say(g.id, '@继承默认AI 改文件');
    await h.idle(g.id);
    assert.equal(editAllowed, false, 'inherited readonly ceiling enforced');

    // 3. Per-computer recent_dirs: Bob's node dir shows up under ?nodeId=nodeId, NOT under local Hub (empty nodeId).
    await addRole(g.id, { name: '本地对比AI', dirs: [hubDir] }, h.owner);
    const bobNodeDirs = (await bob.req('GET', `/api/recent-dirs?nodeId=${nodeId}`)).data.dirs as { path: string }[];
    const bobLocalDirs = (await bob.req('GET', '/api/recent-dirs')).data.dirs as { path: string }[];
    assert.ok(bobNodeDirs.some(d => d.path === repoDir), 'node recent dirs recorded');
    assert.equal(bobLocalDirs.some(d => d.path === repoDir), false, 'node dir does not leak into local recent dirs');
    // Alice cannot query Bob's node recent dirs.
    assert.equal((await h.owner.req('GET', `/api/recent-dirs?nodeId=${nodeId}`)).status, 404);

    // 4. Overriding guardrails on join applies only to that member, leaving node defaults untouched.
    //    Sending ceiling: null for a remote node falls back to node default instead of unbounded null.
    const nullCeil = await addRole(g.id, {
      name: '空上限兜底AI', nodeId, ceiling: null, dirs: [{ path: repoDir, mode: 'direct' }],
    }, bob);
    assert.equal(nullCeil.status, 200, JSON.stringify(nullCeil.data));
    assert.equal(nullCeil.data.group.members.find((m: any) => m.id === nullCeil.data.memberIds[0]).ceiling, 'readonly');

    const overridden = await addRole(g.id, {
      name: '覆盖默认AI', nodeId, ceiling: 'full', shareDiff: true, groupBudgetUsd: 5, dirs: [{ path: repoDir, mode: 'direct' }],
    }, bob);
    assert.equal(overridden.status, 200, JSON.stringify(overridden.data));
    const ovMember = overridden.data.group.members.find((m: any) => m.id === overridden.data.memberIds[0]);
    assert.equal(ovMember.ceiling, 'full');
    assert.equal(ovMember.shareDiff, true);
    assert.equal(ovMember.groupBudgetUsd, 5);
    const nodeAfter = (await bob.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === nodeId);
    assert.equal(nodeAfter.ceiling, 'readonly', 'node default unchanged');
    // Renaming an online node syncs the live connection name in GET /api/defs.
    const bobDefs = await bob.req('GET', `/api/defs?nodeId=${nodeId}`);
    assert.ok(bobDefs.data.locations.some((l: any) => l.nodeName === 'Bob主力本'), JSON.stringify(bobDefs.data.locations));

    // 5. Only the AI's owner (Bob) can change its guardrails in member settings; Hub owner Alice gets 403.
    //    Remote node AI cannot clear ceiling back to null (400).
    assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${inhId}`, { ceiling: 'full' })).status, 403);
    assert.equal((await bob.req('PATCH', `/api/groups/${g.id}/members/${inhId}`, { ceiling: null })).status, 400);
    const updated = await bob.req('PATCH', `/api/groups/${g.id}/members/${inhId}`, { ceiling: 'full', shareDiff: true, groupBudgetUsd: 2 });
    assert.equal(updated.status, 200, JSON.stringify(updated.data));
    const inhAfter = updated.data.group.members.find((m: any) => m.id === inhId);
    assert.deepEqual([inhAfter.ceiling, inhAfter.shareDiff, inhAfter.groupBudgetUsd], ['full', true, 2]);

    // 6. Bob can cleanly remove his AI from the group.
    const rm = await bob.req('DELETE', `/api/groups/${g.id}/members/${inhId}`);
    assert.equal(rm.status, 200, JSON.stringify(rm.data));
    assert.equal((await h.group(g.id)).members.some((m: any) => m.id === inhId), false);
  } finally {
    ws.close();
  }
});

test('shareDiff=false keeps an AI member diff private to its owner even on the Hub', async () => {
  const repoDir = repo();
  const g = await newGroup();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-diff' + ++n, password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);

  const joined = await addRole(g.id, {
    name: '私密AI',
    dirs: [{ path: repoDir, mode: 'branch', branch: 'feature/priv' }],
    shareDiff: false,
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));
  const memberId = joined.data.memberIds[0] as string;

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

  // Turning shareDiff on via member settings lets bob view it.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${memberId}`, { shareDiff: true })).status, 200);
  const shared = await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`);
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.match(shared.data.diff, /top secret/);

  // Fail closed (410) once the authoring AI is removed, even if another AI still binds the same repo!
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${memberId}`, { shareDiff: false })).status, 200);
  assert.equal((await addRole(g.id, { name: '留守AI', dirs: [repoDir] })).status, 200);
  assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/members/${memberId}`)).status, 200);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`)).status, 410);
  assert.equal((await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.txt`)).status, 410);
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

  // Carol cannot raise the Hub-hosted def owner's budget (403); Hub owner Alice CAN cap it once in the group!
  assert.equal((await carol.c.req('PATCH', `/api/groups/${gid}/members/${setOwner.data.memberId}`, { groupBudgetUsd: 10000 })).status, 403);
  const aliceId = (await h.owner.req('GET', '/api/me')).data.user.id as string;
  assert.equal((await bob.c.req('POST', `/api/groups/${gid}/members`, { userIds: [aliceId] })).status, 200);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${gid}/members/${setOwner.data.memberId}`, { groupBudgetUsd: 2 })).status, 200);

  // Even after Carol clears owner first, she can still remove the def AI she added (addedBy persists).
  assert.equal((await carol.c.req('DELETE', `/api/groups/${gid}/owner`)).status, 200);
  assert.equal((await carol.c.req('DELETE', `/api/groups/${gid}/members/${setOwner.data.memberId}`)).status, 200);

  // Bob (group admin) can delete the collaboration group he created.
  assert.equal((await bob.c.req('DELETE', `/api/groups/${gid}`)).status, 200);
});

test('name collisions (humans, unnamed duplicate roles, same-batch) return 409 cleanly, and custom-named bare models keep effort support', async () => {
  // 1. POST /api/groups: owner + agent with the same role name returns 409 (not SQLite 500).
  const clashCreate = await h.owner.req('POST', '/api/groups', {
    name: 'clash-create',
    owner: { def: 'client-dev' },
    agents: [{ def: 'client-dev' }],
  });
  assert.equal(clashCreate.status, 409);

  const g = await newGroup();
  // 2. POST /api/groups/:id/owner colliding with an existing human member ('alice') returns 409 (not 500).
  const humanClash = await h.owner.req('POST', `/api/groups/${g.id}/owner`, { def: 'client-dev', name: 'alice' });
  assert.equal(humanClash.status, 409);

  // 3. POST /api/groups/:id/members: duplicate unnamed role in same batch or against existing member returns 409.
  const batchClash = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    agents: [{ def: 'client-dev' }, { def: 'client-dev' }],
  });
  assert.equal(batchClash.status, 409);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'client-dev' }] })).status, 200);
  const existingUnnamed = await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'client-dev' }] });
  assert.equal(existingUnnamed.status, 409);

  // 4. Bare model with custom display name can still adjust effort via model lookup fallback.
  const bare = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    agents: [{ id: 'claude-opus-5.5', name: '主力编码' }],
  });
  assert.equal(bare.status, 200, JSON.stringify(bare.data));
  const bareId = bare.data.memberIds[0] as string;
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${bareId}`, { effort: 'low' })).status, 200);

  // 5. Reverse collision: inviting a human whose username matches an existing custom-named AI returns 409 (not 500).
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const dupUser = h.srv.client();
  const dupUid = (await dupUser.req('POST', `/api/invites/${code}/redeem`, { name: '主力编码', password: 'password123' })).data.user.id;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [dupUid] })).status, 409);
});

test('migration v29 → v30 migrates my_agents & def_snapshot guardrails onto members, backfills recent_dirs per node, and drops my_agents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agentchat-mig-v30-'));
  const dbPath = join(dir, 'agentchat.db');
  // Seed a v29 database with legacy my_agents, members.my_agent_id, helper def_snapshot guardrails, member_dirs, and 2-col recent_dirs.
  const raw = new DatabaseSync(dbPath);
  raw.exec(`
    PRAGMA foreign_keys = OFF;
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, role TEXT NOT NULL, password_hash TEXT, created_at INTEGER NOT NULL, disabled_at INTEGER, last_seen_at INTEGER, theme TEXT, color_mode TEXT NOT NULL DEFAULT 'system');
    CREATE TABLE group_folders (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE nodes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, last_seen_at INTEGER, created_at INTEGER NOT NULL, deleted_at INTEGER);
    CREATE TABLE my_agents (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, def_id TEXT NOT NULL, dirs TEXT NOT NULL DEFAULT '[]', ceiling TEXT NOT NULL DEFAULT 'default', share_diff INTEGER NOT NULL DEFAULT 0, group_budget_usd REAL NOT NULL DEFAULT 5, avatar TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL, archived_at INTEGER, UNIQUE (user_id, name));
    CREATE TABLE groups (id TEXT PRIMARY KEY, folder_id TEXT REFERENCES group_folders(id) ON DELETE SET NULL, name TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'idle', created_at INTEGER NOT NULL, agent_rounds INTEGER NOT NULL DEFAULT 0, owner_member_id TEXT, budget_usd REAL NOT NULL DEFAULT 20, spent_usd REAL NOT NULL DEFAULT 0, permission TEXT NOT NULL DEFAULT 'default', owner_invite TEXT NOT NULL DEFAULT 'allow', owner_create TEXT NOT NULL DEFAULT 'approve', listen INTEGER NOT NULL DEFAULT 1, unlisted_spent_usd REAL NOT NULL DEFAULT 0, turn_budget_usd REAL NOT NULL DEFAULT 5, goal TEXT NOT NULL DEFAULT '', collab_flow INTEGER NOT NULL DEFAULT 0, feature_branch TEXT NOT NULL DEFAULT '', owner_by TEXT REFERENCES users(id) ON DELETE SET NULL, phase INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES users(id) ON DELETE SET NULL);
    CREATE TABLE members (id TEXT PRIMARY KEY, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, kind TEXT NOT NULL, user_id TEXT REFERENCES users(id) ON DELETE CASCADE, name TEXT NOT NULL, last_read_id INTEGER NOT NULL DEFAULT 0, model TEXT, effort TEXT, session_id TEXT, state TEXT NOT NULL DEFAULT 'idle', last_seen_id INTEGER NOT NULL DEFAULT 0, runtime TEXT, def_id TEXT, def_snapshot TEXT, effort_set INTEGER NOT NULL DEFAULT 0, context TEXT, tools_rev INTEGER NOT NULL DEFAULT 0, duty TEXT NOT NULL DEFAULT '', avatar TEXT NOT NULL DEFAULT '', my_agent_id TEXT REFERENCES my_agents(id) ON DELETE SET NULL, spent_usd REAL NOT NULL DEFAULT 0, node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL, added_by TEXT REFERENCES users(id) ON DELETE SET NULL, UNIQUE (group_id, name));
    CREATE TABLE member_dirs (member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE, group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE, position INTEGER NOT NULL, path TEXT NOT NULL, is_git_repo INTEGER NOT NULL, mode TEXT NOT NULL DEFAULT 'direct', base TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', sparse TEXT NOT NULL DEFAULT '[]', access TEXT NOT NULL DEFAULT 'write', PRIMARY KEY (member_id, position));
    CREATE TABLE recent_dirs (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, path TEXT NOT NULL, is_git_repo INTEGER NOT NULL, last_used_at INTEGER NOT NULL, PRIMARY KEY (user_id, path));
    INSERT INTO users (id, name, role, created_at) VALUES ('u1', 'alice', 'owner', 1), ('u2', 'bob', 'member', 2);
    INSERT INTO nodes (id, user_id, name, token_hash, created_at) VALUES ('n1', 'u2', 'bob-pc', 'tok1', 2);
    INSERT INTO my_agents (id, user_id, name, def_id, dirs, ceiling, share_diff, group_budget_usd, created_at, node_id)
      VALUES ('ma1', 'u2', '旧个人AI', 'server', '[{"path":"/bob/repo-a","isGitRepo":true},"/bob/plain-b"]', 'readonly', 0, 3.5, 3, 'n1'),
             ('ma-bad', 'u2', '脏JSON', 'server', 'not-valid-json', 'default', 0, 5, 3, 'n1');
    INSERT INTO groups (id, name, created_at, created_by) VALUES ('g1', 'legacy', 4, 'u1');
    INSERT INTO members (id, group_id, kind, name, model, runtime, my_agent_id) VALUES ('m1', 'g1', 'agent', '旧个人AI', 'claude-opus-5.5', 'claude-code', 'ma1');
    INSERT INTO members (id, group_id, kind, name, model, runtime, node_id, added_by, def_snapshot)
      VALUES ('m2', 'g1', 'agent', '派生子AI', 'claude-opus-5.5', 'claude-code', 'n1', 'u2', '{"ceiling":"default","shareDiff":false,"groupBudgetUsd":2.5}');
    INSERT INTO members (id, group_id, kind, name, model, runtime, node_id, added_by)
      VALUES ('m3', 'g1', 'agent', '历史孤儿AI', 'claude-opus-5.5', 'claude-code', 'ghost-node', 'ghost-user');
    INSERT INTO member_dirs (member_id, group_id, position, path, is_git_repo) VALUES ('m1', 'g1', 0, '/bob/in-group', 1);
    INSERT INTO recent_dirs (user_id, path, is_git_repo, last_used_at) VALUES ('u1', '/work/repo', 1, 10);
    PRAGMA user_version = 29;
  `);
  raw.close();

  const migrated = openDb(dbPath);
  try {
    const tables = (migrated.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name);
    assert.ok(!tables.includes('my_agents'), 'my_agents table dropped');
    const mem1 = migrated.prepare('SELECT node_id, added_by, ceiling, share_diff, group_budget_usd FROM members WHERE id = ?').get('m1') as any;
    assert.deepEqual(
      { node_id: mem1.node_id, added_by: mem1.added_by, ceiling: mem1.ceiling, share_diff: mem1.share_diff, group_budget_usd: mem1.group_budget_usd },
      { node_id: 'n1', added_by: 'u2', ceiling: 'readonly', share_diff: 0, group_budget_usd: 3.5 },
    );
    const mem2 = migrated.prepare('SELECT node_id, added_by, ceiling, share_diff, group_budget_usd FROM members WHERE id = ?').get('m2') as any;
    assert.deepEqual(
      { node_id: mem2.node_id, added_by: mem2.added_by, ceiling: mem2.ceiling, share_diff: mem2.share_diff, group_budget_usd: mem2.group_budget_usd },
      { node_id: 'n1', added_by: 'u2', ceiling: 'default', share_diff: 0, group_budget_usd: 2.5 },
    );
    const mem3 = migrated.prepare('SELECT node_id, added_by FROM members WHERE id = ?').get('m3') as any;
    assert.deepEqual({ node_id: mem3.node_id, added_by: mem3.added_by }, { node_id: null, added_by: null });
    const node = migrated.prepare('SELECT ceiling, share_diff, group_budget_usd FROM nodes WHERE id = ?').get('n1') as any;
    assert.deepEqual(
      { ceiling: node.ceiling, share_diff: node.share_diff, group_budget_usd: node.group_budget_usd },
      { ceiling: 'default', share_diff: 0, group_budget_usd: 5 },
    );
    const rd = (migrated.prepare('SELECT user_id, node_id, path FROM recent_dirs ORDER BY user_id, node_id, path').all() as any[])
      .map(r => ({ user_id: r.user_id, node_id: r.node_id, path: r.path }));
    assert.deepEqual(rd, [
      { user_id: 'u1', node_id: '', path: '/work/repo' },
      { user_id: 'u2', node_id: 'n1', path: '/bob/in-group' },
      { user_id: 'u2', node_id: 'n1', path: '/bob/plain-b' },
      { user_id: 'u2', node_id: 'n1', path: '/bob/repo-a' },
    ]);
  } finally {
    migrated.close();
  }
});
