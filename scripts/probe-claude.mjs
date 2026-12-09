// One tiny live call through the Claude Agent SDK, to see how it authenticates,
// which models it offers, what a turn streams, and what it costs.
//   node scripts/probe-claude.mjs
import { query } from '@anthropic-ai/claude-agent-sdk';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
const seen = {};
const q = query({
  prompt: 'Reply with exactly the word: pong',
  options: {
    cwd,
    model: process.env.PROBE_MODEL ?? 'opus',
    effort: 'low',
    permissionMode: 'default',
    canUseTool: async name => ({ behavior: 'deny', message: `probe: ${name} not allowed` }),
    settingSources: ['user'],
    persistSession: false,
    maxTurns: 1,
    maxBudgetUsd: 0.5,
    includePartialMessages: true,
  },
});

try {
  const models = await q.supportedModels();
  console.log('models:', models.map(m => m.value ?? m.id ?? JSON.stringify(m)).join(', '));
  const acct = await q.accountInfo().catch(e => ({ error: String(e) }));
  console.log('account:', JSON.stringify({ ...acct, email: acct.email ? '<redacted>' : undefined }));
  for await (const m of q) {
    const key = m.type + (m.subtype ? ':' + m.subtype : '') + (m.type === 'stream_event' ? ':' + m.event.type : '');
    seen[key] = (seen[key] ?? 0) + 1;
    if (m.type === 'system' && m.subtype === 'init') {
      console.log('init:', JSON.stringify({ apiKeySource: m.apiKeySource, model: m.model, effort: m.effort, permissionMode: m.permissionMode, tools: m.tools.length, cwd: m.cwd }));
    }
    if (m.type === 'assistant') console.log('assistant text:', m.message.content.filter(b => b.type === 'text').map(b => b.text).join(''));
    if (m.type === 'result') console.log('result:', JSON.stringify({ subtype: m.subtype, is_error: m.is_error, result: m.result, cost: m.total_cost_usd, turns: m.num_turns, ms: m.duration_ms, errors: m.errors }));
  }
} finally {
  q.close();
}
console.log('event counts:', JSON.stringify(seen));
