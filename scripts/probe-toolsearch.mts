// Can a Claude Code member load a deferred MCP tool with ToolSearch and call it?
// Runs one turn through AgentChat's own ClaudeCodeAdapter (same query()
// options, same system prompt append as a real member) and asks the model to
// load an IDEA MCP tool and call it read-only. Run from apps/server:
//   node --import tsx ../../scripts/probe-toolsearch.mts [model] [cwd] [projectPath]
// Defaults: claude-haiku-5-5, a temp dir, D:/workspace/kingdomtd/kingdomtd.
// Prints every tool call and result, then PASS/FAIL. Exit code 1 on FAIL.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { ClaudeCodeAdapter } from '../apps/server/src/agents/claude-code.ts';
import { systemAppend } from '../apps/server/src/agents/prompt.ts';
import type { AgentEvent, ApprovalRequest, GroupTool } from '../apps/server/src/agents/adapter.ts';
import { tag } from '../apps/server/src/agents/group-tools.ts';

const model = process.argv[2] ?? 'claude-haiku-5-5';
const cwd = process.argv[3] ?? mkdtempSync(join(tmpdir(), 'agentchat-toolsearch-'));
const projectPath = process.argv[4] ?? 'D:/workspace/kingdomtd/kingdomtd';

const noop: GroupTool = { name: 'mark_done', description: `${tag('mark_done')}说明本轮做完了什么`, shape: { summary: z.string() }, run: async () => 'ok' };
const asks: ApprovalRequest[] = [];
const events: AgentEvent[] = [];

const prompt = [
  '这是一次能力检查，不要做别的事。',
  `1. 用 ToolSearch 加载 mcp__idea-mcp__get_project_modules。`,
  `2. 调用它，参数 projectPath 为 "${projectPath}"。`,
  '3. 回复它返回的原文；如果哪一步失败，原样贴出错误。',
].join('\n');

const started = Date.now();
for await (const e of new ClaudeCodeAdapter().run({
  runtime: 'claude-code', model, effort: 'low', cwds: [cwd], editsAllowed: false, writableDirs: [],
  prompt, systemAppend: systemAppend('Probe'), resumeId: null, signal: new AbortController().signal,
  budgetUsd: 1, tools: [noop],
  approve: async r => { asks.push(r); return { allow: true }; },
})) {
  events.push(e);
  if (e.type === 'tool_call') console.log('call  ', e.name, JSON.stringify(e.input).slice(0, 200));
  if (e.type === 'tool_result') console.log('result', e.ok ? 'ok ' : 'ERR', (e.text ?? '').replace(/\s+/g, ' ').slice(0, 200));
  if (e.type === 'result') console.log(`reply  (${((Date.now() - started) / 1000).toFixed(0)}s, $${e.costUsd.toFixed(3)}):`, e.text.replace(/\s+/g, ' ').slice(0, 400));
  if (e.type === 'error') console.log('error ', e.message);
}

const calls = events.filter(e => e.type === 'tool_call') as Extract<AgentEvent, { type: 'tool_call' }>[];
const okIds = new Set(events.filter(e => e.type === 'tool_result' && e.ok).map(e => (e as { id: string }).id));
const searched = calls.some(c => c.name === 'ToolSearch' && okIds.has(c.id));
const called = calls.some(c => c.name === 'mcp__idea-mcp__get_project_modules' && okIds.has(c.id));
const mangled = calls.filter(c => !/^(ToolSearch|mcp__idea-mcp__|mcp__agentchat__)/.test(c.name) || /(?<![\w-])mcp__(?!idea-mcp__|agentchat__)/.test(JSON.stringify(c.input)));
console.log('approvals asked:', asks.map(a => a.tool).join(', ') || '(none)');
if (mangled.length) console.log('unexpected tool names:', mangled.map(c => `${c.name} ${JSON.stringify(c.input)}`).join(' | '));
console.log(searched && called ? 'PASS' : 'FAIL', `ToolSearch ok=${searched} idea call ok=${called}`);
process.exit(searched && called ? 0 : 1);
