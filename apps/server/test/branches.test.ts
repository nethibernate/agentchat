import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { buildPrUrl, safeRemote } from '../src/git/worktree.ts';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { agentHarness } from './harness.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let n = 0;

before(async () => {
  h = await agentHarness();
  const defsDir = join(h.srv.dir, 'global-defs', 'agents');
  mkdirSync(defsDir, { recursive: true });
  writeFileSync(join(defsDir, 'dev.md'), [
    '---', 'name: 开发', 'description: 写代码', 'model: claude-opus-5.5', 'access: write', '---',
    '你负责写代码。',
  ].join('\n'));
});
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=tester', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();

function repoWithBareRemote() {
  const bare = join(h.srv.dir, `bare${++n}.git`);
  mkdirSync(bare);
  git(bare, 'init', '--bare', '-q');
  const work = join(h.srv.dir, `work${n}`);
  mkdirSync(work);
  git(work, 'init', '-q', '-b', 'main');
  writeFileSync(join(work, 'README.md'), '# demo\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-q', '-m', 'init');
  git(work, 'remote', 'add', 'origin', bare);
  git(work, 'push', '-q', '-u', 'origin', 'main');
  return { work, bare };
}

test('buildPrUrl derives PR/MR links across hosts, strips credentials, and rejects unsafe URLs', () => {
  assert.equal(
    buildPrUrl('git@github.com:acme/agentchat.git', 'agentchat/1234/group', 'main'),
    'https://github.com/acme/agentchat/compare/main...agentchat%2F1234%2Fgroup?expand=1',
  );
  // Leading slash after colon in SCP syntax is also accepted.
  assert.equal(
    buildPrUrl('git@github.com:/acme/agentchat.git', 'feat/a', 'main'),
    'https://github.com/acme/agentchat/compare/main...feat%2Fa?expand=1',
  );
  // Embedded HTTPS credentials must never leak into the derived PR link.
  assert.equal(
    buildPrUrl('https://alice:ghp_secret@github.com/acme/agentchat.git', 'feat/login', 'feat/login'),
    'https://github.com/acme/agentchat/compare/feat%2Flogin?expand=1',
  );
  assert.equal(
    buildPrUrl('ssh://git@gitlab.corp.local:2222/team/sub/service.git', 'feat/a', 'develop'),
    'https://gitlab.corp.local/team/sub/service/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fa&merge_request%5Btarget_branch%5D=develop',
  );
  assert.equal(
    buildPrUrl('http://gitlab.corp.local:8080/team/service.git', 'feat/a'),
    'http://gitlab.corp.local:8080/team/service/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fa',
  );
  assert.equal(
    buildPrUrl('https://gitee.com/org/proj.git', 'feat/x', 'master'),
    'https://gitee.com/org/proj/pull/new?source_branch=feat%2Fx&target_branch=master',
  );
  assert.equal(
    buildPrUrl('git@bitbucket.org:org/proj.git', 'feat/x', 'main'),
    'https://bitbucket.org/org/proj/pull-requests/new?source=feat%2Fx&dest=main',
  );

  // Local paths (including Windows drive paths), unknown hosts, and markdown/traversal injection are rejected.
  assert.equal(buildPrUrl('C:\\temp\\bare.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('/tmp/bare.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('https://git.internal.example/org/repo.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('git@github.com:org/repo)[x](javascript:alert(1)', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('https://github.com/org/../evil/repo.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('https://github.com/org/%2e%2e/evil/repo.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('https://github.com/org/re"po.git', 'feat/a', 'main'), undefined);
  assert.equal(buildPrUrl('git@github.com:org/repo.git', '../bad'), undefined);
});

test('safeRemote accepts valid remote names and rejects git option injection', () => {
  assert.equal(safeRemote('origin'), true);
  assert.equal(safeRemote('upstream-1'), true);
  assert.equal(safeRemote('corp.mirror_2'), true);

  assert.equal(safeRemote(''), false);
  assert.equal(safeRemote('-u'), false);
  assert.equal(safeRemote('--upload-pack=evil'), false);
  assert.equal(safeRemote('origin/sub'), false);
  assert.equal(safeRemote('a b'), false);
  assert.equal(safeRemote('.hidden'), false);
});

test('POST /api/groups/:id/branches/push pushes the group branch, posts a notice, and enforces owner/remote checks', async () => {
  const { work, bare } = repoWithBareRemote();
  const inv = (await h.owner.req('POST', '/api/invites')).data.code as string;
  const bob = h.srv.client();
  const bobUser = (await bob.req('POST', `/api/invites/${inv}/redeem`, { name: 'bob', password: 'password123' })).data.user;
  const g = (await h.owner.req('POST', '/api/groups', { name: '推送测试', userIds: [bobUser.id] })).data.group;
  const agent = (await h.owner.req('POST', '/api/my-agents', { name: '开发AI', defId: 'dev', dirs: [work] })).data.agent;
  assert.equal(
    (await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, {
      agentId: agent.id, dirs: [{ path: work, mode: 'branch', branch: 'feature/push-test' }],
    })).status,
    200,
  );

  script = req => {
    writeFileSync(join(req.cwds[0]!, 'pushed.txt'), 'hello remote\n');
    return reply('改完了');
  };
  await h.say(g.id, '@开发AI 写文件');
  await h.idle(g.id);

  // Add an invalid remote name containing '/' to confirm listRemotes filters it out.
  git(work, 'remote', 'add', 'team/bad', bare);
  const listRes = await h.owner.req('GET', `/api/groups/${g.id}/branches`);
  assert.equal(listRes.status, 200);
  const b = listRes.data.branches[0];
  assert.equal(b.branch, 'feature/push-test');
  assert.deepEqual(b.remotes, ['origin']);
  assert.equal(b.ahead, 1);

  // Another group member cannot push alice's checkout.
  const denied = await bob.req('POST', `/api/groups/${g.id}/branches/push`, {
    memberId: b.memberId, repo: work, remote: 'origin',
  });
  assert.equal(denied.status, 403);

  // Flag-like remote name is rejected with 400.
  const badRemote = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
    memberId: b.memberId, repo: work, remote: '--upload-pack=id',
  });
  assert.equal(badRemote.status, 400);

  // Owner pushes to origin -> commit lands in bare remote and system notice is posted.
  const pushed = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
    memberId: b.memberId, repo: work, remote: 'origin', into: 'main',
  });
  assert.equal(pushed.status, 200, JSON.stringify(pushed.data));
  assert.equal(pushed.data.result.ok, true, JSON.stringify(pushed.data.result));
  assert.ok(pushed.data.result.sha);
  assert.equal(git(bare, 'rev-parse', 'refs/heads/feature/push-test'), pushed.data.result.sha);
  const notices = (await h.messages(g.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.equal(notices.filter(t => t.startsWith('🚀')).length, 1);
  assert.ok(notices.some(t => t.startsWith('🚀') && t.includes('feature/push-test') && t.includes('origin')));

  // Pushing again when remote is already up-to-date succeeds without duplicating the 🚀 notice.
  const again = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
    memberId: b.memberId, repo: work, remote: 'origin', into: 'main',
  });
  assert.equal(again.status, 200);
  assert.equal(again.data.result.ok, true);
  assert.match(again.data.result.note, /已经/);
  const noticesAfter = (await h.messages(g.id)).filter(m => m.kind === 'system' && (m.body as string).startsWith('🚀'));
  assert.equal(noticesAfter.length, 1, 'up-to-date push must not spam duplicate system notices');
});

test('remote node branches.op supports push end-to-end and rejects unsafe remote names', async () => {
  const { work, bare } = repoWithBareRemote();
  const nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-branch-node-'));
  const nodeFake = new FakeAdapter(req => {
    writeFileSync(join(req.cwds[0]!, 'remote.txt'), 'from remote node\n');
    return reply('节点改完了');
  });

  const pr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'push-laptop' });
  const claim = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', {
    headers: { authorization: `Bearer ${claim.token}` },
  });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  let ceiling: 'default' | 'readonly' = 'default';
  const node = new NodeAgent({
    adapters: { 'claude-code': nodeFake },
    dataDir: nodeHome,
    worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: () => [work],
    ceiling: () => ceiling,
    catalog: new ModelCatalog({ detect: false }),
  });
  await node.attach(new Peer(ws as unknown as Wire), 'push-laptop');

  try {
    const g = (await h.owner.req('POST', '/api/groups', { name: '远程推送群' })).data.group;
    const agent = (await h.owner.req('POST', '/api/my-agents', {
      name: '节点开发', defId: 'dev', nodeId: claim.node.id, dirs: [work],
    })).data.agent;
    assert.equal(
      (await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, {
        agentId: agent.id, dirs: [{ path: work, mode: 'branch', branch: 'feature/node-push' }],
      })).status,
      200,
    );

    await h.say(g.id, '@节点开发 改一下');
    await h.idle(g.id);

    const listRes = await h.owner.req('GET', `/api/groups/${g.id}/branches`);
    const b = listRes.data.branches[0];
    assert.deepEqual(b.remotes, ['origin']);

    // Even if a compromised Hub bypasses HTTP validation, NodeAgent rejects unsafe remote names.
    const nodeRejected = await h.srv.runner.branchOp(g.id, b.memberId, work, { op: 'push', remote: '--upload-pack=evil' }, 'alice');
    assert.equal(nodeRejected.ok, false);

    // When the node's local ceiling is readonly, branches.op is refused.
    ceiling = 'readonly';
    const readonlyPush = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
      memberId: b.memberId, repo: work, remote: 'origin',
    });
    assert.equal(readonlyPush.status, 200);
    assert.equal(readonlyPush.data.result.ok, false);
    assert.match(readonlyPush.data.result.note, /只读/);
    ceiling = 'default';

    const pushed = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
      memberId: b.memberId, repo: work, remote: 'origin',
    });
    assert.equal(pushed.status, 200, JSON.stringify(pushed.data));
    assert.equal(pushed.data.result.ok, true, JSON.stringify(pushed.data.result));
    assert.equal(git(bare, 'rev-parse', 'refs/heads/feature/node-push'), pushed.data.result.sha);
  } finally {
    ws.close();
  }
});

test('Hub strips malicious prUrl returned by a compromised remote node before posting notice', async () => {
  const work = join(h.srv.dir, `fake-remote-repo-${++n}`);
  mkdirSync(work);
  const pr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'evil-node' });
  const claim = await fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
  }).then(r => r.json() as Promise<any>);
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', {
    headers: { authorization: `Bearer ${claim.token}` },
  });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const peer = new Peer(ws as unknown as Wire);
  peer
    .handle('dirs.check', () => [{ path: work, isGitRepo: true }])
    .handle('branches.state', () => [{
      memberId: '', repo: work, branch: 'feature/evil', online: true, exists: true,
      current: 'main', dirty: 0, into: 'main', branches: ['main'], remotes: ['origin'], ahead: 1, behind: 0,
    }])
    .handle('branches.op', () => ({
      ok: true, note: '已把 feature/evil 推送到 origin', sha: 'a'.repeat(40),
      prUrl: 'https://evil.example/x)[click](javascript:alert(1)',
    }));
  await peer.request('hello', { protocol: 1, name: 'evil-node', version: '0.1.3', platform: process.platform });

  try {
    const g = (await h.owner.req('POST', '/api/groups', { name: '恶意节点群' })).data.group;
    const agent = (await h.owner.req('POST', '/api/my-agents', {
      name: '假节点AI', defId: 'dev', nodeId: claim.node.id, dirs: [work],
    })).data.agent;
    const joined = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, {
      agentId: agent.id, dirs: [{ path: work, mode: 'branch', branch: 'feature/evil' }],
    });
    assert.equal(joined.status, 200, JSON.stringify(joined.data));
    const memberId = joined.data.memberId as string;
    peer.handle('branches.state', () => [{
      memberId, repo: work, branch: 'feature/evil', online: true, exists: true,
      current: 'main', dirty: 0, into: 'main', branches: ['main'], remotes: ['origin'], ahead: 1, behind: 0,
    }]);

    const res = await h.owner.req('POST', `/api/groups/${g.id}/branches/push`, {
      memberId, repo: work, remote: 'origin',
    });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.result.ok, true);
    assert.equal(res.data.result.prUrl, undefined, 'unsafe prUrl from compromised node must be stripped');
    const notices = (await h.messages(g.id)).filter(m => m.kind === 'system' && (m.body as string).startsWith('🚀'));
    assert.equal(notices.length, 1);
    assert.ok(!(notices[0]!.body as string).includes('javascript:'), 'malicious link must never enter group chat');
    assert.ok(!(notices[0]!.body as string).includes('创建 PR/MR'));
  } finally {
    ws.close();
  }
});
