// Probe: when one Claude Code member is pointed at another Anthropic-compatible
// endpoint (DeepSeek) through env, does the request go there, or does the
// user's ~/.claude/settings.json env win?  Uses a local fake endpoint that
// logs the request and answers with a minimal streamed message.
//   npx tsx scripts/probe-claude-env.mts [settingSources: all|project]
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { agentEnv } from '../apps/server/src/agents/env.ts';

const mode = process.argv[2] ?? 'all';
const seen: string[] = [];
const sse = (ev: string, data: unknown) => `event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', d => (body += d));
  req.on('end', () => {
    let model = '';
    try { model = JSON.parse(body).model; } catch { /* not json */ }
    seen.push(`${req.method} ${req.url} model=${model} auth=${(req.headers['x-api-key'] || req.headers.authorization || '').toString().slice(0, 14)}`);
    if (!req.url?.includes('/messages')) { res.writeHead(404).end('{}'); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const id = 'msg_fake';
    res.write(sse('message_start', { type: 'message_start', message: { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 10, output_tokens: 1 } } }));
    res.write(sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }));
    res.write(sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'pong from fake deepseek' } }));
    res.write(sse('content_block_stop', { type: 'content_block_stop', index: 0 }));
    res.write(sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } }));
    res.end(sse('message_stop', { type: 'message_stop' }));
  });
});
await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const env = { ...agentEnv('claude-code'), ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: 'sk-fake-deepseek', ANTHROPIC_API_KEY: '',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-flash', CLAUDE_CODE_SUBAGENT_MODEL: 'deepseek-flash' };
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
let text = '';
try {
  for await (const m of query({ prompt: 'say pong', options: {
    cwd, model: 'deepseek-flash', env, permissionMode: 'default', maxTurns: 1,
    ...(mode === 'project' ? { settingSources: ['project', 'local'] } : {}),
  } })) {
    if (m.type === 'result') text = m.subtype === 'success' ? m.result : `(${m.subtype}) ${(m as any).errors?.join(';')}`;
  }
} catch (err) { text = `ERROR ${(err as Error).message.slice(0, 300)}`; }
console.log('mode:', mode);
console.log('requests to fake endpoint:', seen.length ? seen : '(none — the request went elsewhere)');
console.log('result:', text);
server.close();
process.exit(0);
