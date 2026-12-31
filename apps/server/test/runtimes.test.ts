import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { reply, callTool, type Script } from '../src/agents/fake.ts';
import type { AgentEvent, ApprovalRequest, GroupTool, TurnRequest } from '../src/agents/adapter.ts';
import { CodexAdapter, unwrapShell } from '../src/agents/codex.ts';
import { AcpAdapter, ACP_LIMITS } from '../src/agents/acp.ts';
import { ApiAdapter } from '../src/agents/api.ts';
import { agentHarness, TEST_MODELS } from './harness.ts';
import { startServer } from './helpers.ts';

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n)); });

const fixture = (f: string) => join(import.meta.dirname, 'fixtures', f);
const collect = async (it: AsyncIterable<AgentEvent>, onEvent?: (e: AgentEvent) => void) => {
  const out: AgentEvent[] = [];
  for await (const e of it) { out.push(e); onEvent?.(e); }
  return out;
};
const resultOf = (evs: AgentEvent[]) => evs.find(e => e.type === 'result') as Extract<AgentEvent, { type: 'result' }> | undefined;

function turnReq(over: Partial<TurnRequest> = {}): TurnRequest & { asks: ApprovalRequest[] } {
  const dir = mkdtempSync(join(tmpdir(), 'agentchat-rt-'));
  const asks: ApprovalRequest[] = [];
  const tool: GroupTool = { name: 'update_task', description: '【群工具 update_task】更新任务', shape: { id: z.number().int() }, run: async i => `updated #${i.id}` };
  return {
    runtime: 'codex', model: 'gpt-test', effort: 'low', cwds: [dir], editsAllowed: true, writableDirs: [dir],
    prompt: 'hi', systemAppend: 'sys', resumeId: null, signal: new AbortController().signal, budgetUsd: 1, tools: [tool],
    approve: async r => { asks.push(r); return { allow: true }; },
    ...over, asks,
  };
}

// ---- in a group ----

test('members on other runtimes join with their runtime, and the catalog lists them', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'codex-test', 'kiro-test']);
  const grp = await h.group(g.id);
  const by = (n: string) => grp.members.find((m: any) => m.name === n);
  assert.equal(by('claude-opus-5.5').runtime, 'claude-code');
  assert.equal(by('codex-test').runtime, 'codex');
  assert.equal(by('codex-test').effort, 'medium');
  assert.equal(by('kiro-test').runtime, 'acp:kiro');
  assert.equal(by('kiro-test').effort, '');

  // Effort only where the model has efforts.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${by('kiro-test').id}`, { effort: 'high' })).status, 400);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${by('codex-test').id}`, { effort: 'high' })).status, 200);

  const cat = (await h.owner.req('GET', '/api/agent-models')).data;
  assert.ok(cat.models.some((m: any) => m.id === 'codex-test' && m.runtime === 'codex'));
  assert.ok(cat.runtimes.some((r: any) => r.runtime === 'claude-code' && r.available));
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'no-such-model' }] })).status, 400);
});

test('a Codex member gets every group tool, but owner-only ones refuse it', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'codex-test']);
  let refusal = { ok: true, text: '' };
  script = async function* (req) {
    if (req.runtime === 'codex') {
      assert.deepEqual(req.tools.map(t => t.name).sort(), ['ask_human', 'confirm_doc', 'create_member', 'create_tasks', 'invite_member', 'list_docs', 'mark_done', 'read_doc', 'read_message', 'record_decision', 'set_duty', 'set_goal', 'stop_member', 'update_task', 'write_doc']);
      refusal = await callTool(req, 'mark_done', { summary: 'x' });
    }
    yield* reply('收到');
  };
  await h.say(g.id, '@codex-test 看一下');
  await h.idle(g.id);
  const codexTurn = h.fake.turns.find(t => t.runtime === 'codex')!;
  assert.equal(codexTurn.model, 'gpt-test');
  assert.equal(codexTurn.effort, 'medium');
  assert.deepEqual(codexTurn.writableDirs, codexTurn.cwds);
  assert.equal(refusal.ok, false);
  assert.match(refusal.text, /只有群主/);
  assert.notEqual((await h.group(g.id)).state, 'done');
});

test('an ACP member reaches the group tools over MCP at a per-turn URL', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'kiro-test']);
  let url = '';
  let names: string[] = [];
  let call: { isError?: boolean; text: string } = { text: '' };
  script = async function* (req) {
    if (req.runtime === 'acp:kiro') {
      url = req.toolsUrl ?? '';
      const client = new McpClient({ name: 'test', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(url)));
      names = (await client.listTools()).tools.map(t => t.name).sort();
      const r = await client.callTool({ name: 'update_task', arguments: { id: 999 } }) as { isError?: boolean; content: { text: string }[] };
      call = { isError: r.isError, text: r.content[0]!.text };
      await client.close();
    }
    yield* reply('好');
  };
  await h.say(g.id, '@kiro-test 看一下');
  await h.idle(g.id);
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[\w-]+$/);
  assert.deepEqual(names, ['ask_human', 'confirm_doc', 'create_member', 'create_tasks', 'invite_member', 'list_docs', 'mark_done', 'read_doc', 'read_message', 'record_decision', 'set_duty', 'set_goal', 'stop_member', 'update_task', 'write_doc']);
  assert.equal(call.isError, true); // task #999 does not exist
  // The URL dies with the turn.
  const after = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(after.status, 404);
  // Claude Code members get the tools in-process, not by URL.
  assert.equal(h.fake.turns.find(t => t.runtime === 'claude-code')?.toolsUrl, undefined);
});

test('a member whose runtime is not available here says so once, and nothing runs', async () => {
  const srv = await startServer({ adapters: { 'claude-code': h.fake }, extraModels: TEST_MODELS });
  try {
    const c = srv.client();
    await c.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
    const gid = (await c.req('POST', '/api/groups', { name: 'g' })).data.group.id;
    await c.req('POST', `/api/groups/${gid}/members`, { agents: [{ id: 'claude-opus-5.5', dirs: [srv.plain] }, { id: 'api-test', dirs: [srv.plain] }] });
    await c.req('POST', `/api/groups/${gid}/messages`, { body: '@api-test 你好' });
    await c.req('POST', `/api/groups/${gid}/messages`, { body: '@api-test 在吗' });
    const deadline = Date.now() + 3000;
    let sys: string[] = [];
    while (Date.now() < deadline) {
      sys = (await c.req('GET', `/api/groups/${gid}/messages?limit=100`)).data.messages.filter((m: any) => m.kind === 'system').map((m: any) => m.body);
      if (sys.some(b => b.includes('不可用'))) break;
      await new Promise(r => setTimeout(r, 30));
    }
    await new Promise(r => setTimeout(r, 200));
    sys = (await c.req('GET', `/api/groups/${gid}/messages?limit=100`)).data.messages.filter((m: any) => m.kind === 'system').map((m: any) => m.body);
    assert.equal(sys.filter(b => b.includes('api-test 的运行方式')).length, 1);
    assert.ok(!h.fake.turns.some(t => t.runtime.startsWith('api:')));
  } finally {
    await srv.app.close();
  }
});

// ---- Codex app-server ----

test('unwrapShell sees through the shell wrappers Codex reports', () => {
  assert.deepEqual(unwrapShell('"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'git status\''), { tool: 'PowerShell', command: 'git status' });
  assert.deepEqual(unwrapShell('pwsh -NoProfile -Command "npm test"'), { tool: 'PowerShell', command: 'npm test' });
  assert.deepEqual(unwrapShell("/bin/bash -lc 'rm -rf build'"), { tool: 'Bash', command: 'rm -rf build' });
  assert.deepEqual(unwrapShell('ls -la'), { tool: 'Bash', command: 'ls -la' });
  // Live Codex on Windows: POSIX-quoted, with ' inside the script as '"'"'.
  const live = `C:\\Users\\a\\AppData\\Local\\Microsoft\\WindowsApps\\pwsh.exe -Command 'node strings.test.js; node -e "require('"'"'./strings'"'"')"; git status --short'`;
  assert.deepEqual(unwrapShell(live), { tool: 'PowerShell', command: `node strings.test.js; node -e "require('./strings')"; git status --short` });
  assert.deepEqual(unwrapShell(`'C:\\Program Files\\PowerShell\\7\\pwsh.exe' -NoProfile -Command 'Get-Content a.txt'`), { tool: 'PowerShell', command: 'Get-Content a.txt' });
});

const codex = () => new CodexAdapter({ command: process.execPath, args: [fixture('fake-codex.mjs')] });

test('Codex: approvals, dynamic tools, refusal reasons, skills and usage', async () => {
  const req = turnReq({ skillRoot: join(tmpdir(), 'skill-root') });
  req.approve = async r => {
    req.asks.push(r);
    return r.tool === 'PowerShell' && r.input.command === 'npm test' ? { allow: true } : { allow: false, message: '请改工作副本' };
  };
  const evs = await collect(codex().run(req));
  assert.deepEqual(evs[0], { type: 'session', id: 'th-1' });
  assert.deepEqual(req.asks.map(a => [a.tool, a.input.command ?? a.input.file_path]), [['PowerShell', 'npm test'], ['Write', join(req.cwds[0]!, 'notes.txt')]]);
  const calls = evs.filter(e => e.type === 'tool_call').map(e => (e as any).name);
  assert.deepEqual(calls, ['PowerShell', 'mcp__agentchat__update_task', 'Write']);
  const okBy = Object.fromEntries(evs.filter(e => e.type === 'tool_result').map(e => [(e as any).id, (e as any).ok]));
  assert.deepEqual(okBy, { c1: true, d1: true, f1: false });
  const textBy = Object.fromEntries(evs.filter(e => e.type === 'tool_result').map(e => [(e as any).id, (e as any).text]));
  assert.deepEqual(textBy, { c1: '12 passing\n', d1: 'updated #7', f1: '' }, 'what each step returned');
  const r = resultOf(evs)!;
  assert.equal(r.isError, false);
  assert.match(r.text, /cmd=accept file=decline tool=updated #7 tools=update_task:id steer=（AgentChat）刚才的操作被拒绝：请改工作副本/);
  assert.equal(r.usageText, '1.2k 输入（缓存 200） · 300 输出 tokens');
  assert.ok(r.text.endsWith(` roots=${join(tmpdir(), 'skill-root', 'skills')}`), r.text);
  assert.ok(evs.some(e => e.type === 'text_delta' && e.text === '正在检查'));
});

test('Codex: a lost thread asks the runner to start fresh', async () => {
  const evs = await collect(codex().run(turnReq({ resumeId: 'missing' })));
  const last = evs.at(-1)!;
  assert.equal(last.type, 'error');
  assert.equal((last as any).resumeFailed, true);
});

test('Codex: stop interrupts the turn', async () => {
  const ac = new AbortController();
  process.env.FAKE_MODE = 'hang';
  try {
    const evs = await collect(codex().run(turnReq({ signal: ac.signal })), e => { if (e.type === 'text_delta') ac.abort(); });
    assert.deepEqual(evs.at(-1), { type: 'error', message: '已被停止' });
  } finally {
    delete process.env.FAKE_MODE;
  }
});

// ---- ACP (Kiro) ----

const acp = () => new AcpAdapter({ fake: { label: 'Fake', command: process.execPath, args: [fixture('fake-acp.mjs')], modelFlag: '--model' } });

test('ACP: permission options, group tools, MCP server, credits', async () => {
  const req = turnReq({ runtime: 'acp:fake', model: 'm-x', toolsUrl: 'http://127.0.0.1:1/mcp/t' });
  const evs = await collect(acp().run(req));
  assert.deepEqual(evs[0], { type: 'session', id: 'sess-1' });
  // npm test went to the group; the group tool did not; a command that merely
  // names a group tool is still a command.
  assert.deepEqual(req.asks.map(a => [a.tool, a.input.command]), [['Bash', 'npm test'], ['Bash', 'grep -r update_task .']]);
  assert.deepEqual(evs.filter(e => e.type === 'tool_call').map(e => (e as any).name), ['Bash', 'mcp__agentchat__update_task', 'Bash']);
  const r = resultOf(evs)!;
  // allow_once, never allow_always; standing instructions open a fresh session.
  assert.equal(r.text, 'perm=yes group=ok model=m-x mcp=http:agentchat opens=sys guide=false');
  assert.equal(r.usageText, '0.050 credits');
});

test('ACP (Antigravity shapes): model and effort as config options, its own files, call_mcp_tool, token usage', async () => {
  const own = join(tmpdir(), 'agy-own', 'mcp');
  let prepared = 0;
  const adapter = new AcpAdapter({ fake: {
    label: 'Fake agy', command: process.execPath, args: [fixture('fake-acp.mjs')], prepare: () => { prepared++; }, ownFiles: () => own,
  } });
  process.env.FAKE_MODE = 'agy';
  process.env.FAKE_OWN_FILE = join(own, 'agentchat', 'update_task.json');
  try {
    const req = turnReq({ runtime: 'acp:fake', model: 'g-pro', effort: 'high', toolsUrl: 'http://127.0.0.1:1/mcp/t' });
    const evs = await collect(adapter.run(req));
    assert.equal(prepared, 1);
    // Reading its tool description and calling the group tool need nobody;
    // the command and the write go to the group, read from capitalised inputs.
    assert.deepEqual(req.asks.map(a => [a.tool, a.input.command ?? a.input.file_path]), [['Bash', 'npm test'], ['Write', join(req.cwds[0]!, 'out.txt')]]);
    assert.deepEqual(evs.filter(e => e.type === 'tool_call').map(e => [(e as any).name, (e as any).input]),
      [['Read', { file_path: process.env.FAKE_OWN_FILE }], ['mcp__agentchat__update_task', { id: 3, note: 'x' }], ['Bash', { command: 'npm test' }], ['Write', { file_path: join(req.cwds[0]!, 'out.txt') }]]);
    const r = resultOf(evs)!;
    assert.equal(r.text, 'agy=allow,allow,allow,allow cfg=model=g-pro,thought_level=high');
    assert.equal(r.usageText, '4.5k 输入（缓存 3.0k） · 200 输出 tokens');
  } finally {
    delete process.env.FAKE_MODE;
    delete process.env.FAKE_OWN_FILE;
  }
});

test('ACP: without MCP the group tools are offered as text calls', async () => {
  process.env.FAKE_MODE = 'nomcp';
  try {
    const evs = await collect(acp().run(turnReq({ runtime: 'acp:fake', toolsUrl: 'http://127.0.0.1:1/mcp/t' })));
    assert.match(resultOf(evs)!.text, /guide=true$/);
    // And when the agent has no URL at all.
    delete process.env.FAKE_MODE;
    const noUrl = await collect(acp().run(turnReq({ runtime: 'acp:fake' })));
    assert.match(resultOf(noUrl)!.text, /mcp= opens=sys guide=true$/);
  } finally {
    delete process.env.FAKE_MODE;
  }
});

test('text calls: parsed out of the reply, run with the member\'s own tools', async () => {
  const { parseTextTools } = await import('../src/agents/group-tools.ts');
  const p = parseTextTools('做完了。\n\n```agentchat\nupdate_task {"id": 2,\n  "status": "done", "note": "含 } 的备注"}\nmark_done {"summary": "ok"}\nstop_member {bad json\n```\n');
  assert.equal(p.rest, '做完了。');
  assert.deepEqual(p.calls.slice(0, 2).map(c => [c.name, c.input]), [['update_task', { id: 2, status: 'done', note: '含 } 的备注' }], ['mark_done', { summary: 'ok' }]]);
  assert.ok(p.calls[2]!.error);

  const g = await h.newGroup(['claude-opus-5.5', 'kiro-test']);
  script = async function* (req) {
    if (req.runtime === 'acp:kiro') {
      yield* reply('改好了 @claude-opus-5.5\n\n```agentchat\nupdate_task {"id": 1, "status": "done"}\nmark_done {"summary": "越权"}\n```');
      return;
    }
    if (req.prompt.includes('需求：改 x')) await callTool(req, 'create_tasks', { tasks: [{ title: '改 x', assignee: 'kiro-test' }] });
    yield* reply('收到');
  };
  await h.say(g.id, '需求：改 x');
  await h.idle(g.id);
  await h.say(g.id, '@kiro-test 做 #1');
  await h.idle(g.id);
  const grp = await h.group(g.id);
  assert.equal(grp.tasks[0].status, 'done');
  assert.notEqual(grp.state, 'done'); // mark_done is owner-only
  const ms = await h.messages(g.id);
  const kiroMsg = ms.filter(m => m.senderId === g.member('kiro-test').id).at(-1);
  assert.equal(kiroMsg.body, '改好了 @claude-opus-5.5');
  assert.deepEqual(kiroMsg.meta.tools.map((t: any) => [t.name, t.status]), [['更新任务', 'ok'], ['标记完成', 'error']]);
  assert.ok(ms.some(m => m.kind === 'system' && m.body.startsWith('⚠ kiro-test 的群工具调用没有成功：mark_done')));
});

test('ACP: a loaded session ignores replayed history; a lost one starts fresh', async () => {
  const evs = await collect(acp().run(turnReq({ runtime: 'acp:fake', resumeId: 'sess-1' })));
  const r = resultOf(evs)!;
  assert.match(r.text, /opens=hi guide=true$/);
  assert.ok(!evs.some(e => e.type === 'text_delta' && e.text.includes('OLD')));

  const lost = await collect(acp().run(turnReq({ runtime: 'acp:fake', resumeId: 'missing' })));
  assert.equal((lost.at(-1) as any).resumeFailed, true);

  const denied = turnReq({ runtime: 'acp:fake' });
  denied.approve = async () => ({ allow: false });
  assert.match(resultOf(await collect(acp().run(denied)))!.text, /perm=no/);

  // When an ACP agent aborts silently right after a permission denial, report
  // which command was blocked and why instead of returning an empty reply.
  process.env.FAKE_MODE = 'deny-silent';
  try {
    const silentReq = turnReq({ runtime: 'acp:fake' });
    silentReq.approve = async () => ({ allow: false, message: '超出工作区' });
    const silentText = resultOf(await collect(acp().run(silentReq)))!.text;
    assert.match(silentText, /被权限规则拦截/);
    assert.match(silentText, /node --check foo\.js/);
    assert.match(silentText, /超出工作区/);
  } finally {
    delete process.env.FAKE_MODE;
  }

  process.env.FAKE_MODE = 'deny-after-text';
  try {
    const afterReq = turnReq({ runtime: 'acp:fake' });
    afterReq.approve = async () => ({ allow: false, message: '只读目录' });
    const afterText = resultOf(await collect(acp().run(afterReq)))!.text;
    assert.match(afterText, /^准备检查语法。/);
    assert.match(afterText, /node --check foo\.js/);
    assert.match(afterText, /只读目录/);
  } finally {
    delete process.env.FAKE_MODE;
  }

  // If the agent recovers and runs a subsequent allowed tool, do not blame the earlier denial.
  process.env.FAKE_MODE = 'deny-then-allow';
  try {
    const recoverReq = turnReq({ runtime: 'acp:fake' });
    recoverReq.approve = async r => (r.input.command === 'ls' ? { allow: true } : { allow: false, message: '旧拦截' });
    const recoverText = resultOf(await collect(acp().run(recoverReq)))!.text;
    assert.equal(recoverText, '');
  } finally {
    delete process.env.FAKE_MODE;
  }
});

test('ACP: stop cancels the prompt', async () => {
  const ac = new AbortController();
  process.env.FAKE_MODE = 'hang';
  try {
    const evs = await collect(acp().run(turnReq({ runtime: 'acp:fake', signal: ac.signal })), e => { if (e.type === 'text_delta') ac.abort(); });
    assert.deepEqual(evs.at(-1), { type: 'error', message: '已被停止' });
  } finally {
    delete process.env.FAKE_MODE;
  }
});

test('ACP: an agent that ignores the cancel is closed after a grace period', async () => {
  const ac = new AbortController();
  const grace = ACP_LIMITS.cancelGraceMs;
  ACP_LIMITS.cancelGraceMs = 150;
  process.env.FAKE_MODE = 'deaf';
  try {
    const t0 = Date.now();
    const evs = await collect(acp().run(turnReq({ runtime: 'acp:fake', signal: ac.signal })), e => { if (e.type === 'text_delta') ac.abort(); });
    assert.deepEqual(evs.at(-1), { type: 'error', message: '已被停止' });
    assert.ok(Date.now() - t0 < 5000, 'ended soon after the grace period');
  } finally {
    delete process.env.FAKE_MODE;
    ACP_LIMITS.cancelGraceMs = grace;
  }
});

// ---- OpenAI-compatible API ----

test('API model: file tools go through approvals, the conversation persists', async () => {
  const bodies: any[] = [];
  const sse = (chunks: unknown[]) => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const server: Server = createServer((rq, rs) => {
    let raw = '';
    rq.on('data', d => (raw += d));
    rq.on('end', () => {
      const body = JSON.parse(raw);
      bodies.push(body);
      assert.equal(rq.headers.authorization, 'Bearer test-key');
      const last = body.messages.at(-1);
      rs.writeHead(200, { 'content-type': 'text/event-stream' });
      if (last.role === 'user' && body.messages.filter((m: any) => m.role === 'user').length === 1) {
        // Ask for two tools; the arguments arrive in pieces, as real APIs stream them.
        rs.end(sse([
          { choices: [{ delta: { content: '我来写文件。' } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'write_file', arguments: '{"path":"out.txt",' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"content":"hello"}' } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', type: 'function', function: { name: 'run_command', arguments: '{"command":"git push"}' } }] } }] },
          { choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50 } },
        ]));
      } else {
        rs.end(sse([{ choices: [{ delta: { content: '写好了' } }] }, { choices: [], usage: { prompt_tokens: 1200, completion_tokens: 10 } }]));
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENTCHAT_TEST_KEY = 'test-key';
  try {
    const sessions = mkdtempSync(join(tmpdir(), 'agentchat-api-'));
    const api = new ApiAdapter({ apiConfig: () => ({ name: 'api-test', baseUrl: `http://127.0.0.1:${port}/v1/`, apiKeyEnv: 'AGENTCHAT_TEST_KEY', model: 'm1' }) }, sessions);
    const req = turnReq({ runtime: 'api:api-test', model: 'm1', effort: '' });
    req.approve = async r => { req.asks.push(r); return r.tool === 'Bash' ? { allow: false, message: '不允许 push' } : { allow: true }; };
    const evs = await collect(api.run(req));
    const sid = (evs[0] as any).id as string;
    assert.equal(readFileSync(join(req.cwds[0]!, 'out.txt'), 'utf8'), 'hello');
    assert.deepEqual(req.asks.map(a => [a.tool, a.input.file_path ?? a.input.command]), [['Write', join(req.cwds[0]!, 'out.txt')], ['Bash', 'git push']]);
    assert.deepEqual(evs.filter(e => e.type === 'tool_result').map(e => (e as any).ok), [true, false]);
    const r = resultOf(evs)!;
    assert.equal(r.text, '写好了');
    assert.equal(r.usageText, '2.2k 输入 · 60 输出 tokens');
    // Tool results went back to the model, including the refusal reason.
    const toolMsgs = bodies[1].messages.filter((m: any) => m.role === 'tool').map((m: any) => m.content);
    assert.match(toolMsgs[0], /已写入/);
    assert.equal(toolMsgs[1], '不允许 push');
    assert.ok(bodies[0].tools.some((t: any) => t.function.name === 'update_task'));
    assert.ok(existsSync(join(sessions, `${sid}.json`)));

    // The next turn continues the same conversation.
    const again = await collect(api.run(turnReq({ runtime: 'api:api-test', model: 'm1', effort: '', resumeId: sid, prompt: '再看看' })));
    assert.equal((again[0] as any).id, sid);
    const roles = bodies[2].messages.map((m: any) => m.role);
    assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'tool', 'assistant', 'user']);
  } finally {
    delete process.env.AGENTCHAT_TEST_KEY;
    server.close();
  }
});

test('API model: run_command forwards cwd and blockedPath to approve()', async () => {
  const sse = (chunks: unknown[]) => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const outsideDir = mkdtempSync(join(tmpdir(), 'agentchat-api-outside-'));
  const server: Server = createServer((rq, rs) => {
    let raw = '';
    rq.on('data', d => (raw += d));
    rq.on('end', () => {
      const body = JSON.parse(raw);
      rs.writeHead(200, { 'content-type': 'text/event-stream' });
      if (body.messages.at(-1).role === 'user') {
        rs.end(sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'ls', cwd: outsideDir }) } }] } }] },
        ]));
      } else {
        rs.end(sse([{ choices: [{ delta: { content: 'done' } }] }]));
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENTCHAT_TEST_KEY = 'test-key';
  try {
    const sessions = mkdtempSync(join(tmpdir(), 'agentchat-api-'));
    const api = new ApiAdapter({ apiConfig: () => ({ name: 'api-cwd', baseUrl: `http://127.0.0.1:${port}/v1/`, apiKeyEnv: 'AGENTCHAT_TEST_KEY', model: 'm1' }) }, sessions);
    const req = turnReq({ runtime: 'api:api-cwd', model: 'm1', effort: '' });
    req.approve = async r => { req.asks.push(r); return { allow: false, message: '外部目录被拒绝' }; };
    const evs = await collect(api.run(req));
    assert.equal(req.asks.length, 1);
    assert.equal(req.asks[0]!.blockedPath, outsideDir);
    assert.equal(req.asks[0]!.input.cwd, outsideDir);
    assert.equal((evs.find(e => e.type === 'tool_result') as any)?.ok, false);
  } finally {
    delete process.env.AGENTCHAT_TEST_KEY;
    server.close();
  }
});

test('multi-dimensional cost estimation and per-turn budget gate on Codex, ACP and API adapters', async () => {
  const { creditCostUsd, priceFor } = await import('../src/agents/model-meta.ts');
  assert.equal(priceFor('gpt-5.2')?.inputPerM, 2.5, 'reference price for GPT-5/Codex');
  assert.equal(priceFor('gemini-2.5-pro')?.inputPerM, 1.25, 'gemini-pro must not be shadowed by mini');
  assert.equal(priceFor('gemini-2.5-flash')?.inputPerM, 0.3, 'gemini-flash must not be shadowed by mini');
  assert.equal(priceFor('gpt-4o-mini')?.inputPerM, 0.4, 'gpt-4o-mini matches mini tier');
  assert.equal(priceFor('minimax-m1'), undefined, 'minimax must not falsely match mini');
  assert.equal(priceFor('claude-sonnet-4.5')?.inputPerM, 3, 'reference price for Claude Sonnet');
  assert.equal(creditCostUsd(10), 0.2);

  // Codex estimates USD from tokens and reports costUsd > 0 for known model families.
  const codexEvs = await collect(codex().run(turnReq({ model: 'gpt-5-codex', budgetUsd: 10 })));
  const codexRes = resultOf(codexEvs)!;
  assert.ok(codexRes.costUsd > 0, `expected Codex estimated costUsd > 0, got ${codexRes.costUsd}`);

  // ACP Kiro converts credits to estimated USD for budget accounting.
  const kiroEvs = await collect(acp().run(turnReq({ runtime: 'acp:fake', model: 'm-x', toolsUrl: 'http://127.0.0.1:1/mcp/t' })));
  const kiroRes = resultOf(kiroEvs)!;
  assert.ok(Math.abs(kiroRes.costUsd - 0.001) < 1e-9, `expected 0.05 credits = $0.001, got ${kiroRes.costUsd}`);

  // API adapter uses configured custom price, emits isError:true + budgetExceeded:true when
  // stopped mid-tool-loop, and does NOT persist dangling tool_calls into the session file.
  let calls = 0;
  let finalReplyMode = false;
  const sse = (chunks: unknown[]) => chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n';
  const server: Server = createServer((_rq, rs) => {
    calls++;
    rs.writeHead(200, { 'content-type': 'text/event-stream' });
    if (finalReplyMode) {
      rs.end(sse([
        { choices: [{ delta: { content: 'done cleanly' } }] },
        { choices: [], usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } },
      ]));
      return;
    }
    rs.end(sse([
      { choices: [{ delta: { content: `step ${calls}` } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: `c${calls}`, type: 'function', function: { name: 'list_files', arguments: '{}' } }] } }] },
      { choices: [], usage: { prompt_tokens: 100_000, completion_tokens: 50_000 } },
    ]));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENTCHAT_BUDGET_KEY = 'k';
  try {
    const sessions = mkdtempSync(join(tmpdir(), 'agentchat-api-budget-'));
    const api = new ApiAdapter({
      apiConfig: () => ({
        name: 'priced', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'AGENTCHAT_BUDGET_KEY', model: 'custom-m',
        price: { inputPerM: 2, cachedPerM: 0.5, outputPerM: 10 }, // 100k in ($0.20) + 50k out ($0.50) = $0.70/step
      }),
    }, sessions);
    const evs = await collect(api.run(turnReq({ runtime: 'api:priced', model: 'custom-m', budgetUsd: 0.5 })));
    const sid = (evs[0] as any).id as string;
    const r = resultOf(evs)!;
    assert.equal(calls, 1, 'stopped after first step exceeded budgetUsd');
    assert.equal(r.isError, true, 'truncated turn must be isError:true so half-baked edits are not auto-merged');
    assert.equal(r.budgetExceeded, true);
    assert.ok(Math.abs(r.costUsd - 0.7) < 1e-9, `expected $0.70, got ${r.costUsd}`);
    // Persisted session must not contain unmatched tool_calls (which would cause HTTP 400 on resume).
    const savedMsgs = JSON.parse(readFileSync(join(sessions, `${sid}.json`), 'utf8')) as any[];
    assert.equal(savedMsgs.some(m => Array.isArray(m.tool_calls) && m.tool_calls.length > 0), false, 'no dangling tool_calls persisted');

    // A normal completion without tool_calls that happens to exceed budgetUsd finishes cleanly (not flagged error).
    finalReplyMode = true;
    const evs2 = await collect(api.run(turnReq({ runtime: 'api:priced', model: 'custom-m', budgetUsd: 0.5, resumeId: sid })));
    const r2 = resultOf(evs2)!;
    assert.equal(r2.isError, false);
    assert.equal(r2.budgetExceeded, undefined);
    assert.equal(r2.text, 'done cleanly');
  } finally {
    delete process.env.AGENTCHAT_BUDGET_KEY;
    server.close();
  }
});

test('ApiAdapter.compact summarizes stored JSON conversation history and reports cost', async () => {
  let reqCount = 0;
  const server = createServer(async (rq, rs) => {
    const chunks: Buffer[] = [];
    for await (const c of rq) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean; messages: any[] };
    reqCount++;
    if (!body.stream) {
      rs.writeHead(200, { 'content-type': 'application/json' });
      rs.end(JSON.stringify({
        choices: [{ message: { content: '目标：实现导出接口；已确认 schema，待补测试。' } }],
        usage: { prompt_tokens: 1000, completion_tokens: 120 },
      }));
      return;
    }
    rs.writeHead(200, { 'content-type': 'text/event-stream' });
    rs.end([
      `data: ${JSON.stringify({ choices: [{ delta: { content: `reply #${reqCount}` } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 500, completion_tokens: 50 } })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENTCHAT_COMPACT_KEY = 'k';
  try {
    const sessions = mkdtempSync(join(tmpdir(), 'agentchat-api-compact-'));
    const api = new ApiAdapter({
      apiConfig: () => ({
        name: 'compact-m', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'AGENTCHAT_COMPACT_KEY', model: 'gpt-4o',
        contextWindow: 256_000,
        price: { inputPerM: 2, cachedPerM: 0.5, outputPerM: 10 },
      }),
    }, sessions);
    const ev1 = await collect(api.run(turnReq({ runtime: 'api:compact-m', model: 'gpt-4o', prompt: 'turn 1' })));
    const ctxEv = ev1.find(e => e.type === 'context') as { type: 'context'; used: number; window: number } | undefined;
    assert.deepEqual(ctxEv, { type: 'context', used: 550, window: 256_000 });
    const sid = (ev1[0] as any).id as string;
    await collect(api.run(turnReq({ runtime: 'api:compact-m', model: 'gpt-4o', prompt: 'turn 2', resumeId: sid })));
    const beforeLen = JSON.parse(readFileSync(join(sessions, `${sid}.json`), 'utf8')).length;
    assert.equal(beforeLen, 5);

    const res = await api.compact({ runtime: 'api:compact-m', model: 'gpt-4o', sessionId: sid, cwd: tmpdir() });
    assert.equal(res.ok, true, res.message);
    assert.equal(res.window, 256_000);
    assert.ok((res.used ?? 0) > 120, 'used includes system prompt estimate plus summary tokens');
    assert.ok((res.costUsd ?? 0) > 0);
    const after = JSON.parse(readFileSync(join(sessions, `${sid}.json`), 'utf8')) as any[];
    assert.equal(after.length, 3);
    assert.match(after[2].content, /实现导出接口/);
  } finally {
    delete process.env.AGENTCHAT_COMPACT_KEY;
    server.close();
  }
});

test('apiTriage uses custom cfg.price when configured', async () => {
  const { apiTriage } = await import('../src/agents/triage.ts');
  const server = createServer((_rq, rs) => {
    rs.writeHead(200, { 'content-type': 'application/json' });
    rs.end(JSON.stringify({
      choices: [{ message: { content: 'JOIN: 需要排查' } }],
      usage: { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 },
    }));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  process.env.AGENTCHAT_TRIAGE_PRICE_KEY = 'k';
  try {
    const cfg = {
      name: 'custom-api', baseUrl: `http://127.0.0.1:${port}/v1`, apiKeyEnv: 'AGENTCHAT_TRIAGE_PRICE_KEY',
      model: 'my-private-model', price: { inputPerM: 3, cachedPerM: 1, outputPerM: 7 },
    };
    const fn = apiTriage(cfg, { id: 'custom-api', model: 'my-private-model', runtime: 'api:custom-api', provider: 'Custom', client: 'API', efforts: [], defaultEffort: '' });
    const r = await fn({ groupName: 'g', ownerName: 'Captain', people: ['a', 'b'], agents: [], tasks: [], earlier: [], fresh: [{ sender: 'a', body: '线上报错了' }] }, new AbortController().signal);
    assert.equal(r.join, true);
    assert.ok(Math.abs((r.costUsd ?? 0) - 10) < 1e-9, `expected $10 from cfg.price, got ${r.costUsd}`);
  } finally {
    delete process.env.AGENTCHAT_TRIAGE_PRICE_KEY;
    server.close();
  }
});

test('adapterTriage supports non-Claude/non-API adapters with tools denied', async () => {
  const { adapterTriage } = await import('../src/agents/triage.ts');
  const { FakeAdapter } = await import('../src/agents/fake.ts');
  let toolAllowed: boolean | undefined;
  const fake = new FakeAdapter(async function* (req) {
    assert.equal(req.editsAllowed, false);
    assert.deepEqual(req.tools, []);
    toolAllowed = (await req.approve({ tool: 'Bash', input: { command: 'ls' }, signal: req.signal })).allow;
    yield* reply('PASS: 只是人类寒暄');
  });
  const fn = adapterTriage(fake, { id: 'codex-test', model: 'gpt-test', runtime: 'codex', provider: 'OpenAI', client: 'Codex CLI', efforts: ['low', 'high'], defaultEffort: 'high' });
  const r = await fn({ groupName: 'g', ownerName: 'Captain', people: ['a', 'b'], agents: [], tasks: [], earlier: [], fresh: [{ sender: 'a', body: '中午吃啥' }] }, new AbortController().signal);
  assert.equal(toolAllowed, false);
  assert.deepEqual({ join: r.join, reason: r.reason }, { join: false, reason: '只是人类寒暄' });
});
