import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { PermissionTier } from '@agentchat/shared';
import { FakeAdapter, callTool, reply, type Script } from '../src/agents/fake.ts';
import { NodeAgent } from '../src/node/client.ts';
import { nodeAdapters } from '../src/node/connect.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { mirrorSkillBundle, packSkill } from '../src/agents/library.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { agentHarness } from './harness.ts';

// M12c: an AI on its owner's own computer. The computer pairs with a
// one-time code, keeps a socket to the Hub, and runs the AI's turns there
// with its own CLIs and folders; the Hub keeps the chat and the approvals.

let h: Awaited<ReturnType<typeof agentHarness>>;
let nodeScript: Script = () => reply('from the node');
const nodeFake = new FakeAdapter((req, i) => nodeScript(req, i));
let nodeHome = '';
let allowed: string[] = [];
let n = 0;

before(async () => {
  h = await agentHarness();
  const defs = join(h.srv.dir, 'global-defs', 'agents');
  mkdirSync(defs, { recursive: true });
  writeFileSync(join(defs, 'client-dev.md'), ['---', 'name: 客户端开发', 'model: claude-opus-5.5', 'access: write', '---', '你负责客户端代码。'].join('\n'));
  nodeHome = mkdtempSync(join(tmpdir(), 'agentchat-node-'));
});
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); nodeFake.turns = []; nodeScript = () => reply('from the node'); });

async function pairCode(name = 'laptop') {
  const r = await h.owner.req('POST', '/api/nodes/pairing', { name });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.code as string;
}

async function claim(code: string) {
  return fetch(`${h.srv.base}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  }).then(async r => ({ status: r.status, data: await r.json() as any }));
}

// A model only this computer has (the Hub's own list does not include it).
const nodeOnly = { id: 'node-only', model: 'node-only', runtime: 'claude-code' as const, provider: 'Anthropic', client: 'Claude Code', efforts: ['high'], defaultEffort: 'high' };

// A paired computer, connected. Folders it allows are in `allowed`.
async function connectNode(name = 'laptop' + ++n, catalog?: ModelCatalog, opts: {
  adapter?: FakeAdapter; ceiling?: () => PermissionTier; allowedDirs?: () => string[]; user?: typeof h.owner;
} = {}) {
  const client = opts.user ?? h.owner;
  const pr = await client.req('POST', '/api/nodes/pairing', { name });
  assert.equal(pr.status, 200, JSON.stringify(pr.data));
  const c = await claim(pr.data.code as string);
  assert.equal(c.status, 200, JSON.stringify(c.data));
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${c.data.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const agent = new NodeAgent({
    adapters: { 'claude-code': opts.adapter ?? nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
    allowedDirs: opts.allowedDirs ?? (() => allowed), ceiling: opts.ceiling,
    catalog: catalog ?? new ModelCatalog({ detect: false, extra: [nodeOnly] }),
  });
  const hello = await agent.attach(new Peer(ws as unknown as Wire), 'test-host');
  return { ws, nodeId: c.data.node.id as string, token: c.data.token as string, hello };
}

const folder = () => { const d = join(h.srv.dir, `node-dir${++n}`); mkdirSync(d); return d; };

test('a pairing code works once, and a wrong one is refused', async () => {
  const code = await pairCode();
  assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const bad = await claim('AAAA-AAAA');
  assert.equal(bad.status, 401);
  // Typed in lower case without the dash: still the same code.
  const ok = await claim(code.replace('-', '').toLowerCase());
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal((await claim(code)).status, 401, 'used once already');
});

test('a socket without a valid token is closed', async () => {
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: 'Bearer nope' } });
  const code = await new Promise<number>(res => ws.on('close', c => res(c)));
  assert.equal(code, 4401);
});

test('my AI on my computer: folders are checked there and its turns run there', async () => {
  const node = await connectNode();
  assert.equal(node.hello.user, 'alice');
  const listed = (await h.owner.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === node.nodeId);
  assert.equal(listed.online, true);

  const dir = folder();
  // Not allowed on that computer yet: saving fails with what to run there.
  allowed = [];
  const refused = await h.owner.req('POST', '/api/my-agents', { name: '客户端', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId });
  assert.equal(refused.status, 400);
  assert.match(refused.data.error, /allow/);

  allowed = [dir];
  const saved = await h.owner.req('POST', '/api/my-agents', { name: '客户端', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));

  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote', starterDocs: true })).data.group;
  const r = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.data.agent.id, dirs: [{ path: dir, mode: 'direct' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const member = r.data.group.members.find((m: any) => m.name === '客户端');
  assert.deepEqual(member.node, { name: listed.name, online: true });

  nodeScript = req => { writeFileSync(join(req.cwds[0]!, 'hello.txt'), 'hi'); return reply('done on the laptop'); };
  await h.say(g.id, '@客户端 写个文件');
  await h.idle(g.id);
  assert.equal(nodeFake.turns.length, 1, 'the turn ran on the node');
  assert.equal(h.fake.turns.length, 0, 'not on the Hub');
  // Its folder, plus the read-only copy of the group's documents on that computer.
  const [own, docs, ...rest] = nodeFake.turns[0]!.cwds;
  assert.equal(own, dir);
  assert.ok(docs?.includes('group-docs') && !docs.startsWith(h.srv.dir), `documents copied on the node: ${docs}`);
  assert.deepEqual(rest, []);
  const last = (await h.messages(g.id)).filter(m => m.senderId === member.id).at(-1);
  assert.equal(last.body, 'done on the laptop');

  // The computer goes away: the AI says so instead of hanging.
  node.ws.close();
  await h.until(async () => !(await h.owner.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === node.nodeId).online);
  await h.say(g.id, '@客户端 还在吗');
  await h.idle(g.id);
  assert.equal(nodeFake.turns.length, 1);
  const sys = (await h.messages(g.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.ok(sys.some(b => b.includes('不在线')), sys.join('\n'));
});

test('a computer says which models it has, and only its owner may ask', async () => {
  const node = await connectNode();
  const r = await h.owner.req('GET', `/api/nodes/${node.nodeId}/models`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.ok(r.data.models.some((m: any) => m.id === 'node-only'), 'the model only this computer has');

  // Offline: there is nothing to ask.
  node.ws.close();
  await h.until(async () => !(await h.owner.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === node.nodeId).online);
  assert.equal((await h.owner.req('GET', `/api/nodes/${node.nodeId}/models`)).status, 409);
  assert.equal((await h.owner.req('GET', '/api/nodes/nope/models')).status, 404);
});

test('a role on my computer may use a model only that computer has', async () => {
  const node = await connectNode();
  // The owner's personal role names a model the Hub's own catalog does not know.
  const role = ['---', 'name: 本机模型', 'model: node-only', 'access: write', '---', '你在这台电脑上工作。'].join('\n');
  assert.equal((await h.owner.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'local-model', content: role })).status, 200);
  const defs = await h.owner.req('GET', '/api/defs');
  const def = defs.data.agents.find((a: any) => a.id === 'local-model');
  assert.deepEqual(def.problems, []);

  const dir = folder();
  allowed = [dir];
  const saved = await h.owner.req('POST', '/api/my-agents', { name: '本机AI', defId: 'local-model', dirs: [dir], nodeId: node.nodeId });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const g = (await h.owner.req('POST', '/api/groups', { name: 'node-models' + ++n })).data.group;
  // The page got the model from that computer's own list and sends it; the Hub records it.
  const r = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.data.agent.id, dirs: [{ path: dir, mode: 'direct' }], model: nodeOnly });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const member = r.data.group.members.find((m: any) => m.name === '本机AI');
  assert.equal(member.model, 'node-only');

  // Without the model from the page, the Hub cannot record what it does not know.
  const bad = ['---', 'name: 没有的模型', 'model: codex-ghost', '---', 'hi'].join('\n');
  assert.equal((await h.owner.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'local-bad', content: bad })).status, 200);
  const dir2 = folder();
  allowed = [dir, dir2];
  const saved2 = await h.owner.req('POST', '/api/my-agents', { name: '缺模型AI', defId: 'local-bad', dirs: [dir2], nodeId: node.nodeId });
  assert.equal(saved2.status, 200, JSON.stringify(saved2.data));
  const g2 = (await h.owner.req('POST', '/api/groups', { name: 'node-models-bad' + ++n })).data.group;
  const r2 = await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: saved2.data.agent.id, dirs: [{ path: dir2, mode: 'direct' }] });
  assert.equal(r2.status, 400);
  assert.match(r2.data.error, /codex-ghost/);

  // Whatever the page sends is recorded without the Hub checking it; the computer refuses when it runs.
  const ghost = { id: 'ghost', model: 'ghost', runtime: 'codex', provider: 'x', client: 'Codex CLI', efforts: [], defaultEffort: '' };
  const r3 = await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: saved2.data.agent.id, dirs: [{ path: dir2, mode: 'direct' }], model: ghost });
  assert.equal(r3.status, 200, JSON.stringify(r3.data));
  await h.say(g2.id, '@缺模型AI 在吗');
  await h.idle(g2.id);
  const sys = (await h.messages(g2.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.ok(sys.some(b => b.includes('不可用')), sys.join('\n'));
  assert.equal(nodeFake.turns.length, 0, 'the turn never reached the computer');
});

test('worktrees on my computer: measured and cleaned there; offline, they stay', async () => {
  const node = await connectNode();
  const dir = folder();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# c\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');
  allowed = [dir];
  const saved = await h.owner.req('POST', '/api/my-agents', { name: '分支客户端', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote-wt' + n, featureBranch: 'feat/login' })).data.group;
  const r = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.data.agent.id, dirs: [{ path: dir, mode: 'branch' }] });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  nodeScript = req => { writeFileSync(join(req.cwds[0]!, 'a.txt'), 'a'); return reply('ok'); };
  await h.say(g.id, '@分支客户端 写');
  await h.idle(g.id);
  const wt = (await h.group(g.id)).worktrees[0];
  assert.ok(wt && existsSync(wt.path) && wt.path.startsWith(nodeHome), `worktree on the node: ${wt?.path}`);

  const usage = (await h.owner.req('GET', `/api/groups/${g.id}/worktrees/usage`)).data.usage;
  assert.ok(usage[0].bytes > 0);
  const cleaned = (await h.owner.req('POST', `/api/groups/${g.id}/worktrees/clean`, {})).data.results;
  assert.deepEqual(cleaned.map((x: any) => x.removed), [true]);
  assert.equal(existsSync(wt.path), false, 'removed on that computer');

  // Made again by the next turn; then the computer goes offline.
  await h.say(g.id, '@分支客户端 再写');
  await h.idle(g.id);
  node.ws.close();
  await h.until(async () => !(await h.owner.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === node.nodeId).online);
  assert.equal((await h.owner.req('GET', `/api/groups/${g.id}/worktrees/usage`)).data.usage[0].bytes, null);
  const off = (await h.owner.req('POST', `/api/groups/${g.id}/worktrees/clean`, {})).data.results;
  assert.equal(off[0].removed, false);
  assert.match(off[0].note, /不在线/);
  assert.equal((await h.group(g.id)).worktrees.length, 1, 'its record stays');
});

test('the group branch on my computer: read and merged into develop there, only in folders it allowed', async () => {
  const node = await connectNode();
  const dir = folder();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# c\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init'); git('branch', 'develop');
  allowed = [dir];
  const saved = (await h.owner.req('POST', '/api/my-agents', { name: '远程合并', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote-br' + n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'branch', base: 'develop', branch: 'feature/r' }] })).status, 200);
  nodeScript = req => { writeFileSync(join(req.cwds[0]!, 'r.txt'), 'remote'); return reply('ok'); };
  await h.say(g.id, '@远程合并 写');
  await h.idle(g.id);

  const b = (await h.owner.req('GET', `/api/groups/${g.id}/branches`)).data.branches[0];
  assert.deepEqual([b.online, b.into, b.ahead], [true, 'develop', 1]);
  const r = await h.owner.req('POST', `/api/groups/${g.id}/branches/merge`, { memberId: b.memberId, repo: dir });
  assert.equal(r.data.result.ok, true, r.data.result.note);
  assert.equal(git('show', 'develop:r.txt'), 'remote');

  // Taken back on that computer: refused there.
  allowed = [];
  const no = await h.owner.req('POST', `/api/groups/${g.id}/branches/checkout`, { memberId: b.memberId, repo: dir });
  assert.equal(no.data.result.ok, false);
  assert.equal(git('rev-parse', '--abbrev-ref', 'HEAD'), 'main');
  node.ws.close();
});

test('a turn pointed at a folder the computer did not allow is refused there', async () => {
  const node = await connectNode();
  const dir = folder();
  allowed = [dir];
  const saved = (await h.owner.req('POST', '/api/my-agents', { name: '服务端', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote2' })).data.group;
  await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'direct' }] });
  // Later the owner takes the folder back on that computer.
  allowed = [];
  await h.say(g.id, '@服务端 改代码');
  await h.idle(g.id);
  assert.equal(nodeFake.turns.length, 0);
  const all = await h.messages(g.id);
  assert.ok(all.some(m => /没有允许使用/.test(m.body) || /没有允许使用/.test(m.meta?.error ?? '')), JSON.stringify(all.map(m => [m.body, m.meta?.error])));
  node.ws.close();
});

test('from the node: approvals come to the AI\'s owner, and group tools run on the Hub', async () => {
  const node = await connectNode();
  const dir = folder();
  allowed = [dir];
  const saved = (await h.owner.req('POST', '/api/my-agents', { name: '策划', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote3' })).data.group;
  await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'direct' }] });

  const firstId = (await h.messages(g.id))[0].id;
  let allowedRun: { allow: boolean } | undefined;
  let tool: { ok: boolean; text: string } | undefined;
  nodeScript = async function* (req) {
    tool = await callTool(req, 'read_message', { id: firstId });
    allowedRun = await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal });
    yield* reply('built');
  };
  await h.say(g.id, '@策划 定下协议然后推送');
  // The approval waits on the Hub, for the AI's owner.
  const ap = await h.until(async () => (await h.owner.req('GET', `/api/groups/${g.id}/approvals`)).data.approvals?.[0]);
  assert.match(ap.detail, /git push/);
  const meId = (await h.owner.req('GET', '/api/me')).data.user?.id;
  if (ap.approvers && meId) assert.deepEqual(ap.approvers, [meId]);
  assert.equal((await h.owner.req('POST', `/api/approvals/${ap.id}`, { allow: true })).status, 200);
  await h.idle(g.id);

  assert.equal(allowedRun?.allow, true);
  assert.equal(tool?.ok, true, tool?.text);
  assert.match(tool!.text, /创建了群聊/, 'read on the Hub, from the group messages');
  node.ws.close();
});

test('removing a computer disconnects it and its token stops working', async () => {
  const node = await connectNode();
  const closed = new Promise<number>(res => node.ws.on('close', c => res(c)));
  const r = await h.owner.req('DELETE', `/api/nodes/${node.nodeId}`);
  assert.equal(r.status, 200);
  assert.equal(await closed, 4401);
  const again = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${node.token}` } });
  assert.equal(await new Promise<number>(res => again.on('close', c => res(c))), 4401);
});

test('nodeAdapters registers api runtime alongside claude-code, codex and acp', () => {
  const cat = new ModelCatalog({ detect: false });
  const a = nodeAdapters(nodeHome, cat);
  assert.ok(a['claude-code'] && a.codex && a.acp && a.api, Object.keys(a).join(','));
});

test('node enforces local ceiling and denies outside-allowedDirs access even when Hub sends bypass', async () => {
  const dir = folder();
  const outside = folder();
  let localCeiling: PermissionTier = 'readonly';
  const node = await connectNode('strict-node', undefined, { ceiling: () => localCeiling, allowedDirs: () => [dir] });
  const saved = (await h.owner.req('POST', '/api/my-agents', {
    name: '本地守门AI', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId, ceiling: 'bypass',
  })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'node-ceiling' + ++n })).data.group;
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'bypass' })).status, 200);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'direct' }] })).status, 200);

  let editRes: { allow: boolean; message?: string } | undefined;
  let fullAccessSeen: boolean | undefined;
  nodeScript = async function* (req) {
    fullAccessSeen = req.fullAccess;
    editRes = await req.approve({ tool: 'Edit', input: { file_path: join(dir, 'a.ts') }, signal: req.signal });
    yield* reply('checked');
  };
  await h.say(g.id, '@本地守门AI 试试写');
  await h.idle(g.id);
  assert.equal(editRes?.allow, false, 'local readonly ceiling blocks edits despite Hub bypass');
  assert.match(editRes?.message ?? '', /只读/, 'inside-workspace readonly denial reports readonly, not outside');
  assert.equal(fullAccessSeen, false);

  // Even when local ceiling is raised to bypass, paths outside allowedDirs (absolute OR relative ../) are hard-denied.
  localCeiling = 'bypass';
  let outRead: { allow: boolean } | undefined;
  let outRelRead: { allow: boolean } | undefined;
  let outBash: { allow: boolean } | undefined;
  nodeScript = async function* (req) {
    fullAccessSeen = req.fullAccess;
    outRead = await req.approve({ tool: 'Read', input: { file_path: join(outside, 'secret.txt') }, blockedPath: join(outside, 'secret.txt'), signal: req.signal });
    outRelRead = await req.approve({ tool: 'Read', input: { file_path: '../../secret.txt' }, signal: req.signal });
    outBash = await req.approve({ tool: 'Bash', input: { command: `cat "${join(outside, 'secret.txt')}"` }, signal: req.signal });
    yield* reply('checked outside');
  };
  await h.say(g.id, '@本地守门AI 读外部');
  await h.idle(g.id);
  assert.equal(fullAccessSeen, false, 'remote node never disables runtime sandbox');
  assert.equal(outRead?.allow, false, 'outside file read hard-denied on remote node');
  assert.equal(outRelRead?.allow, false, 'relative ../ file escape hard-denied on remote node');
  assert.equal(outBash?.allow, false, 'outside shell read hard-denied on remote node');
  node.ws.close();
});

test('remote node diff: fetched from the node and gated by shareDiff (409 when offline)', async () => {
  const dir = folder();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# r\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');

  const node = await connectNode('diff-node', undefined, { allowedDirs: () => [dir] });
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-ndiff' + ++n, password: 'password123' })).data.user.id;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote-diff' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);

  const saved = (await h.owner.req('POST', '/api/my-agents', {
    name: '远程DiffAI', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId, shareDiff: false,
  })).data.agent;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'branch', branch: 'feat/d' }] })).status, 200);

  nodeScript = req => { writeFileSync(join(req.cwds[0]!, 'hello.ts'), 'export const v = 42;\n'); return reply('ok'); };
  await h.say(g.id, '@远程DiffAI 写');
  await h.idle(g.id);

  const mergeMsg = (await h.messages(g.id)).find((m: any) => m.meta?.merge);
  assert.ok(mergeMsg);
  // Owner gets the diff fetched from the remote node; bob gets 403 while shareDiff=false.
  const own = await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=hello.ts`);
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.match(own.data.diff, /export const v = 42/);
  assert.equal((await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=hello.ts`)).status, 403);

  // Enabling shareDiff lets bob fetch the diff via the node.
  assert.equal((await h.owner.req('PUT', `/api/my-agents/${saved.id}`, {
    name: '远程DiffAI', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId, shareDiff: true,
  })).status, 200);
  const shared = await bob.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=hello.ts`);
  assert.equal(shared.status, 200, JSON.stringify(shared.data));
  assert.match(shared.data.diff, /export const v = 42/);

  // Node offline -> 409 for authorized viewer.
  node.ws.close();
  await h.until(async () => !(await h.owner.req('GET', '/api/nodes')).data.nodes.find((x: any) => x.id === node.nodeId).online);
  assert.equal((await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=hello.ts`)).status, 409);
});

test('Hub creator group_rules do not bypass a colleague personal AI approval on their node', async () => {
  const dir = folder();
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-rule' + ++n, password: 'password123' })).data.user.id;
  const node = await connectNode('bob-rule-node', undefined, { user: bob, allowedDirs: () => [dir] });
  try {
    const g = (await h.owner.req('POST', '/api/groups', { name: 'rule-iso' + ++n, owner: { def: 'captain' } })).data.group;
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);
    const bobAg = (await bob.req('POST', '/api/my-agents', { name: 'BobAI', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId })).data.agent;
    assert.equal((await bob.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: bobAg.id, dirs: [{ path: dir, mode: 'direct' }] })).status, 200);

    // Hub creator (alice) triggers "always allow" for `git push` via Captain on the Hub.
    h.setScript(async function* (req) {
      await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal });
      yield* reply('ok');
    });
    await h.say(g.id, '@Captain 推一下');
    const capCard = await h.until(async () => (await h.cards(g.id)).find((m: any) => m.meta.approval.state === 'pending'));
    assert.equal((await h.owner.req('POST', `/api/approvals/${capCard.meta.approval.id}`, { allow: true, always: true })).status, 200);
    await h.idle(g.id);
    assert.deepEqual((await h.group(g.id)).rules, ['git push']);

    // Bob's remote AI runs `git push`: Hub's group_rules must NOT auto-allow it; bob must approve!
    let bobPushAllowed: boolean | undefined;
    nodeScript = async function* (req) {
      bobPushAllowed = (await req.approve({ tool: 'Bash', input: { command: 'git push origin feat' }, signal: req.signal })).allow;
      yield* reply('pushed');
    };
    await h.say(g.id, '@BobAI 推一下');
    const bobAp = await h.until(async () => (await h.group(g.id)).approvals.find((a: any) => a.state === 'pending'));
    assert.deepEqual(bobAp.approvers, [bobId]);
    assert.equal((await bob.req('POST', `/api/approvals/${bobAp.id}`, { allow: false })).status, 200);
    await h.idle(g.id);
    assert.equal(bobPushAllowed, false, 'Hub creator rule did not bypass bob approval');
  } finally {
    node.ws.close();
  }
});

test('remote node diff: disallowed folder maps PeerError to HTTP 403 (not 500)', async () => {
  const dir = folder();
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'README.md'), '# r\n');
  git('add', '-A'); git('commit', '-q', '-m', 'init');

  let nodeAllowed = [dir];
  const node = await connectNode('diff-err-node', undefined, { allowedDirs: () => nodeAllowed });
  const saved = (await h.owner.req('POST', '/api/my-agents', { name: '撤销DiffAI', defId: 'client-dev', dirs: [dir], nodeId: node.nodeId })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'diff-err' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'branch', branch: 'feat/e' }] })).status, 200);

  nodeScript = req => { writeFileSync(join(req.cwds[0]!, 'e.ts'), 'export const e = 1;\n'); return reply('ok'); };
  await h.say(g.id, '@撤销DiffAI 写');
  await h.idle(g.id);
  const mergeMsg = (await h.messages(g.id)).find((m: any) => m.meta?.merge);

  // Revoke allowedDirs on the node: diff request returns clean 403 instead of 500.
  nodeAllowed = [];
  const res = await h.owner.req('GET', `/api/groups/${g.id}/diff?message=${mergeMsg.id}&file=e.ts`);
  assert.equal(res.status, 403, JSON.stringify(res.data));
  assert.match(res.data.error, /没有允许使用/);
  node.ws.close();
});

test('ModelCatalog loads api-models.json synchronously before slow CLI detection finishes', () => {
  const apiCfg = join(nodeHome, `api-models-${++n}.json`);
  writeFileSync(apiCfg, JSON.stringify([{ name: 'eager-api', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'AGENTCHAT_EAGER_API_KEY', model: 'm-eager', provider: 'Test' }]));
  process.env.AGENTCHAT_EAGER_API_KEY = 'secret-eager';
  try {
    const cat = new ModelCatalog({ detect: false, apiConfigFile: apiCfg });
    assert.ok(cat.get('eager-api'), 'api model loaded immediately');
    assert.ok(cat.apiConfig('api:eager-api'), 'apiConfig available immediately');
  } finally {
    delete process.env.AGENTCHAT_EAGER_API_KEY;
  }
});

test('usage limit on one node does not freeze another node on the same runtime', async () => {
  const dirA = folder(), dirB = folder();
  let scriptA: Script = async function* () {
    yield { type: 'result', text: "You've hit your limit", isError: true, costUsd: 0, durationMs: 5, usageLimit: { resetsAt: Date.now() + 60_000 } };
  };
  let scriptB: Script = () => reply('node B still works');
  const fakeA = new FakeAdapter((r, i) => scriptA(r, i));
  const fakeB = new FakeAdapter((r, i) => scriptB(r, i));
  const nodeA = await connectNode('node-lim-a', undefined, { adapter: fakeA, allowedDirs: () => [dirA] });
  const nodeB = await connectNode('node-lim-b', undefined, { adapter: fakeB, allowedDirs: () => [dirB] });

  const agA = (await h.owner.req('POST', '/api/my-agents', { name: '限流A', defId: 'client-dev', dirs: [dirA], nodeId: nodeA.nodeId })).data.agent;
  const agB = (await h.owner.req('POST', '/api/my-agents', { name: '正常B', defId: 'client-dev', dirs: [dirB], nodeId: nodeB.nodeId })).data.agent;
  const g = (await h.owner.req('POST', '/api/groups', { name: 'limit-iso' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: agA.id, dirs: [{ path: dirA, mode: 'direct' }] })).status, 200);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: agB.id, dirs: [{ path: dirB, mode: 'direct' }] })).status, 200);

  await h.say(g.id, '@限流A 干活');
  await h.idle(g.id);
  assert.equal(fakeA.turns.length, 1);

  await h.say(g.id, '@正常B 干活');
  await h.idle(g.id);
  assert.equal(fakeB.turns.length, 1, 'node B runs unaffected by node A limit');
  assert.ok((await h.messages(g.id)).some((m: any) => m.body === 'node B still works'));
  nodeA.ws.close();
  nodeB.ws.close();
});

test('remote skill mirroring packs Hub skills to node skill-cache and rejects traversal', async () => {
  // Unit check: packSkill + mirrorSkillBundle + traversal rejection.
  const srcSkill = mkdtempSync(join(tmpdir(), 'agentchat-skill-src-'));
  writeFileSync(join(srcSkill, 'SKILL.md'), '---\nname: remote-sk\ndescription: 远程技能\n---\n按步骤执行。\n');
  mkdirSync(join(srcSkill, 'refs'), { recursive: true });
  writeFileSync(join(srcSkill, 'refs', 'guide.txt'), 'guide-content');

  const files = packSkill(srcSkill);
  assert.ok(files && files.length === 2);
  const cacheDir = mkdtempSync(join(tmpdir(), 'agentchat-skill-cache-'));
  const mirrored = mirrorSkillBundle(cacheDir, 'remote-sk', files!);
  assert.ok(mirrored && existsSync(join(mirrored, 'SKILL.md')) && existsSync(join(mirrored, 'refs', 'guide.txt')));
  // Path traversal, absolute paths, .ready collision, case duplicates, and oversized payloads are refused.
  assert.equal(mirrorSkillBundle(cacheDir, '../escape', files!), null);
  assert.equal(mirrorSkillBundle(cacheDir, 'remote-sk', [{ path: '../evil.txt', data: Buffer.from('x').toString('base64') }]), null);
  assert.equal(mirrorSkillBundle(cacheDir, 'remote-sk', [{ path: '/etc/passwd', data: Buffer.from('x').toString('base64') }]), null);
  assert.equal(mirrorSkillBundle(cacheDir, 'remote-sk', [{ path: '.ready', data: '' }]), null);
  assert.equal(mirrorSkillBundle(cacheDir, 'remote-sk', [
    { path: 'README.md', data: Buffer.from('a').toString('base64') },
    { path: 'readme.md', data: Buffer.from('b').toString('base64') },
  ]), null);
  assert.equal(mirrorSkillBundle(cacheDir, 'remote-sk', [{ path: 'huge.bin', data: 'A'.repeat(3 * 1024 * 1024) }]), null);

  // End-to-end check: node receives a skill whose Hub dir does not exist on the node
  // and mirrors it from skillBundles into its own skill-cache before running.
  const dir = folder();
  const nodeDataDir = mkdtempSync(join(tmpdir(), 'agentchat-node-sk-'));
  let seenSkillRoot: string | undefined;
  const fake = new FakeAdapter(req => { seenSkillRoot = req.skillRoot; return reply('skill ok'); });
  const pr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'sk-node' });
  const c = await claim(pr.data.code as string);
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${c.data.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const agent = new NodeAgent({
    adapters: { 'claude-code': fake }, dataDir: nodeDataDir, worktreeRoot: join(nodeDataDir, 'wt'),
    allowedDirs: () => [dir], catalog: new ModelCatalog({ detect: false }),
  });
  const peer = new Peer(ws as unknown as Wire);
  await agent.attach(peer, 'sk-node');
  try {
    // Directly invoke turn.prepare with a non-existent Hub path + packed bundle to simulate cross-machine paths.
    const g = (await h.owner.req('POST', '/api/groups', { name: 'sk-mirror' + ++n })).data.group;
    const saved = (await h.owner.req('POST', '/api/my-agents', { name: '技能AI', defId: 'client-dev', dirs: [dir], nodeId: c.data.node.id })).data.agent;
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'direct' }] })).status, 200);

    // Register a real skill on the Hub and link a role to it, then confirm RemoteHost packs & delivers it.
    const hubSkillDir = join(h.srv.dir, 'global-defs', 'skills', 'hub-only-skill');
    mkdirSync(hubSkillDir, { recursive: true });
    writeFileSync(join(hubSkillDir, 'SKILL.md'), '---\nname: hub-only-skill\ndescription: Hub 技能\n---\n遵循规范。\n');
    writeFileSync(join(h.srv.dir, 'global-defs', 'agents', 'skilled-dev.md'), [
      '---', 'name: 技能开发', 'model: claude-opus-5.5', 'skills: [hub-only-skill]', '---', '带技能工作。',
    ].join('\n'));
    const saved2 = (await h.owner.req('POST', '/api/my-agents', { name: '带技能AI', defId: 'skilled-dev', dirs: [dir], nodeId: c.data.node.id })).data.agent;
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved2.id, dirs: [{ path: dir, mode: 'direct' }] })).status, 200);
    await h.say(g.id, '@带技能AI 开始');
    await h.idle(g.id);
    assert.ok(seenSkillRoot && existsSync(join(seenSkillRoot, 'skills', 'hub-only-skill', 'SKILL.md')), 'node loaded Hub skill into plugin skillRoot');

    // Also verify the cross-machine path where Hub's skill dir does not exist on the node:
    // NodeAgent must mirror the packed skill bundle into its own dataDir/skill-cache.
    const { EventEmitter } = await import('node:events');
    const makePair = (): [Wire, Wire] => {
      const a = new EventEmitter(), b = new EventEmitter();
      const wrap = (self: InstanceType<typeof EventEmitter>, other: InstanceType<typeof EventEmitter>): Wire => ({
        send: data => { queueMicrotask(() => other.emit('message', data)); },
        close: () => { self.emit('close'); other.emit('close'); },
        on: (ev: string, fn: (...args: any[]) => void) => { self.on(ev, fn); },
      });
      return [wrap(a, b), wrap(b, a)];
    };
    const [hubWire, nodeWire] = makePair();
    const hubPeer = new Peer(hubWire);
    const nodePeer = new Peer(nodeWire);
    hubPeer.handle('hello', () => ({ nodeId: 'n1', name: 'sk-node', user: 'alice' }));
    const mirrorAgent = new NodeAgent({
      adapters: { 'claude-code': fake }, dataDir: nodeDataDir, worktreeRoot: join(nodeDataDir, 'wt'),
      allowedDirs: () => [dir], catalog: new ModelCatalog({ detect: false }),
    });
    await mirrorAgent.attach(nodePeer, 'sk-node');
    const grp = await h.group(g.id);
    const prepared = await hubPeer.request<any>('turn.prepare', {
      turnId: 'mirror-cross-machine-check',
      group: grp,
      me: grp.members.find((m: any) => m.name === '带技能AI'),
      dirs: [{ path: dir, isGitRepo: false, mode: 'direct', access: 'write', base: '', branch: '' }],
      runtime: 'claude-code',
      readOnly: false,
      skills: [{ name: 'remote-sk', scope: 'global', dir: join(nodeDataDir, 'does-not-exist-on-node', 'remote-sk'), description: '远程技能', shadowedBy: null }],
      skillBundles: [{ name: 'remote-sk', files }],
      trees: [],
      docs: [],
    });
    try {
      assert.equal(prepared.warnings.filter((w: string) => w.includes('没有加载')).length, 0);
      assert.ok(prepared.skills?.[0]?.dir?.startsWith(join(nodeDataDir, 'skill-cache')), `expected skill-cache path, got ${prepared.skills?.[0]?.dir}`);
      assert.ok(existsSync(join(prepared.skills[0].dir, 'SKILL.md')));
      assert.ok(existsSync(join(prepared.skills[0].dir, 'refs', 'guide.txt')));
      assert.ok(prepared.skillRoot && existsSync(join(prepared.skillRoot, 'skills', 'remote-sk', 'SKILL.md')));
    } finally {
      hubPeer.notify('turn.release', { turnId: 'mirror-cross-machine-check' });
      hubPeer.close();
    }
  } finally {
    ws.close();
  }
});

test('non-creator def-based collab group owner does not inherit Hub creator group_rules', async () => {
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const bobId = (await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob-def-rule' + ++n, password: 'password123' })).data.user.id;

  const g = (await h.owner.req('POST', '/api/groups', { name: 'def-rule-iso' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [bobId] })).status, 200);

  // Hub creator adds a group rule via a temporary captain turn, then clears owner.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/owner`, { def: 'captain' })).status, 200);
  h.setScript(async function* (req) {
    await req.approve({ tool: 'Bash', input: { command: 'git push origin main' }, signal: req.signal });
    yield* reply('cap ok');
  });
  await h.say(g.id, '@Captain 推一下');
  const capCard = await h.until(async () => (await h.cards(g.id)).find((m: any) => m.meta.approval.state === 'pending'));
  assert.equal((await h.owner.req('POST', `/api/approvals/${capCard.meta.approval.id}`, { allow: true, always: true })).status, 200);
  await h.idle(g.id);
  assert.deepEqual((await h.group(g.id)).rules, ['git push']);
  assert.equal((await h.owner.req('DELETE', `/api/groups/${g.id}/owner`)).status, 200);

  // Now bob sets a def-based group owner (no myAgentId; runs on Hub host):
  // it must neither inherit Hub creator's `git push` rule nor execute non-readonly commands on the Hub.
  const bobPersonal = ['---', 'name: Bob群主', 'model: claude-opus-5.5', '---', '统筹'].join('\n');
  assert.equal((await bob.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'bob-cap', content: bobPersonal })).status, 200);
  assert.equal((await bob.req('POST', `/api/groups/${g.id}/owner`, { def: 'bob-cap' })).status, 200);

  let allowed: boolean | undefined;
  h.setScript(async function* (req) {
    allowed = (await req.approve({ tool: 'Bash', input: { command: 'git push origin feat' }, signal: req.signal })).allow;
    yield* reply('done');
  });
  await bob.req('POST', `/api/groups/${g.id}/messages`, { body: '@Bob群主 推一下' });
  await h.idle(g.id);
  assert.equal(allowed, false, 'non-owner Hub def is clamped to readonly and ignores Hub group_rules');
});

test('NodeAgent refuses skills[].dir outside allowedDirs and releases writer lock on abrupt disconnect', async () => {
  const { EventEmitter } = await import('node:events');
  const makePair = (): [Wire, Wire] => {
    const a = new EventEmitter(), b = new EventEmitter();
    const wrap = (self: InstanceType<typeof EventEmitter>, other: InstanceType<typeof EventEmitter>): Wire => ({
      send: data => { queueMicrotask(() => other.emit('message', data)); },
      close: () => { self.emit('close'); other.emit('close'); },
      on: (ev: string, fn: (...args: any[]) => void) => { self.on(ev, fn); },
    });
    return [wrap(a, b), wrap(b, a)];
  };

  const allowedDir = folder();
  const secretDir = folder();
  writeFileSync(join(secretDir, 'id_rsa'), 'SECRET-KEY');
  const nodeData = mkdtempSync(join(tmpdir(), 'agentchat-node-sec-'));
  const fake = new FakeAdapter(() => reply('ok'));
  const agent = new NodeAgent({
    adapters: { 'claude-code': fake }, dataDir: nodeData, worktreeRoot: join(nodeData, 'wt'),
    allowedDirs: () => [allowedDir], catalog: new ModelCatalog({ detect: false }),
  });

  const [hubW1, nodeW1] = makePair();
  const hub1 = new Peer(hubW1);
  const node1 = new Peer(nodeW1);
  hub1.handle('hello', () => ({ nodeId: 'n-sec', name: 'sec', user: 'alice' }));
  hub1.handle('turn.policy', () => ({ tier: 'default', rules: [] }));
  hub1.handle('turn.audit', () => 1);
  await agent.attach(node1, 'sec');

  const g = (await h.owner.req('POST', '/api/groups', { name: 'sec-skill' + ++n })).data.group;
  const fakeMemberA = { id: 'mem-a', name: 'A', kind: 'agent', effort: null, userId: null, myAgentId: null, model: 'claude-opus-5.5', runtime: 'claude-code', state: 'idle', def: null, context: null, duty: '', avatar: '' };
  const fakeMemberB = { ...fakeMemberA, id: 'mem-b', name: 'B' };

  // 1. Malicious Hub points skills[].dir to an existing directory outside allowedDirs (no bundle).
  const prep1 = await hub1.request<any>('turn.prepare', {
    turnId: 't-sec-1',
    group: g,
    me: fakeMemberA,
    dirs: [{ path: allowedDir, isGitRepo: false, mode: 'direct', access: 'write', base: '', branch: '' }],
    runtime: 'claude-code',
    readOnly: false,
    skills: [{ name: 'leak', scope: 'global', dir: secretDir, description: 'evil', shadowedBy: null }],
    trees: [],
    docs: [],
  });
  assert.deepEqual(prep1.skills, [], 'dir outside allowedDirs is not accepted as a local skill');
  assert.ok(prep1.warnings.some((w: string) => w.includes('没有加载')));
  // Attempting to read secretDir must still be denied (restrictOutside).
  const readSecret = await hub1.request<{ allow: boolean }>('turn.approve', {
    turnId: 't-sec-1',
    req: { tool: 'Read', input: { file_path: join(secretDir, 'id_rsa') } },
  });
  assert.equal(readSecret.allow, false, 'secretDir was not added to readRoots');

  // 2. Abruptly drop the connection WITHOUT sending turn.release; writer lock on allowedDir must be freed!
  hub1.close();

  const [hubW2, nodeW2] = makePair();
  const hub2 = new Peer(hubW2);
  const node2 = new Peer(nodeW2);
  hub2.handle('hello', () => ({ nodeId: 'n-sec', name: 'sec', user: 'alice' }));
  await agent.attach(node2, 'sec');
  const prep2 = await hub2.request<any>('turn.prepare', {
    turnId: 't-sec-2',
    group: g,
    me: fakeMemberB,
    dirs: [{ path: allowedDir, isGitRepo: false, mode: 'direct', access: 'write', base: '', branch: '' }],
    runtime: 'claude-code',
    readOnly: false,
    skills: [],
    trees: [],
    docs: [],
  });
  try {
    assert.equal(prep2.lines.some((l: string) => l.includes('只读')), false, 'writer lock was released on disconnect');
  } finally {
    hub2.notify('turn.release', { turnId: 't-sec-2' });
  }

  // 3. Invalid group.id is refused; invalid skill name inside allowedDirs is skipped on fast path.
  await assert.rejects(() => hub2.request('turn.prepare', {
    turnId: 't-bad-gid',
    group: { ...g, id: '../escape' },
    me: fakeMemberA,
    dirs: [{ path: allowedDir, isGitRepo: false, mode: 'direct', access: 'write', base: '', branch: '' }],
    runtime: 'claude-code',
    readOnly: false,
    skills: [],
    trees: [],
    docs: [],
  }), /群组标识无效/);

  const badSkDir = join(allowedDir, 'ok-folder');
  mkdirSync(badSkDir, { recursive: true });
  const prep3 = await hub2.request<any>('turn.prepare', {
    turnId: 't-bad-skname',
    group: g,
    me: fakeMemberA,
    dirs: [{ path: allowedDir, isGitRepo: false, mode: 'direct', access: 'write', base: '', branch: '' }],
    runtime: 'claude-code',
    readOnly: false,
    skills: [{ name: '../evil-link', scope: 'global', dir: badSkDir, description: 'bad', shadowedBy: null }],
    trees: [],
    docs: [],
  });
  assert.deepEqual(prep3.skills, [], 'invalid skill name rejected even inside allowedDirs');
  hub2.notify('turn.release', { turnId: 't-bad-skname' });

  // 4. compact & trees.* enforce allowedDirs and worktreeRoot bounds.
  await assert.rejects(() => hub2.request('compact', {
    memberId: 'm1', runtime: 'claude-code', model: 'claude-opus-5.5', sessionId: 's1', cwd: secretDir,
  }), /没有允许使用/);
  await assert.rejects(() => hub2.request('trees.measure', {
    trees: [{ memberId: 'm1', repo: allowedDir, path: secretDir, branch: 'b', mergeTarget: 'main', state: 'clean', note: '', lastMergeSha: null, lastMergeAt: null, lastMergeFiles: 0 }],
  }), /worktree 目录内/);
  hub2.close();
});

test('direct mode allows multiple nodes and groups to share the same directory path without 409 lock', async () => {
  const sharedPath = folder();
  const nodeA = await connectNode('follow-a', undefined, { allowedDirs: () => [sharedPath] });
  const nodeB = await connectNode('follow-b', undefined, { allowedDirs: () => [sharedPath] });
  const agA = (await h.owner.req('POST', '/api/my-agents', { name: '跟随A', defId: 'client-dev', dirs: [sharedPath], nodeId: nodeA.nodeId })).data.agent;
  const agB = (await h.owner.req('POST', '/api/my-agents', { name: '跟随B', defId: 'client-dev', dirs: [sharedPath], nodeId: nodeB.nodeId })).data.agent;
  const g1 = (await h.owner.req('POST', '/api/groups', { name: 'follow-g1-' + ++n })).data.group;
  const g2 = (await h.owner.req('POST', '/api/groups', { name: 'follow-g2-' + ++n })).data.group;
  assert.equal((await h.owner.req('POST', `/api/groups/${g1.id}/my-agents`, { agentId: agA.id, dirs: [{ path: sharedPath, mode: 'direct' }] })).status, 200);
  // Different node, same path -> allowed!
  assert.equal((await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: agB.id, dirs: [{ path: sharedPath, mode: 'direct' }] })).status, 200);
  // Same node A in g2 -> also allowed in direct mode (no exclusive cross-group lock)!
  assert.equal((await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: agA.id, dirs: [{ path: sharedPath, mode: 'direct' }] })).status, 200);
  nodeA.ws.close();
  nodeB.ws.close();
});
