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
