// Probe: do the commands Claude Code runs for an AI member see AgentChat's keys?
// A local fake Anthropic endpoint asks Claude Code to run `env` (Bash) or
// `Get-ChildItem env:` (PowerShell) and reads the tool result it sends back.
// No real model is called.
//   npx tsx scripts/probe-env-scrub.mts [control]
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { agentEnv, registerSecret } from '../apps/server/src/agents/env.ts';

const SECRET = 'sk-probe-agentchat-secret-7731';
const LOGIN = 'sk-probe-claude-login-4410';
process.env.PROBE_AGENTCHAT_KEY = SECRET;
registerSecret('PROBE_AGENTCHAT_KEY');

let seen = '';
const sse = (ev: string, data: unknown) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', d => (body += d));
  req.on('end', () => {
    if (!req.url?.includes('/messages') || req.url.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}'); return; }
    const j = JSON.parse(body);
    const last = j.messages?.at(-1);
    const result = Array.isArray(last?.content) ? last.content.find((c: any) => c.type === 'tool_result') : null;
    const tools: string[] = (j.tools ?? []).map((t: any) => t.name);
    const shell = tools.includes('Bash') ? 'Bash' : tools.includes('PowerShell') ? 'PowerShell' : null;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(sse('message_start', { type: 'message_start', message: { id: 'm', type: 'message', role: 'assistant', model: j.model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }));
    if (result) {
      seen = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
    }
    if (!result && shell && JSON.stringify(last?.content ?? '').includes('probe')) {
      const command = shell === 'Bash' ? 'env' : 'Get-ChildItem env: | Format-Table -AutoSize | Out-String -Width 400';
      res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_probe', name: shell, input: {} } }));
      res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'probe' }) } }));
      res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
      res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }));
    } else {
      res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
      res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } }));
      res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
      res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } }));
    }
    res.end(sse('message_stop', { type: 'message_stop' }));
  });
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// As for a member on another Anthropic-compatible endpoint: AgentChat's env plus the endpoint's login.
// `control`: the whole process environment, as before AgentChat cleaned it (the probe should then see both).
const control = process.argv[2] === 'control';
const env = { ...(control ? process.env : agentEnv('claude-code')), ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: LOGIN, ANTHROPIC_API_KEY: '', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
let outcome = '';
try {
  for await (const m of query({ prompt: 'run the probe', options: {
    cwd, model: 'claude-sonnet-5-5', env, permissionMode: 'default', maxTurns: 3, settingSources: [],
    canUseTool: async (_tool, input) => ({ behavior: 'allow', updatedInput: input }),
  } })) {
    if (m.type === 'result') outcome = m.subtype;
  }
} catch (err) { outcome = `ERROR ${(err as Error).message.slice(0, 300)}`; }
server.close();

console.log('turn:', outcome);
console.log('command output received:', seen ? `${seen.length} chars` : '(none)');
console.log('AgentChat key visible to the command:', seen.includes(SECRET));
console.log('Claude login visible to the command:', seen.includes(LOGIN));
process.exit(seen && !seen.includes(SECRET) && !seen.includes(LOGIN) ? 0 : 1);
