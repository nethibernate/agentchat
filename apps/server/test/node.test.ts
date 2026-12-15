import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FakeAdapter, callTool, reply, type Script } from '../src/agents/fake.ts';
import { NodeAgent } from '../src/node/client.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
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
async function connectNode(name = 'laptop' + ++n, catalog?: ModelCatalog) {
  const c = await claim(await pairCode(name));
  assert.equal(c.status, 200, JSON.stringify(c.data));
  const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${c.data.token}` } });
  await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
  const agent = new NodeAgent({
    adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'), allowedDirs: () => allowed,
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

  const g = (await h.owner.req('POST', '/api/groups', { name: 'remote' })).data.group;
  const r = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.data.agent.id, dirs: [{ path: dir, mode: 'follow' }] });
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
  const r = await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.data.agent.id, dirs: [{ path: dir, mode: 'follow' }], model: nodeOnly });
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
  const r2 = await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: saved2.data.agent.id, dirs: [{ path: dir2, mode: 'follow' }] });
  assert.equal(r2.status, 400);
  assert.match(r2.data.error, /codex-ghost/);

  // Whatever the page sends is recorded without the Hub checking it; the computer refuses when it runs.
  const ghost = { id: 'ghost', model: 'ghost', runtime: 'codex', provider: 'x', client: 'Codex CLI', efforts: [], defaultEffort: '' };
  const r3 = await h.owner.req('POST', `/api/groups/${g2.id}/my-agents`, { agentId: saved2.data.agent.id, dirs: [{ path: dir2, mode: 'follow' }], model: ghost });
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
  await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'follow' }] });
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
  await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: saved.id, dirs: [{ path: dir, mode: 'follow' }] });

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
