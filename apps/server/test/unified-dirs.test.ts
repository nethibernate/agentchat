import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, callTool, reply, type Script } from '../src/agents/fake.ts';
import type { AgentEvent } from '../src/agents/adapter.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { openDb } from '../src/db.ts';
import { agentHarness } from './harness.ts';

// Unified groups + group folders + per-AI directory binding (direct / worktree / branch / read-only ref)
// + sole-AI auto-response + built-in specialist presets + owner dir & node inheritance.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

let seq = 0;
function makeDir(prefix = 'dir') {
  const d = join(h.srv.dir, `${prefix}-${++seq}`);
  mkdirSync(d, { recursive: true });
  return d;
}

function makeGitRepo(prefix = 'repo') {
  const d = makeDir(prefix);
  execFileSync('git', ['init', '-b', 'main'], { cwd: d, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: d, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 't'], { cwd: d, stdio: 'ignore' });
  writeFileSync(join(d, 'README.md'), 'init\n');
  execFileSync('git', ['add', '.'], { cwd: d, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: d, stdio: 'ignore' });
  return d;
}

async function addUser(name: string) {
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const c = h.srv.client();
  const r = await c.req('POST', `/api/invites/${code}/redeem`, { name, password: 'password123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { client: c, userId: r.data.user.id as string };
}

test('direct mode is default: edits land directly in the repo with no worktree, auto-commit, or cross-group lock', async () => {
  const repo = makeGitRepo('direct-shared');
  // Two separate groups bind the exact same git repo without specifying mode (defaults to 'direct').
  const g1 = await h.newGroup(['claude-opus-5.5'], [{ path: repo }]);
  const g2 = await h.newGroup(['claude-sonnet-5.5'], [{ path: repo }]);

  const m1 = (await h.group(g1.id)).members.find((m: any) => m.name === 'claude-opus-5.5');
  assert.equal(m1.dirs[0].mode, 'direct');
  assert.equal(m1.dirs[0].access, 'write');

  // Group 1 writes directly to the real repo folder.
  script = req => {
    assert.equal(req.cwds[0], repo, 'runs directly in the real repo, not a worktree');
    writeFileSync(join(req.cwds[0]!, 'from-g1.txt'), 'hello from g1\n');
    return reply('g1 done');
  };
  await h.say(g1.id, '@claude-opus-5.5 写文件');
  await h.idle(g1.id);
  assert.ok(existsSync(join(repo, 'from-g1.txt')));
  const status1 = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' });
  assert.match(status1, /\?\? from-g1\.txt/, 'direct mode leaves working tree edits uncommitted');
  assert.ok(!(await h.messages(g1.id)).some(m => m.meta?.merge), 'no auto-commit merge card in direct mode');

  // Group 2 binds and edits the exact same repo freely with no 409 exclusive lock.
  script = req => {
    assert.equal(req.cwds[0], repo);
    writeFileSync(join(req.cwds[0]!, 'from-g2.txt'), 'hello from g2\n');
    return reply('g2 done');
  };
  await h.say(g2.id, '@claude-sonnet-5.5 也写一个');
  await h.idle(g2.id);
  assert.ok(existsSync(join(repo, 'from-g1.txt')) && existsSync(join(repo, 'from-g2.txt')));
});

test('read-only reference dirs allow reads and hard-deny writes even in bypass tier', async () => {
  const workRepo = makeGitRepo('work-repo');
  const refRepo = makeGitRepo('ref-proto');
  writeFileSync(join(refRepo, 'login.proto'), 'message Login {}\n');

  const created = await h.owner.req('POST', '/api/groups', {
    name: 'ref-test',
    permission: 'bypass',
    agents: [{
      id: 'claude-opus-5.5',
      dirs: [
        { path: workRepo, mode: 'direct', access: 'write' },
        { path: refRepo, access: 'read' },
      ],
    }],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;

  let seenCwds: string[] = [];
  let seenFullAccess: boolean | undefined;
  let readRef: { allow: boolean; message?: string } | undefined;
  let editRef: { allow: boolean; message?: string } | undefined;
  let writeRef: { allow: boolean; message?: string } | undefined;
  let writeWork: { allow: boolean; message?: string } | undefined;

  script = async function* (req) {
    seenCwds = req.cwds;
    seenFullAccess = req.fullAccess;
    readRef = await req.approve({ tool: 'Read', input: { file_path: join(refRepo, 'login.proto') }, signal: req.signal });
    editRef = await req.approve({ tool: 'Edit', input: { file_path: join(refRepo, 'login.proto') }, signal: req.signal });
    writeRef = await req.approve({ tool: 'Write', input: { file_path: join(refRepo, 'hack.proto'), content: 'bad' }, signal: req.signal });
    writeWork = await req.approve({ tool: 'Write', input: { file_path: join(workRepo, 'ok.ts'), content: 'ok' }, signal: req.signal });
    yield* reply('checked');
  };

  await h.say(gid, '@claude-opus-5.5 检查目录权限');
  await h.idle(gid);

  assert.equal(seenCwds[0], workRepo, 'writable dir stays primary cwd[0]');
  assert.ok(seenCwds.includes(refRepo), 'ref dir is passed for reading');
  assert.equal(seenFullAccess, false, 'fullAccess is disabled when read-only ref dirs are present so canUseTool enforces read-only');
  assert.equal(readRef?.allow, true, 'reading ref dir is auto-allowed');
  assert.equal(editRef?.allow, false, 'editing ref dir is hard-denied even in bypass');
  assert.match(editRef?.message ?? '', /只读参考目录/);
  assert.equal(writeRef?.allow, false, 'writing ref dir is hard-denied even in bypass');
  assert.match(writeRef?.message ?? '', /只读参考目录/);
  assert.equal(writeWork?.allow, true, 'writing primary work dir is allowed');
});

test('sole-AI auto-response: un-@ human messages wake the only AI when there is no owner and one human', async () => {
  const g = await h.newGroup(['claude-opus-5.5'], undefined, { setOwner: false });
  assert.equal((await h.group(g.id)).ownerId, null);

  // 1 human + 1 AI + no owner => un-@ message automatically wakes the sole AI.
  await h.say(g.id, '帮我看一下这个报错');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1);

  // Adding a 2nd AI (still no owner) disables sole-AI auto-response.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-sonnet-5.5' }] })).status, 200);
  await h.say(g.id, '大家怎么看');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 1, 'with 2 AIs and no owner, un-@ message wakes nobody');
  await h.say(g.id, '@claude-sonnet-5.5 你怎么看');
  await h.idle(g.id);
  assert.equal(h.fake.turns.length, 2, 'explicit @ still wakes the mentioned AI');

  // 2 humans + 1 AI + no owner => un-@ message wakes nobody (humans may be talking to each other).
  const g2 = await h.newGroup(['claude-opus-5.5'], undefined, { setOwner: false });
  const bob = await addUser('bob-sole');
  assert.equal((await h.owner.req('POST', `/api/groups/${g2.id}/members`, { userIds: [bob.userId] })).status, 200);
  const turnsBefore = h.fake.turns.length;
  await h.say(g2.id, 'bob 中午吃啥');
  await h.idle(g2.id);
  assert.equal(h.fake.turns.length, turnsBefore, 'with 2 humans and no owner, un-@ message does not auto-wake the AI');
});

test('built-in specialist presets ship out of the box and owner invite/create inherits dirs and enforces role access', async () => {
  // Built-in role library includes all 7 presets.
  const defs = (await h.owner.req('GET', '/api/defs')).data;
  const builtinIds = defs.agents.filter((a: any) => a.scope === 'builtin').map((a: any) => a.id).sort();
  assert.deepEqual(builtinIds, ['captain', 'client', 'git', 'planner', 'qa', 'reviewer', 'server']);
  const gitDef = defs.agents.find((a: any) => a.id === 'git' && a.scope === 'builtin');
  assert.equal(gitDef?.name, 'Git专员');
  assert.equal(gitDef?.access, 'write');
  assert.deepEqual(gitDef?.problems, []);

  const workRepo = makeGitRepo('owner-work');
  const refRepo = makeGitRepo('owner-ref');
  const created = await h.owner.req('POST', '/api/groups', {
    name: 'owner-inherit',
    owner: {
      def: 'captain',
      dirs: [{ path: workRepo, mode: 'direct' }, { path: refRepo, access: 'read' }],
    },
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;
  assert.equal((await h.owner.req('PATCH', `/api/groups/${gid}`, { ownerCreate: 'allow' })).status, 200);

  let invitedServer = '';
  let invitedReviewer = '';
  let createdHelper = '';
  let reviewerEditsAllowed: boolean | undefined;

  script = async function* (req) {
    if (req.prompt.includes('你的角色：群主') && !invitedServer) {
      // Built-in specialist roles are offered; built-in captain is excluded.
      assert.match(req.prompt, /服务器开发（server/);
      assert.match(req.prompt, /代码审查（reviewer/);
      assert.doesNotMatch(req.prompt, /群主（captain/);
      invitedServer = (await callTool(req, 'invite_member', { member: 'server', reason: '开发接口' })).text;
      invitedReviewer = (await callTool(req, 'invite_member', { member: 'reviewer', reason: '代码审查' })).text;
      createdHelper = (await callTool(req, 'create_member', {
        name: '脚本助手', description: '跑脚本', instructions: '帮忙跑脚本', model: 'claude-haiku-5.5', reason: '临时脚本',
      })).text;
      yield* reply('@代码审查 请看下代码');
      return;
    }
    if (req.systemAppend.includes('AI 成员 代码审查')) {
      reviewerEditsAllowed = req.editsAllowed;
      yield* reply('审查完成');
      return;
    }
    yield* reply('收到');
  };

  await h.say(gid, '拉人开工');
  await h.idle(gid);

  assert.match(invitedServer, /服务器开发 已加入群聊/);
  assert.match(invitedReviewer, /代码审查 已加入群聊/);
  assert.match(createdHelper, /脚本助手 已加入群聊/);

  const grp = await h.group(gid);
  for (const name of ['服务器开发', '代码审查', '脚本助手']) {
    const m = grp.members.find((x: any) => x.name === name);
    assert.ok(m, `${name} joined`);
    assert.deepEqual(
      m.dirs.map((d: any) => [d.path, d.mode, d.access]),
      [[workRepo, 'direct', 'write'], [refRepo, 'direct', 'read']],
      `${name} inherited owner's exact dirs`,
    );
  }
  assert.equal(reviewerEditsAllowed, false, 'read-only reviewer role keeps editsAllowed=false even when inheriting writable owner dirs');
});

test('remote node owner inviting a built-in role inherits nodeId and remote dirs, and the new AI runs on that node', async () => {
  const bob = await addUser('bob-remote-owner');
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-unified-node-'));
  const nodeWork = makeGitRepo('node-work');
  const nodeRef = makeDir('node-ref');
  const nodeFake = new FakeAdapter((req, i) => nodeScript(req, i));
  let nodeScript: Script = () => reply('on node');

  const pr = await bob.client.req('POST', '/api/nodes/pairing', { name: 'bob-laptop' });
  assert.equal(pr.status, 200);
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;

  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const nodeAgent = new NodeAgent({
    adapters: { 'claude-code': nodeFake },
    dataDir: nodeHome,
    worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [nodeWork, nodeRef],
    catalog: new ModelCatalog({ detect: false }),
  });
  await nodeAgent.attach(new Peer(ws as unknown as Wire), 'bob-host');

  try {
    // Bob creates a group, pulls his remote Captain directly onto his laptop with work + read-only ref dirs, and sets it as owner.
    const created = await bob.client.req('POST', '/api/groups', { name: 'remote-inherit' });
    assert.equal(created.status, 200);
    const gid = created.data.group.id as string;
    const joined = await bob.client.req('POST', `/api/groups/${gid}/members`, {
      agents: [{
        def: 'captain', name: '我的主控', nodeId,
        dirs: [{ path: nodeWork, mode: 'direct' }, { path: nodeRef, access: 'read' }],
      }],
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    assert.equal((await bob.client.req('POST', `/api/groups/${gid}/owner`, { memberId: joined.data.memberIds[0] })).status, 200);

    let invited = false;
    nodeScript = async function* (req) {
      if (req.prompt.includes('你的角色：群主') && !invited) {
        invited = true;
        const r = await callTool(req, 'invite_member', { member: 'server', reason: '在 bob 电脑上写后端' });
        assert.equal(r.ok, true, r.text);
        yield* reply('@服务器开发 请干活');
        return;
      }
      yield* reply('已在 bob 电脑完成');
    };

    await bob.client.req('POST', `/api/groups/${gid}/messages`, { body: '拉个服务器开发一起做' });
    await h.until(async () => {
      const g = (await bob.client.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
      return g.members.every((m: any) => m.state === 'idle') && h.srv.runner.isQuiet() && nodeFake.turns.length >= 2;
    });

    assert.equal(h.fake.turns.length, 0, 'neither owner nor invited AI ran on the Hub');
    const serverTurn = nodeFake.turns.find(t => t.systemAppend.includes('AI 成员 服务器开发'));
    assert.ok(serverTurn, 'invited 服务器开发 ran on bob laptop');
    const grp = (await bob.client.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
    const serverAi = grp.members.find((m: any) => m.name === '服务器开发');
    assert.equal(serverAi.nodeId, nodeId, 'invited AI inherited owner nodeId');
    assert.deepEqual(
      serverAi.dirs.map((d: any) => [d.path, d.mode, d.access]),
      [[nodeWork, 'direct', 'write'], [nodeRef, 'direct', 'read']],
    );
    assert.equal(serverTurn.cwds[0], nodeWork);
    assert.ok(serverTurn.cwds.includes(nodeRef));
  } finally {
    ws.close();
  }
});

test('group folders CRUD, member dir editing, recent-dirs, busy 409, and cross-user security checks', async () => {
  // Folder lifecycle: create -> assign group -> rename -> delete (group survives with folderId=null).
  const f = (await h.owner.req('POST', '/api/folders', { name: '服务端项目' })).data.folder;
  assert.ok(f.id);
  const g = await h.newGroup(['claude-opus-5.5'], [{ path: h.srv.repo, mode: 'direct' }], { folderId: f.id });
  assert.equal((await h.group(g.id)).folderId, f.id);

  assert.equal((await h.owner.req('PATCH', `/api/folders/${f.id}`, { name: '核心后端' })).data.folder.name, '核心后端');
  assert.equal((await h.owner.req('DELETE', `/api/folders/${f.id}`)).status, 200);
  assert.equal((await h.group(g.id)).folderId, null, 'deleting a folder ungroups without deleting the group');

  // Edit an idle AI's dirs & verify /api/recent-dirs records the new dir.
  const newDir = makeDir('edited-dir');
  const opus = g.member('claude-opus-5.5');
  const edited = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${opus.id}`, {
    dirs: [{ path: newDir, mode: 'direct' }, { path: h.srv.plain, access: 'read' }],
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.data));
  const updatedMember = edited.data.group.members.find((m: any) => m.id === opus.id);
  assert.deepEqual(updatedMember.dirs.map((d: any) => [d.path, d.access]), [[newDir, 'write'], [h.srv.plain, 'read']]);
  const recent = (await h.owner.req('GET', '/api/recent-dirs')).data.dirs;
  assert.ok(recent.some((r: any) => r.path === newDir));

  // Editing dirs while the AI is mid-turn returns 409.
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  script = async function* () {
    yield { type: 'segment' } as AgentEvent;
    yield { type: 'text_delta', text: 'working' } as AgentEvent;
    await gate;
    yield { type: 'result', text: 'done', isError: false, costUsd: 0, durationMs: 1 } as AgentEvent;
  };
  await h.say(g.id, '@claude-opus-5.5 慢点做');
  await h.until(async () => (await h.group(g.id)).members.find((m: any) => m.id === opus.id)?.state === 'busy');
  const busyRes = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${opus.id}`, { dirs: [] });
  assert.equal(busyRes.status, 409, 'cannot change dirs while member is busy');
  release();
  await h.idle(g.id);

  // Non-owner security checks: cannot bind Hub-local dirs, cannot edit another user's AI dirs, cannot hijack another user's nodeId.
  const bob = await addUser('bob-sec');
  const aliceNodePr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'alice-pc' });
  const aliceNode = (await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: aliceNodePr.data.code }),
  }).then(r => r.json() as Promise<any>)).node;

  const badLocal = await bob.client.req('POST', '/api/groups', {
    name: 'bob-bad-local',
    owner: { def: 'captain', dirs: [{ path: h.srv.repo }] },
  });
  assert.equal(badLocal.status, 403, 'non-owner cannot bind Hub-local dirs');

  const badNode = await bob.client.req('POST', '/api/groups', {
    name: 'bob-hijack-node',
    owner: { def: 'captain', nodeId: aliceNode.id, dirs: [] },
  });
  assert.equal(badNode.status, 404, 'non-owner cannot attach another user node even with empty dirs');

  // /api/my-agents has been removed (404), and non-owner without a paired node cannot pull Hub-local AIs via /api/groups/:id/members.
  const gone = await bob.client.req('POST', '/api/my-agents', { name: 'bob-hub-leak', defId: 'server', dirs: [h.srv.repo] });
  assert.equal(gone.status, 404, '/api/my-agents must be removed');
  const bobGrp = (await bob.client.req('POST', '/api/groups', { name: 'bob-no-node' })).data.group;
  const badMember = await bob.client.req('POST', `/api/groups/${bobGrp.id}/members`, {
    agents: [{ def: 'server', name: 'bob-hub-leak', dirs: [h.srv.repo], ceiling: 'full' }],
  });
  assert.equal(badMember.status, 403, 'non-owner without paired node cannot pull Hub-local AI via /api/groups/:id/members');
});

test('reopening a migrated DB does not recreate dropped workspaces or my_agents tables', () => {
  const dbPath = join(makeDir('db-reopen'), 'agentchat.db');
  const db1 = openDb(dbPath);
  db1.close();
  const db2 = openDb(dbPath);
  try {
    const tables = (db2.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name);
    assert.ok(!tables.includes('workspaces'), 'workspaces must not be recreated on restart');
    assert.ok(!tables.includes('workspace_dirs'), 'workspace_dirs must not be recreated on restart');
    assert.ok(!tables.includes('my_agents'), 'my_agents must not be recreated on restart');
    assert.ok(tables.includes('group_folders') && tables.includes('recent_dirs'));
  } finally {
    db2.close();
  }
});

test('removing a paired node disables its AIs permanently instead of falling back to Hub LocalHost', async () => {
  const bob = await addUser('bob-delnode');
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-delnode-'));
  const nodeWork = makeDir('delnode-work');
  const nodeFake = new FakeAdapter(() => reply('on node'));

  const pr = await bob.client.req('POST', '/api/nodes/pairing', { name: 'bob-gone' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;

  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  await new NodeAgent({
    adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [nodeWork], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-gone-host');

  const g = (await bob.client.req('POST', '/api/groups', { name: 'delnode-group' })).data.group;
  const joined = await bob.client.req('POST', `/api/groups/${g.id}/members`, {
    agents: [{ def: 'server', name: '离线前AI', dirs: [nodeWork], nodeId }],
  });
  assert.equal(joined.status, 200, JSON.stringify(joined.data));

  // Delete bob's node: existing AI must NOT fall back to Hub LocalHost.
  assert.equal((await bob.client.req('DELETE', `/api/nodes/${nodeId}`)).status, 200);
  await h.until(async () => ws.readyState === WebSocket.CLOSED);

  await bob.client.req('POST', `/api/groups/${g.id}/messages`, { body: '@离线前AI 干活' });
  await h.until(async () => {
    const msgs = (await bob.client.req('GET', `/api/groups/${g.id}/messages?limit=50`)).data.messages as any[];
    return msgs.some(m => m.kind === 'system' && m.body.includes('已被移除')) && h.srv.runner.isQuiet();
  });
  assert.equal(h.fake.turns.length, 0, 'deleted-node AI must never run on Hub LocalHost');
  assert.equal(nodeFake.turns.length, 0);

  // Trying to add an AI targeting the deleted node into another group fails with 404.
  const g2 = (await bob.client.req('POST', '/api/groups', { name: 'delnode-group-2' })).data.group;
  assert.equal((await bob.client.req('POST', `/api/groups/${g2.id}/members`, {
    agents: [{ def: 'server', name: '离线前AI', dirs: [nodeWork], nodeId }],
  })).status, 404);
});

test('shell writes, deletes, redirections, and nested read-only ref subdirs are blocked across all tiers', async () => {
  const workRepo = makeGitRepo('shell-work');
  const nestedRef = join(workRepo, 'proto');
  mkdirSync(nestedRef, { recursive: true });
  writeFileSync(join(nestedRef, 'nested.proto'), 'message N {}\n');
  const externalRef = makeGitRepo('shell-ref');
  writeFileSync(join(externalRef, 'login.proto'), 'message Login {}\n');

  const created = await h.owner.req('POST', '/api/groups', {
    name: 'shell-ref-guard',
    permission: 'bypass',
    agents: [{
      id: 'claude-opus-5.5',
      dirs: [
        { path: workRepo, mode: 'direct', access: 'write' },
        { path: nestedRef, access: 'read' },
        { path: externalRef, access: 'read' },
      ],
    }],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;

  const res: Record<string, { allow: boolean; message?: string }> = {};
  const bash = (req: any, command: string, extra?: Record<string, unknown>) =>
    req.approve({ tool: 'Bash', input: { command, ...extra }, signal: req.signal });

  script = async function* (req) {
    // Nested read-only subdir inside writable parent must block Edit AND shell writes.
    res.editNested = await req.approve({ tool: 'Edit', input: { file_path: join(nestedRef, 'nested.proto') }, signal: req.signal });
    res.sedNested = await bash(req, `sed -i "s/N/X/" proto/nested.proto`);
    // External read-only ref dir: sed -i, cp into ref, echo >, Set-Content, rm, cd && >, git -C clean, run_command cwd=ref.
    res.sedRef = await bash(req, `sed -i "s/Login/X/" "${join(externalRef, 'login.proto')}"`);
    res.cpIntoRef = await bash(req, `cp "${join(workRepo, 'README.md')}" "${join(externalRef, 'README.md')}"`);
    res.redirRef = await bash(req, `echo hack > "${join(externalRef, 'login.proto')}"`);
    res.psSetRef = await bash(req, `Set-Content -Path:"${join(externalRef, 'login.proto')}" "hack"`);
    res.rmRef = await bash(req, `rm "${join(externalRef, 'login.proto')}"`);
    res.cdRedir = await bash(req, `cd "${externalRef}" && echo hack > login.proto`);
    res.gitCleanRef = await bash(req, `git -C "${externalRef}" clean -fd`);
    res.cwdRefWrite = await bash(req, `echo hack > login.proto`, { cwd: externalRef });
    // Inline script interpreters, nested shells, and mutating command substitution targeting ref dirs.
    res.pyInlineRef = await bash(req, `python -c "open(r'${join(externalRef, 'login.proto')}', 'w').write('x')"`);
    res.nodeInlineNested = await bash(req, `node -e "require('fs').writeFileSync('proto/nested.proto', 'x')"`);
    res.perlRef = await bash(req, `perl -i -pe 's/Login/X/' "${join(externalRef, 'login.proto')}"`);
    res.bashCRef = await bash(req, `bash -c "echo hack > '${join(externalRef, 'login.proto')}'"`);
    res.substRmRef = await bash(req, `echo $(rm "${join(externalRef, 'login.proto')}")`);
    // Legitimate reads (including pure-read substitution) and copying FROM ref INTO writable work dir must still succeed.
    res.catRef = await bash(req, `cat "${join(externalRef, 'login.proto')}"`);
    res.gitStatusRef = await bash(req, `git -C "${externalRef}" status`);
    res.cpFromRef = await bash(req, `cp "${join(externalRef, 'login.proto')}" "${join(workRepo, 'copy.proto')}"`);
    res.substReadRef = await bash(req, `echo $(cat "${join(externalRef, 'login.proto')}")`);
    yield* reply('tested');
  };

  await h.say(gid, '@claude-opus-5.5 测命令边界');
  await h.idle(gid);

  for (const k of ['editNested', 'sedNested', 'sedRef', 'cpIntoRef', 'redirRef', 'psSetRef', 'rmRef', 'cdRedir', 'gitCleanRef', 'cwdRefWrite', 'pyInlineRef', 'nodeInlineNested', 'perlRef', 'bashCRef', 'substRmRef']) {
    assert.equal(res[k]?.allow, false, `${k} must be denied: ${JSON.stringify(res[k])}`);
    assert.match(res[k]?.message ?? '', /只读参考目录/, `${k} message`);
  }
  for (const k of ['catRef', 'gitStatusRef', 'cpFromRef', 'substReadRef']) {
    assert.equal(res[k]?.allow, true, `${k} must be allowed: ${JSON.stringify(res[k])}`);
  }
});

test('remote owner spawned helpers inherit ceiling and shareDiff=false; Hub-local non-owner def owner cannot recruit', async () => {
  const bob = await addUser('bob-inherit-sec');
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-inherit-sec-'));
  const nodeRepo = makeGitRepo('inherit-sec-repo');
  const nodeFake = new FakeAdapter((req, i) => nodeScript(req, i));
  let nodeScript: Script = () => reply('ok');

  const pr = await bob.client.req('POST', '/api/nodes/pairing', { name: 'bob-sec-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;

  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  await new NodeAgent({
    adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [nodeRepo], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-sec-host');

  try {
    // 1. Bob's remote Captain has ceiling='default' and shareDiff=false, in a 'full'-permission group using branch mode.
    const g = (await h.owner.req('POST', '/api/groups', { name: 'inherit-priv', permission: 'full' })).data.group;
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bob.userId] })).status, 200);
    const joined = await bob.client.req('POST', `/api/groups/${g.id}/members`, {
      agents: [{
        def: 'captain', name: '私有船长', nodeId, ceiling: 'default', shareDiff: false,
        dirs: [{ path: nodeRepo, mode: 'branch', branch: 'feature/priv' }],
      }],
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    const capId = joined.data.memberIds[0] as string;
    // Hub owner cannot steal bob's personal AI as group owner via PATCH /api/groups/:id either.
    assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { ownerId: capId })).status, 403);
    assert.equal((await bob.client.req('POST', `/api/groups/${g.id}/owner`, { memberId: capId })).status, 200);

    let invited = false;
    let helperDangerousPending = false;
    nodeScript = async function* (req) {
      if (req.prompt.includes('你的角色：群主') && !invited) {
        invited = true;
        const r = await callTool(req, 'invite_member', { member: 'server', reason: '写接口' });
        assert.equal(r.ok, true, r.text);
        yield* reply('@服务器开发 写接口');
        return;
      }
      if (req.systemAppend.includes('AI 成员 服务器开发')) {
        // Write a file so branch merge creates a merge card, and test ceiling='default' (danger cmd must ask, not auto-allow under group 'full').
        writeFileSync(join(req.cwds[0]!, 'secret.ts'), 'export const SECRET = 1;\n');
        const ask = req.approve({ tool: 'Bash', input: { command: 'rm -rf tmp' }, signal: req.signal });
        // Poll briefly for pending approval card so we verify ceiling='default' blocked auto-allow under group 'full'.
        const card = await h.until(async () => (await h.cards(g.id)).find(c => c.meta.approval?.state === 'pending'), 2000).catch(() => null);
        if (card) {
          helperDangerousPending = true;
          await bob.client.req('POST', `/api/approvals/${card.meta.approval.id}`, { allow: false });
        }
        await ask;
        yield* reply('写好了');
        return;
      }
      yield* reply('好');
    };

    await bob.client.req('POST', `/api/groups/${g.id}/messages`, { body: '@私有船长 开工' });
    await h.until(async () => {
      const grp = await h.group(g.id);
      return grp.members.every((m: any) => m.state === 'idle') && h.srv.runner.isQuiet() && nodeFake.turns.some(t => t.systemAppend.includes('AI 成员 服务器开发'));
    }, 6000);
    assert.equal(helperDangerousPending, true, 'spawned helper inherited ceiling=default and asked before danger command despite group tier=full');

    const mergeMsg = (await h.messages(g.id)).find(m => m.meta?.merge);
    assert.ok(mergeMsg, 'helper merged onto branch');
    // Alice (NOT owner of bob's AI) must get 403 on diff because shareDiff=false was inherited!
    const aliceDiff = await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.ts`);
    assert.equal(aliceDiff.status, 403, 'spawned helper inherited shareDiff=false');
    const bobDiff = await bob.client.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=secret.ts`);
    assert.equal(bobDiff.status, 200, 'bob himself can still view the diff');

    // 2. Hub-local def owner created by a pure-web non-owner (no paired node) cannot invite_member or create_member on the Hub.
    const carol = await addUser('carol-hub-only');
    const g2 = (await carol.client.req('POST', '/api/groups', { name: 'carol-hub-owner', owner: { def: 'captain' } })).data.group;
    let createRes: { ok: boolean; text: string } | undefined;
    let inviteRes: { ok: boolean; text: string } | undefined;
    script = async function* (req) {
      createRes = await callTool(req, 'create_member', { name: '白嫖AI', description: 'd', instructions: 'i', model: 'claude-opus-5.5', reason: 'r' });
      inviteRes = await callTool(req, 'invite_member', { member: 'server', reason: 'r' });
      yield* reply('不行');
    };
    await carol.client.req('POST', `/api/groups/${g2.id}/messages`, { body: '帮我新建一个 AI' });
    await h.until(async () => createRes !== undefined && h.srv.runner.isQuiet());
    assert.equal(createRes?.ok, false, 'Hub-local non-owner def owner cannot create_member');
    assert.equal(inviteRes?.ok, false, 'Hub-local non-owner def owner cannot invite_member');

    // 3. Folders are independent per user: members cannot reference another user's folder,
    //    and moving a shared group into owner's folder does not affect other members' sidebars.
    const folder = (await h.owner.req('POST', '/api/folders', { name: '创建者分组' })).data.folder;
    assert.equal((await bob.client.req('POST', '/api/groups', { name: 'bob-folder', folderId: folder.id })).status, 404);
    assert.equal((await carol.client.req('PATCH', `/api/groups/${g2.id}`, { folderId: folder.id })).status, 404);
    const moved = await h.owner.req('PATCH', `/api/groups/${g.id}`, { folderId: folder.id });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.group.folderId, folder.id);
    assert.equal((await bob.client.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id).folderId, null);
    const bobOwn = (await bob.client.req('POST', '/api/folders', { name: 'Bob个人分组' })).data.folder;
    const bobMoved = await bob.client.req('PATCH', `/api/groups/${g.id}`, { folderId: bobOwn.id });
    assert.equal(bobMoved.status, 200);
    assert.equal(bobMoved.data.group.folderId, bobOwn.id);
    assert.equal((await h.owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id).folderId, folder.id);
  } finally {
    ws.close();
  }
});

test('read-only role keeps primary writable dir as cwds[0] even when ref dir is listed first', async () => {
  const workRepo = makeGitRepo('ro-order-work');
  const refRepo = makeGitRepo('ro-order-ref');
  const created = await h.owner.req('POST', '/api/groups', {
    name: 'ro-order',
    agents: [{
      def: 'reviewer',
      dirs: [{ path: refRepo, access: 'read' }, { path: workRepo, mode: 'direct', access: 'write' }],
    }],
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const gid = created.data.group.id as string;
  let cwds: string[] = [];
  script = req => { cwds = req.cwds; return reply('ok'); };
  await h.say(gid, '@代码审查 看一下');
  await h.idle(gid);
  assert.equal(cwds[0], workRepo, 'primary repo stays cwds[0] for read-only reviewer');
  assert.equal(cwds[1], refRepo);
});

test('personal AI owner can reset and compact their own remote AI, while non-owners get 403', async () => {
  const bob = await addUser('bob-self-ctl');
  const carol = await addUser('carol-other');
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-self-ctl-'));
  const nodeWork = makeDir('self-ctl-work');
  const nodeFake = new FakeAdapter(() => reply('ok', 'node-sess-1'));

  const pr = await bob.client.req('POST', '/api/nodes/pairing', { name: 'bob-ctl-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;

  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  await new NodeAgent({
    adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [nodeWork], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-ctl-host');

  try {
    const g = (await h.owner.req('POST', '/api/groups', { name: 'self-ctl-group', agents: [{ id: 'claude-opus-5.5' }] })).data.group;
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bob.userId, carol.userId] })).status, 200);
    const joined = await bob.client.req('POST', `/api/groups/${g.id}/members`, {
      agents: [{ def: 'server', name: '自助AI', dirs: [nodeWork], nodeId }],
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    const bobMid = joined.data.memberIds[0] as string;
    const aliceMid = g.members.find((m: any) => m.name === 'claude-opus-5.5').id as string;

    // Run one turn on bob's AI so it gets a sessionId for compact/reset.
    await bob.client.req('POST', `/api/groups/${g.id}/messages`, { body: '@自助AI 你好' });
    await h.idle(g.id);
    assert.equal(nodeFake.turns.length, 1);

    // Carol (neither Hub owner nor AI owner) gets 403 on both compact and reset.
    assert.equal((await carol.client.req('POST', `/api/groups/${g.id}/members/${bobMid}/compact`)).status, 403);
    assert.equal((await carol.client.req('POST', `/api/groups/${g.id}/members/${bobMid}/reset`)).status, 403);
    // Bob cannot reset/compact Alice's Hub AI.
    assert.equal((await bob.client.req('POST', `/api/groups/${g.id}/members/${aliceMid}/reset`)).status, 403);
    assert.equal((await bob.client.req('POST', `/api/groups/${g.id}/members/${aliceMid}/compact`)).status, 403);

    // Bob CAN compact and reset his own remote AI.
    assert.equal((await bob.client.req('POST', `/api/groups/${g.id}/members/${bobMid}/compact`)).status, 200);
    assert.equal(nodeFake.compacted.length, 1);
    assert.equal((await bob.client.req('POST', `/api/groups/${g.id}/members/${bobMid}/reset`)).status, 200);
  } finally {
    ws.close();
  }
});

test('POST /api/groups creates a group with multiple AIs, ownerIndex (role or bare model), and invited colleagues in one shot', async () => {
  const ownerId = (await h.owner.req('GET', '/api/me')).data.user.id as string;
  const bob = await addUser('bob-create-one-shot');
  const repoA = makeGitRepo('create-repo-a');
  const repoB = makeGitRepo('create-repo-b');

  // 1. Multi-AI + role ownerIndex + colleague userIds (with duplicate & self IDs safely deduped).
  const r1 = await h.owner.req('POST', '/api/groups', {
    name: 'one-shot-role-owner',
    userIds: [bob.userId, bob.userId, ownerId],
    agents: [
      { def: 'server', name: '服务端', dirs: [{ path: repoA, mode: 'direct' }] },
      { def: 'captain', name: '总控', dirs: [{ path: repoA, mode: 'direct' }, { path: repoB, access: 'read' }] },
      { id: 'claude-sonnet-5.5', name: '前端助手', dirs: [{ path: repoB, mode: 'direct' }] },
    ],
    ownerIndex: 1,
  });
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  const g1 = r1.data.group;
  assert.equal(g1.members.length, 5); // creator + bob + 3 AIs
  const owner1 = g1.members.find((m: any) => m.id === g1.ownerId);
  assert.equal(owner1?.name, '总控');
  assert.equal(g1.ownerBy, ownerId);
  assert.deepEqual(
    g1.members.find((m: any) => m.name === '服务端')?.dirs.map((d: any) => d.path),
    [repoA],
  );
  assert.deepEqual(
    g1.members.find((m: any) => m.name === '前端助手')?.dirs.map((d: any) => d.path),
    [repoB],
  );
  // Invited colleague sees the group immediately.
  const bobGroups = (await bob.client.req('GET', '/api/groups')).data.groups as any[];
  assert.ok(bobGroups.some(x => x.id === g1.id));

  // 2. Bare model designated as owner via ownerIndex.
  const r2 = await h.owner.req('POST', '/api/groups', {
    name: 'one-shot-bare-owner',
    agents: [
      { id: 'claude-opus-5.5', name: '架构模型', effort: 'high' },
      { def: 'reviewer' },
    ],
    ownerIndex: 0,
  });
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  const g2 = r2.data.group;
  assert.equal(g2.members.find((m: any) => m.id === g2.ownerId)?.name, '架构模型');
  assert.equal(g2.members.find((m: any) => m.name === '架构模型')?.effort, 'high');
});

test('POST /api/groups rejects invalid ownerIndex, name collisions, bad effort/branch, and non-owner Hub AI with no orphan groups', async () => {
  const bob = await addUser('bob-collide');
  const beforeCount = ((await h.owner.req('GET', '/api/groups')).data.groups as any[]).length;

  // Both owner and ownerIndex → 400.
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'bad-both', owner: { def: 'captain' }, agents: [{ def: 'server' }], ownerIndex: 0,
  })).status, 400);

  // Out-of-bounds ownerIndex → 400.
  assert.equal((await h.owner.req('POST', '/api/groups', { name: 'bad-idx-empty', ownerIndex: 0 })).status, 400);
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'bad-idx-oob', agents: [{ def: 'server' }], ownerIndex: 1,
  })).status, 400);

  // Invalid featureBranch → 400.
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'bad-branch', featureBranch: '--upload-pack=evil',
  })).status, 400);

  // Invalid effort → 400 before group creation.
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'bad-effort', agents: [{ id: 'claude-opus-5.5', effort: 'ultra-fake' }],
  })).status, 400);

  // Unknown colleague → 400.
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'bad-user', userIds: ['no-such-user'],
  })).status, 400);

  // Agent colliding with invited colleague's name → 409.
  assert.equal((await h.owner.req('POST', '/api/groups', {
    name: 'collide-human', userIds: [bob.userId], agents: [{ def: 'server', name: 'bob-collide' }],
  })).status, 409);

  // Regular member with 0 paired nodes cannot spawn Hub AI via agents+ownerIndex → 403.
  assert.equal((await bob.client.req('POST', '/api/groups', {
    name: 'member-no-node', agents: [{ def: 'captain' }], ownerIndex: 0,
  })).status, 403);

  const afterCount = ((await h.owner.req('GET', '/api/groups')).data.groups as any[]).length;
  assert.equal(afterCount, beforeCount, 'none of the rejected requests created an orphan group');
});

test('regular member with online node creates a multi-AI group with ownerIndex and colleague in one shot', async () => {
  const bob = await addUser('bob-remote-create');
  const carol = await addUser('carol-remote-invite');
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-remote-create-'));
  const nodeWork = makeGitRepo('remote-create-work');
  const nodeFake = new FakeAdapter(() => reply('ok'));

  const pr = await bob.client.req('POST', '/api/nodes/pairing', { name: 'bob-create-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const nodeId = claimed.node.id as string;
  // Set distinctive computer defaults so we can verify inheritance when omitted.
  assert.equal((await bob.client.req('PATCH', `/api/nodes/${nodeId}`, { ceiling: 'full', shareDiff: false, groupBudgetUsd: 7 })).status, 200);

  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claimed.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  await new NodeAgent({
    adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [nodeWork], catalog: new ModelCatalog({ detect: false }),
  }).attach(new Peer(ws as unknown as Wire), 'bob-create-host');

  try {
    const r = await bob.client.req('POST', '/api/groups', {
      name: 'remote-multi-create',
      userIds: [carol.userId],
      agents: [
        { def: 'captain', nodeId, dirs: [{ path: nodeWork, mode: 'direct' }] },
        { def: 'server', nodeId, dirs: [{ path: nodeWork, mode: 'direct' }], ceiling: 'readonly', groupBudgetUsd: 2 },
      ],
      ownerIndex: 0,
    });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const g = r.data.group;
    const cap = g.members.find((m: any) => m.name === 'Captain');
    const srv = g.members.find((m: any) => m.name === '服务器开发');
    assert.equal(g.ownerId, cap.id);
    assert.equal(g.ownerBy, bob.userId);
    assert.equal(cap.nodeId, nodeId);
    assert.equal(cap.ceiling, 'full');
    assert.equal(cap.shareDiff, false);
    assert.equal(cap.groupBudgetUsd, 7);
    assert.equal(srv.nodeId, nodeId);
    assert.equal(srv.ceiling, 'readonly');
    assert.equal(srv.groupBudgetUsd, 2);
    const carolGroups = (await carol.client.req('GET', '/api/groups')).data.groups as any[];
    assert.ok(carolGroups.some(x => x.id === g.id));
  } finally {
    ws.close();
  }
});

test('POST /api/groups and POST /api/groups/:id/members resolve project-scope defs from recent_dirs or peer dirs even without re-binding dir', async () => {
  const projDir = makeGitRepo('proj-def-repo');
  const agentDir = join(projDir, '.agentchat', 'agents');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, 'proj-helper.md'), [
    '---',
    'name: 项目专员',
    'description: 项目级角色测试',
    'models: [claude-opus-5.5]',
    '---',
    '你是项目专员。',
  ].join('\n'));

  // 1. Peer card binds projDir (not in recent_dirs yet); project-scope role card has dirs: [] → resolves from batchLocalDirs and remembers projDir in recent_dirs!
  const g1Res = await h.owner.req('POST', '/api/groups', {
    name: 'proj-def-peer',
    agents: [
      { def: 'captain', dirs: [{ path: projDir, mode: 'direct' }] },
      { def: 'proj-helper' },
    ],
    ownerIndex: 0,
  });
  assert.equal(g1Res.status, 200, JSON.stringify(g1Res.data));
  assert.ok(g1Res.data.group.members.some((m: any) => m.name === '项目专员'));

  // 2. Now projDir is in recent_dirs: creating a new group with proj-helper and NO bound dirs anywhere still succeeds,
  //    and its first turn refreshes the definition from snapshot.dir without emitting a "定义文件找不到了" warning!
  const g2Res = await h.owner.req('POST', '/api/groups', {
    name: 'proj-def-recent',
    agents: [{ def: 'proj-helper' }],
    ownerIndex: 0,
  });
  assert.equal(g2Res.status, 200, JSON.stringify(g2Res.data));
  const g2 = g2Res.data.group;
  assert.equal(g2.members.find((m: any) => m.id === g2.ownerId)?.name, '项目专员');
  await h.say(g2.id, '你好');
  await h.idle(g2.id);
  const g2Msgs = await h.messages(g2.id);
  assert.ok(!g2Msgs.some(m => m.kind === 'system' && m.body.includes('定义文件找不到了')), 'must not emit false missing-def warning');
  assert.ok(g2Msgs.some(m => m.kind === 'text' && m.body === 'ok'));

  // 3. Adding proj-helper via POST /api/groups/:id/members without dirs also resolves via recent_dirs.
  const g3 = (await h.owner.req('POST', '/api/groups', { name: 'proj-def-add' })).data.group;
  const addRes = await h.owner.req('POST', `/api/groups/${g3.id}/members`, {
    agents: [{ def: 'proj-helper' }],
  });
  assert.equal(addRes.status, 200, JSON.stringify(addRes.data));
  assert.ok(addRes.data.group.members.some((m: any) => m.name === '项目专员'));

  // 4. Hub owner querying GET /api/defs?nodeId=<remote> must NOT mix Hub's local [项目] defs into the remote node list.
  const pr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'owner-remote-pc' });
  const claimed = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const hubDefs = (await h.owner.req('GET', '/api/defs')).data.agents as any[];
  assert.ok(hubDefs.some(a => a.id === 'proj-helper' && a.scope === 'project'));
  const remoteDefs = (await h.owner.req('GET', `/api/defs?nodeId=${encodeURIComponent(claimed.node.id)}`)).data.agents as any[];
  assert.ok(!remoteDefs.some(a => a.id === 'proj-helper' && a.scope === 'project'), 'remote node defs must not include Hub local project defs');
});
