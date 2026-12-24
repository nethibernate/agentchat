// Probe: are in-process MCP tools callable in a fresh session AND after resume?
//   node scripts/probe-tools.mjs [alwaysLoad=1] [snapshot=1]
// Uses claude-haiku-5.5 (cheapest). Prints what the model could call each turn.
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const alwaysLoad = (process.argv[2] ?? '1') === '1';
const snapshot = (process.argv[3] ?? '1') === '1';
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-tools-'));
const calls = [];

const server = () => createSdkMcpServer({
  name: 'agentchat',
  tools: [
    tool('create_tasks', '【群工具 create_tasks】Create tasks on the board.', { tasks: z.array(z.object({ title: z.string() })) },
      async a => { calls.push(['create_tasks', a]); return { content: [{ type: 'text', text: 'created' }] }; }, { alwaysLoad }),
    tool('update_task', '【群工具 update_task】Update one task.', { id: z.number().int(), status: z.enum(['todo', 'doing', 'done']).optional() },
      async a => { calls.push(['update_task', a]); return { content: [{ type: 'text', text: `updated #${a.id}` }] }; }, { alwaysLoad }),
  ],
});

async function turn(prompt, resume) {
  calls.length = 0;
  let session, uses = [], text = '', cost = 0, agentchatTools = [];
  const q = query({
    prompt,
    options: {
      cwd, model: 'haiku', effort: 'low', resume,
      permissionMode: 'acceptEdits', settingSources: ['user'],
      mcpServers: { agentchat: server() },
      allowedTools: ['mcp__agentchat__create_tasks', 'mcp__agentchat__update_task'],
      systemPrompt: { type: 'preset', preset: 'claude_code', append: 'You are a test agent.', snapshot },
      canUseTool: async n => ({ behavior: 'deny', message: `not allowed: ${n}` }),
      maxTurns: 6, maxBudgetUsd: 0.3,
    },
  });
  try {
    for await (const m of q) {
      if (m.type === 'system' && m.subtype === 'init') {
        session = m.session_id;
        agentchatTools = m.tools.filter(t => t.includes('agentchat'));
        console.log('  init: mcp', JSON.stringify(m.mcp_servers.filter(s => s.name === 'agentchat')), 'tools', agentchatTools);
      }
      if (m.type === 'assistant') for (const b of m.message.content) if (b.type === 'tool_use') uses.push(`${b.name} ${JSON.stringify(b.input)}`);
      if (m.type === 'result') { text = m.subtype === 'success' ? m.result : m.errors.join(';'); cost = m.total_cost_usd; }
    }
  } finally { q.close(); }
  console.log('  tool_use:', uses);
  console.log('  handler calls:', JSON.stringify(calls));
  console.log('  reply:', text.slice(0, 200).replace(/\n/g, ' '), `($${cost.toFixed(4)})`);
  return session;
}

console.log(`alwaysLoad=${alwaysLoad} snapshot=${snapshot}`);
console.log('turn 1 (fresh)');
const s = await turn('Tool names you see may be rewritten; find group tools by the tag at the start of their description. Use 【群工具 update_task】 with id 1 and status done, then reply with the tool result.');
console.log('turn 2 (resumed)');
await turn('Now use 【群工具 create_tasks】 to create one task titled hello, then use 【群工具 update_task】 with id 2 and status doing. Reply with both results.', s);
