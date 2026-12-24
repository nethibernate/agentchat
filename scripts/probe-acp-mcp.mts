// Probe: does an ACP agent (Kiro) see AgentChat's group tools over MCP, and
// how does it name and report them? Serves one test tool over HTTP and asks
// the agent to call it.   npx tsx scripts/probe-acp-mcp.mts [model]
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { StdioRpc } from '../apps/server/src/agents/rpc.ts';
import { agentEnv } from '../apps/server/src/agents/env.ts';
import { GroupToolServer } from '../apps/server/src/agents/mcp-http.ts';

const model = process.argv[2];
const mcp = new GroupToolServer();
const calls: unknown[] = [];
const reg = mcp.register([{
  name: 'update_task', description: '【群工具 update_task】更新任务看板上的一个任务。', shape: { id: z.number().int(), note: z.string().optional() },
  run: async input => { calls.push(input); return `已更新 #${input.id}`; },
}]);
const http = createServer((req, res) => {
  let raw = '';
  req.on('data', d => (raw += d));
  req.on('end', () => {
    console.log('HTTP', req.method, req.url, raw.slice(0, 200));
    const token = req.url!.split('/').pop()!;
    void mcp.handle(token, req, res, raw ? JSON.parse(raw) : undefined);
  });
});
await new Promise<void>(r => http.listen(0, '127.0.0.1', r));
mcp.setBaseUrl(`http://127.0.0.1:${(http.address() as AddressInfo).port}`);
const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}${reg.url}`;
console.log('mcp url', url);

const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
const rpc = new StdioRpc('kiro-cli', ['acp', '--agent-engine', 'v2', ...(model ? ['--model', model] : [])], { cwd, env: agentEnv('acp') });
rpc.onNotification((m, p) => {
  if (m === 'session/update') {
    const u = p.update;
    if (u.sessionUpdate === 'agent_message_chunk') process.stdout.write(u.content?.text ?? '');
    else console.log('\nUPDATE', JSON.stringify(u).slice(0, 700));
  } else console.log('\nNOTIFY', m, JSON.stringify(p).slice(0, 300));
});
rpc.onRequest(async (m, p) => {
  console.log('\nREQUEST', m, JSON.stringify(p).slice(0, 900));
  const o = p.options.find((x: any) => x.kind === 'allow_once') ?? p.options[0];
  return { outcome: { outcome: 'selected', optionId: o.optionId } };
});
await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agentchat', version: '0.1' } }, 60000);
const s = await rpc.request('session/new', { cwd, mcpServers: [{ type: 'http', name: 'agentchat', url, headers: [] }] }, 120000);
console.log('session', s.sessionId);
const res = await rpc.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'List the names of every tool you have that comes from the "agentchat" MCP server. Then call the agentchat update_task tool with id 1 and note "probe". Reply briefly.' }] }, 300000);
console.log('\nRESULT', JSON.stringify(res), 'tool runs:', JSON.stringify(calls));
rpc.close();
http.close();
setTimeout(() => process.exit(0), 2000);
