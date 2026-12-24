// Do subagents of an AgentChat member see the user's MCP tools (idea-mcp)?
// Starts Claude Code with the same options AgentChat uses for a member and
// asks it to spawn one subagent. Run from apps/server:
//   node --import tsx ../../scripts/probe-subagent-mcp.mts [extra env JSON]
import { tmpdir } from 'node:os';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { agentEnv } from '../apps/server/src/agents/env.ts';

const extraEnv = JSON.parse(process.argv[2] ?? '{}') as Record<string, string>;
const group = createSdkMcpServer({ name: 'agentchat', tools: [tool('noop', 'does nothing', { x: z.string().optional() }, async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }), { alwaysLoad: true })] });

const calls: string[] = [];
const q = query({
  prompt: [
    'This is a capability check. Do two things and then answer.',
    '1. Without calling any tool, say whether YOU can see tools whose names start with mcp__idea-mcp__ (yes/no, and how many if you can tell; mention if they are only listed as deferred).',
    '2. Use the Agent tool once (subagent_type general-purpose) with this exact task: "Capability check. Do not do any work. Reply with: (a) whether you can see any tool whose name starts with mcp__idea-mcp__ — say if they are only listed as deferred tools you could load with ToolSearch; (b) whether you have a ToolSearch tool; (c) the full list of tool names you have."',
    'Then report the subagent\'s answer verbatim.',
  ].join('\n'),
  options: {
    cwd: tmpdir(), model: 'claude-haiku-5-5', permissionMode: 'default', persistSession: false,
    mcpServers: { agentchat: group }, allowedTools: ['mcp__agentchat__noop'],
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    env: { ...agentEnv('claude-code'), ...extraEnv }, maxBudgetUsd: 1,
    canUseTool: async (name, input, opts) => {
      calls.push(`${(opts as { agentID?: string }).agentID ? 'sub' : 'main'}:${name}`);
      return { behavior: 'allow', updatedInput: input };
    },
  },
});
for await (const m of q) {
  if (m.type === 'system' && m.subtype === 'init') {
    const idea = m.tools.filter(t => t.startsWith('mcp__idea'));
    console.log('init: tools', m.tools.length, '| idea tools', idea.length, '| mcp servers', JSON.stringify(m.mcp_servers));
  }
  if (m.type === 'result') {
    console.log('--- result ($' + m.total_cost_usd.toFixed(3) + '):\n' + (m.subtype === 'success' ? m.result : m.errors.join('; ')));
  }
}
console.log('permission calls:', calls.join(', ') || '(none)');
