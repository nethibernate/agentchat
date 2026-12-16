import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A fake lark-cli: prints its arguments and whether it can see the user's
// environment; exits 1 when asked to fail. Set before lark.ts looks it up.
const dir = mkdtempSync(join(tmpdir(), 'lark-'));
const fake = join(dir, 'lark-cli.mjs');
writeFileSync(fake, [
  'const args = process.argv.slice(2);',
  'console.log(JSON.stringify({ args, cwd: process.cwd(), secret: process.env.AGENTCHAT_TEST_SECRET ?? null }));',
  'if (args.includes("fail")) { console.error("token_missing"); process.exit(1); }',
].join('\n'));
process.env.AGENTCHAT_LARK_CLI = fake;
process.env.AGENTCHAT_TEST_SECRET = 'should-not-leak';

const { larkCli, larkTool, larkCommandLine } = await import('../src/agents/lark.ts');
const tag = (n: string) => `【群工具 ${n}】`;
const signal = new AbortController().signal;

test('lark_cli runs lark-cli here after the same approval a shell command needs, without AgentChat keys', async () => {
  assert.ok(larkCli());
  const asked: { tool: string; command: unknown }[] = [];
  const tool = larkTool({ cwd: dir, signal, approve: async r => { asked.push({ tool: r.tool, command: r.input.command }); return { allow: true }; } }, tag)!;
  assert.equal(tool.name, 'lark_cli');
  assert.match(tool.description, /不要在 shell 里运行 lark-cli/);
  const out = JSON.parse(await tool.run({ args: ['lark-cli', 'docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/a b'] }));
  assert.deepEqual(out.args, ['docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/a b']);   // a leading "lark-cli" is dropped; no shell quoting
  assert.equal(out.secret, null);
  assert.equal(asked.length, 1);
  assert.match(asked[0]!.tool, /^(PowerShell|Bash)$/);
  assert.equal(asked[0]!.command, "lark-cli docs +fetch --doc 'https://x.feishu.cn/wiki/a b'");
});

test('lark_cli: a refusal does not run it; a failing run reports the exit code and output', async () => {
  const refused = larkTool({ cwd: dir, signal, approve: async () => ({ allow: false, message: '本群是只读模式' }) }, tag)!;
  await assert.rejects(refused.run({ args: ['auth', 'status'] }), /只读模式/);
  const tool = larkTool({ cwd: dir, signal, approve: async () => ({ allow: true }) }, tag)!;
  await assert.rejects(tool.run({ args: ['fail'] }), /退出码 1[\s\S]*token_missing/);
});

test('command lines quote only what needs quoting', () => {
  assert.equal(larkCommandLine(['auth', 'login', '--scope', 'docx:document:readonly']), 'lark-cli auth login --scope docx:document:readonly');
  assert.equal(larkCommandLine(['im', '--text', "it's ok"]), "lark-cli im --text 'it''s ok'");
});

test('larkTool delegates execution to ctx.exec when provided (e.g. remote node host)', async () => {
  const seen: string[][] = [];
  const tool = larkTool({
    cwd: dir, signal,
    approve: async () => ({ allow: true }),
    exec: async args => { seen.push(args); return 'from-remote-node'; },
  }, tag)!;
  const res = await tool.run({ args: ['docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/abc'] });
  assert.equal(res, 'from-remote-node');
  assert.deepEqual(seen, [['docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/abc']]);
});

test('remote node executes lark_cli via turn.lark RPC in the node directory', async () => {
  const { mkdirSync } = await import('node:fs');
  const { default: WebSocket } = await import('ws');
  const { agentHarness } = await import('./harness.ts');
  const { FakeAdapter, callTool, reply } = await import('../src/agents/fake.ts');
  const { NodeAgent } = await import('../src/node/client.ts');
  const { ModelCatalog } = await import('../src/agents/catalog.ts');
  const { Peer } = await import('../src/node/peer.ts');

  const h = await agentHarness();
  const nodeDir = mkdtempSync(join(tmpdir(), 'lark-node-dir-'));
  const nodeHome = mkdtempSync(join(tmpdir(), 'lark-node-home-'));
  const defs = join(h.srv.dir, 'global-defs', 'agents');
  mkdirSync(defs, { recursive: true });
  writeFileSync(join(defs, 'feishu-dev.md'), '---\nname: 飞书助手\nmodel: claude-opus-5.5\n---\n帮查飞书');
  try {
    const pr = await h.owner.req('POST', '/api/nodes/pairing', { name: 'lark-pc' });
    const claim = await fetch(`${h.srv.base}/api/nodes/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
    }).then(r => r.json() as Promise<any>);
    const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claim.token}` } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });

    let toolOut: { ok: boolean; text: string } | undefined;
    const nodeFake = new FakeAdapter(async function* (req) {
      toolOut = await callTool(req, 'lark_cli', { args: ['docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/remote'] });
      yield* reply('fetched');
    });
    const agent = new NodeAgent({
      adapters: { 'claude-code': nodeFake }, dataDir: nodeHome, worktreeRoot: join(nodeHome, 'wt'),
      allowedDirs: () => [nodeDir], catalog: new ModelCatalog({ detect: false }),
    });
    await agent.attach(new Peer(ws as any), 'lark-pc');

    const ag = (await h.owner.req('POST', '/api/my-agents', { name: '节点飞书', defId: 'feishu-dev', dirs: [nodeDir], nodeId: claim.node.id, ceiling: 'full' })).data.agent;
    const g = (await h.owner.req('POST', '/api/groups', { name: 'lark-remote' })).data.group;
    assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { permission: 'full' })).status, 200);
    assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/my-agents`, { agentId: ag.id, dirs: [{ path: nodeDir, mode: 'follow' }] })).status, 200);

    await h.say(g.id, '@节点飞书 查文档');
    await h.idle(g.id);
    assert.equal(toolOut?.ok, true, toolOut?.text);
    const parsed = JSON.parse(toolOut!.text);
    assert.deepEqual(parsed.args, ['docs', '+fetch', '--doc', 'https://x.feishu.cn/wiki/remote']);
    assert.equal(parsed.cwd.toLowerCase(), nodeDir.toLowerCase(), 'ran in the remote node directory');
    ws.close();
  } finally {
    await h.srv.app.close();
  }
});
