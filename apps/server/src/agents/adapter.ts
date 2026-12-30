// The runner talks to every agent runtime through this interface, so the
// group chat never cares whether a model runs in Claude Code, Codex or an API.
import type { ZodRawShape } from 'zod';
import type { Runtime } from '@agentchat/shared';

export interface ApprovalRequest {
  tool: string;
  input: Record<string, unknown>;
  blockedPath?: string;
  signal: AbortSignal;
}

// A tool the group gives an agent (task board, mark done, ...). Each runtime
// exposes these its own way: Claude Code as an in-process MCP server, an API
// model as function calls. `run` returns text for the model; throwing returns
// the error message to the model as a failed call.
export interface GroupTool {
  name: string;
  description: string;
  shape: ZodRawShape;
  run(input: Record<string, unknown>): Promise<string>;
}

export const GROUP_TOOL_PREFIX = 'mcp__agentchat__';

// Runtimes report { type: 'activity' } at most this often.
export const ACTIVITY_EVERY_MS = 5000;

// A local raster image attached to this turn's new messages, passed natively
// to runtimes that support multimodal prompt input alongside its local path.
export interface TurnImage {
  path: string;               // absolute path on the executing computer's disk (read-only mirror)
  mime: string;               // 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  name: string;               // display filename
}

export interface TurnRequest {
  runtime: Runtime;
  model: string;
  effort: string;
  cwds: string[];             // first is the working directory
  editsAllowed: boolean;      // false: file edits must ask (every dir is read-only this turn)
  writableDirs: string[];     // dirs this agent may write without asking (its worktrees, dirs it holds); [] when !editsAllowed
  fullAccess?: boolean;       // the group lets everything through: no sandbox limits on top of AgentChat's rules
  prompt: string;             // this turn's new group messages
  images?: TurnImage[];       // raster images from this turn's new messages (native multimodal passthrough)
  systemAppend: string;       // stable instructions for this member
  resumeId: string | null;    // runtime session to continue
  signal: AbortSignal;        // aborted when a person presses stop
  budgetUsd: number;          // per-turn spend cap; Infinity = none
  tools: GroupTool[];
  toolsUrl?: string;          // the same tools over MCP (HTTP), for runtimes that take MCP servers
  // The member's skills: a folder that is a Claude Code plugin (.claude-plugin/plugin.json)
  // whose skills/ subfolder is a skills root for Codex. Absent when the member has none.
  skillRoot?: string;
  // allow=false may carry a reason the model should see (e.g. "use your worktree").
  approve(req: ApprovalRequest): Promise<{ allow: boolean; message?: string }>;
}

// The account behind a runtime is out of usage (a plan limit, not a group
// budget). resetsAt: when it comes back (ms since epoch), if the runtime says.
export interface UsageLimit { resetsAt?: number }

// Seconds or milliseconds since the epoch → milliseconds.
export const epochMs = (t: number) => (t < 1e12 ? t * 1000 : t);

export type AgentEvent =
  | { type: 'session'; id: string }
  | { type: 'segment' }                         // a new assistant message began
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; id: string; ok: boolean; text?: string }   // text: what the tool returned, if known
  | { type: 'result'; text: string; isError: boolean; costUsd: number; durationMs: number; budgetExceeded?: boolean; usageText?: string; usageLimit?: UsageLimit }
  | { type: 'context'; used: number; window: number }  // how full the session is (window 100 = a percentage)
  | { type: 'activity' }                        // still working, nothing to show (a subagent, a long command, thinking)
  | { type: 'error'; message: string; resumeFailed?: boolean; usageLimit?: UsageLimit };

// Shrink a member's session between turns (the runtime's own compaction).
export interface CompactRequest {
  runtime: Runtime;
  model: string;
  sessionId: string;
  cwd: string;
  signal?: AbortSignal;       // aborted when a person presses stop
}
export interface CompactResult { ok: boolean; message: string; used?: number; window?: number; costUsd?: number }

export interface AgentAdapter {
  run(req: TurnRequest): AsyncIterable<AgentEvent>;
  compact?(req: CompactRequest): Promise<CompactResult>;
}

const GROUP_TOOL_LABEL: Record<string, string> = {
  create_tasks: '建任务', update_task: '更新任务', mark_done: '标记完成', stop_member: '停止成员', invite_member: '拉入成员', create_member: '创建成员',
  read_message: '读消息', ask_human: '向人提问', set_goal: '改群目标', record_decision: '记下决定', lark_cli: '飞书',
};

// Display name for a tool: group tools get a readable label.
export function toolLabel(name: string): string {
  const bare = name.startsWith(GROUP_TOOL_PREFIX) ? name.slice(GROUP_TOOL_PREFIX.length) : name;
  return GROUP_TOOL_LABEL[bare] ?? name;
}

// One-line description of a tool call for the chat.
export function summarizeTool(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const short = (t: string, n = 160) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  const bare = name.startsWith(GROUP_TOOL_PREFIX) ? name.slice(GROUP_TOOL_PREFIX.length) : name;
  switch (bare) {
    case 'create_tasks': {
      const tasks = Array.isArray(input.tasks) ? (input.tasks as { title?: string; assignee?: string }[]) : [];
      return short(tasks.map(t => `${t.title ?? ''} → ${t.assignee ?? '?'}`).join('；'));
    }
    case 'update_task':
      return short([input.id !== undefined ? `#${input.id}` : '', s('status') && `→ ${s('status')}`, s('assignee') && `交给 ${s('assignee')}`, s('note')].filter(Boolean).join(' '));
    case 'mark_done':
      return short(s('summary'));
    case 'stop_member':
      return s('name');
    case 'invite_member':
      return short([s('member'), s('reason')].filter(Boolean).join('：'));
    case 'create_member':
      return short(`${s('name')}（${s('model')}${s('effort') ? ' · ' + s('effort') : ''}）：${s('description')}`);
    case 'read_message':
      return input.id !== undefined ? `#${input.id}` : '';
    case 'ask_human':
      return short(s('question'));
    case 'set_goal':
      return short(s('goal'));
    case 'record_decision':
      return short(s('text'));
    case 'lark_cli':
      return short('lark-cli ' + (Array.isArray(input.args) ? (input.args as unknown[]).map(String).join(' ') : ''));
  }
  switch (name) {
    case 'Read': case 'Write': case 'Edit': case 'MultiEdit': case 'NotebookEdit':
      return short(s('file_path') || s('notebook_path'));
    case 'Bash': case 'PowerShell':
      return short(s('command').replace(/\s+/g, ' '));
    case 'Grep': case 'Glob':
      return short([s('pattern'), s('path')].filter(Boolean).join('  in '));
    case 'WebFetch':
      return short(s('url'));
    case 'WebSearch':
      return short(s('query'));
    case 'Task': case 'Agent':
      return short(s('description') || s('prompt'));
    default: {
      const json = JSON.stringify(input);
      return short(json === '{}' ? '' : json, 120);
    }
  }
}
