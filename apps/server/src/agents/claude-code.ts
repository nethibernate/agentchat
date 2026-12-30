import { existsSync, readFileSync, statSync } from 'node:fs';
import { createSdkMcpServer, query, tool, USAGE_LIMIT_ERROR_PREFIXES, type ModelUsage, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { FILE_LIMITS, SAFE_IMAGE_MIMES } from '@agentchat/shared';
import { ACTIVITY_EVERY_MS, epochMs, GROUP_TOOL_PREFIX, type AgentAdapter, type AgentEvent, type CompactRequest, type CompactResult, type GroupTool, type TurnImage, type TurnRequest } from './adapter.ts';
import { findClaude } from './claude-bin.ts';
import { costOf, priceFor } from './model-meta.ts';
import { agentEnv, registerSecret } from './env.ts';

// Group tools run in this process; Claude Code reaches them over an in-process
// MCP server named "agentchat", so their names are mcp__agentchat__<name>.
// alwaysLoad: with many plugin tools installed Claude Code defers MCP tools
// behind ToolSearch; deferred, the model mixed up create_tasks and
// update_task in a live run. These four are small, so keep them loaded.
function groupServer(tools: GroupTool[]) {
  return createSdkMcpServer({
    name: 'agentchat',
    tools: tools.map(t => tool(t.name, t.description, t.shape, async args => {
      try {
        return { content: [{ type: 'text' as const, text: await t.run(args as Record<string, unknown>) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: String((err as Error)?.message ?? err) }], isError: true };
      }
    }, { alwaysLoad: true })),
  });
}

// Claude Code against another Anthropic-compatible endpoint, for members whose
// runtime is claude-code:<provider>. Each member is its own process, so these
// run next to members on your normal Claude login. Your ~/.claude/settings.json
// may set its own endpoint in `env`, which would win; such members therefore
// load only project settings (CLAUDE.md, .claude/settings.json), not user ones.
export const CLAUDE_PROVIDERS: Record<string, { baseUrl: string; keyEnv: string; smallModel: string }> = {
  deepseek: { baseUrl: 'https://api.deepseek.com/anthropic', keyEnv: 'DEEPSEEK_API_KEY', smallModel: 'deepseek-flash' },
};
for (const p of Object.values(CLAUDE_PROVIDERS)) registerSecret(p.keyEnv);

export function providerSetup(runtime: string, model: string): { env: Record<string, string | undefined>; settingSources?: ('project' | 'local')[] } {
  const p = runtime.startsWith('claude-code:') ? CLAUDE_PROVIDERS[runtime.slice('claude-code:'.length)] : undefined;
  if (!p) return { env: agentEnv('claude-code') };
  return {
    env: {
      ...agentEnv('claude-code'),
      ANTHROPIC_BASE_URL: p.baseUrl,
      ANTHROPIC_AUTH_TOKEN: process.env[p.keyEnv] ?? '',
      ANTHROPIC_API_KEY: '',
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: p.smallModel,
      CLAUDE_CODE_SUBAGENT_MODEL: p.smallModel,
    },
    settingSources: ['project', 'local'],
  };
}

const MISSING_CLAUDE = '这台电脑上没有找到 Claude Code（请安装 claude CLI 或 Claude 桌面版）';

export class ClaudeCodeAdapter implements AgentAdapter {
  async *run(req: TurnRequest): AsyncIterable<AgentEvent> {
    const exe = findClaude();
    if (!exe) {
      yield { type: 'error', message: MISSING_CLAUDE };
      return;
    }
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    req.signal.addEventListener('abort', onAbort);
    const [cwd, ...extra] = req.cwds;
    const stderr: string[] = [];
    const setup = providerSetup(req.runtime, req.model);

    // Native multimodal images for Claude Code (skip for third-party Anthropic-compatible
    // providers like DeepSeek that do not accept image content blocks).
    const buildPrompt = (): string | AsyncIterable<SDKUserMessage> => {
      if (setup.settingSources || !req.images?.length) return req.prompt;
      const blocks: ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'; data: string } })[] = [
        { type: 'text', text: req.prompt },
      ];
      for (const img of req.images as TurnImage[]) {
        if (!SAFE_IMAGE_MIMES.has(img.mime) || !existsSync(img.path)) continue;
        try {
          if (statSync(img.path).size > FILE_LIMITS.maxImagePromptBytes) continue;
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              media_type: img.mime as 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp',
              data: readFileSync(img.path).toString('base64'),
            },
          });
        } catch { /* fallback: path is still present in text prompt */ }
      }
      if (blocks.length === 1) return req.prompt;
      return (async function* (): AsyncIterable<SDKUserMessage> {
        yield {
          type: 'user',
          parent_tool_use_id: null,
          ...(req.resumeId ? { session_id: req.resumeId } : {}),
          message: { role: 'user', content: blocks },
        };
      })();
    };

    const q = query({
      prompt: buildPrompt(),
      options: {
        pathToClaudeCodeExecutable: exe,
        cwd,
        additionalDirectories: extra,
        model: req.model,
        effort: req.effort as 'low' | 'medium' | 'high' | 'xhigh' | 'max',
        // File edits inside the workspace dirs go through; anything else that
        // Claude Code would ask about comes to canUseTool, i.e. a group approval.
        // Always 'default', never 'acceptEdits': acceptEdits lets Claude Code
        // approve file-system commands (rm, mv, cp…) inside the working dirs by
        // itself, which would skip the group's permission tier. Edits inside the
        // agent's own worktree are allowed by AgentChat's policy instead.
        permissionMode: 'default',
        canUseTool: async (tool, input, opts) => {
          const r = await req.approve({ tool, input, blockedPath: opts.blockedPath, signal: opts.signal });
          return r.allow
            ? { behavior: 'allow', updatedInput: input }
            : { behavior: 'deny', message: r.message ?? '群里的人类拒绝了这次操作。换一种做法，或在回复里说明需要什么。' };
        },
        // Questions go to the group as text, not to a dialog nobody sees.
        disallowedTools: ['AskUserQuestion'],
        // The group's own tools never need a person's approval.
        mcpServers: req.tools.length ? { agentchat: groupServer(req.tools) } : {},
        // The member's skills, as a local plugin; Claude Code's Skill tool loads them on demand.
        ...(req.skillRoot ? { plugins: [{ type: 'local' as const, path: req.skillRoot, skipMcpDiscovery: true }] } : {}),
        allowedTools: req.tools.map(t => GROUP_TOOL_PREFIX + t.name),
        systemPrompt: { type: 'preset', preset: 'claude_code', append: req.systemAppend, snapshot: true },
        resume: req.resumeId ?? undefined,
        includePartialMessages: true,
        abortController: abort,
        // No cap at all: leave it out (Claude Code then shows the model no budget either).
        ...(Number.isFinite(req.budgetUsd) ? { maxBudgetUsd: req.budgetUsd } : {}),
        env: setup.env,
        ...(setup.settingSources ? { settingSources: setup.settingSources } : {}),
        stderr: d => { stderr.push(d); if (stderr.length > 50) stderr.shift(); },
      },
    });

    let gotResult = false;
    let activityAt = 0;
    let resetsAt: number | undefined;
    try {
      for await (const m of q) {
        // A plan limit was hit: remember when it resets. Still running on
        // extra usage is not a stop.
        if (m.type === 'rate_limit_event' && m.rate_limit_info.status === 'rejected' && !m.rate_limit_info.isUsingOverage && m.rate_limit_info.resetsAt) {
          resetsAt = epochMs(m.rate_limit_info.resetsAt);
        }
        for (const ev of translate(m)) {
          if (ev.type === 'activity') {
            if (Date.now() - activityAt < ACTIVITY_EVERY_MS) continue;
            activityAt = Date.now();
          }
          if (ev.type === 'result') {
            gotResult = true;
            // Claude Code does not know other providers' prices: work it out from tokens.
            if (setup.settingSources && m.type === 'result') ev.costUsd = providerCost(m.modelUsage);
            if (ev.isError && isUsageLimit(ev.text)) ev.usageLimit = resetsAt ? { resetsAt } : {};
            // How full the context is now, while the process is still there.
            const ctx = await contextOf(q);
            if (ctx) yield ctx;
          }
          yield ev;
        }
      }
    } catch (err) {
      // The SDK throws after an error result; that result was already yielded.
      if (!gotResult) {
        const message = abort.signal.aborted ? '已被停止' : String((err as Error)?.message ?? err);
        const resumeFailed = !!req.resumeId && /session|resume|conversation/i.test(message + stderr.join(''));
        yield { type: 'error', message: message.slice(0, 500), resumeFailed, ...(isUsageLimit(message) ? { usageLimit: resetsAt ? { resetsAt } : {} } : {}) };
      }
    } finally {
      req.signal.removeEventListener('abort', onAbort);
      q.close();
    }
  }

  // Compact a member's session now (Claude Code's own /compact).
  async compact(req: CompactRequest): Promise<CompactResult> {
    const exe = findClaude();
    if (!exe) return { ok: false, message: MISSING_CLAUDE, costUsd: 0 };
    const setup = providerSetup(req.runtime, req.model);
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    req.signal?.addEventListener('abort', onAbort);
    const q = query({
      prompt: '/compact',
      options: {
        pathToClaudeCodeExecutable: exe,
        cwd: req.cwd, model: req.model, resume: req.sessionId, env: setup.env, permissionMode: 'default', abortController: abort,
        ...(setup.settingSources ? { settingSources: setup.settingSources } : {}),
        canUseTool: async () => ({ behavior: 'deny', message: '压缩时不运行工具' }),
      },
    });
    let ok = false, message = '', costUsd = 0;
    let ctx: Extract<AgentEvent, { type: 'context' }> | null = null;
    try {
      for await (const m of q) {
        if (m.type === 'result') {
          ok = m.subtype === 'success' && !m.is_error;
          costUsd = setup.settingSources ? providerCost(m.modelUsage) : m.total_cost_usd;
          message = m.subtype === 'success' ? '' : m.errors.join('；');
          ctx = await contextOf(q);
        }
      }
    } catch (err) {
      message = abort.signal.aborted ? '已被停止' : String((err as Error)?.message ?? err).slice(0, 300);
    } finally {
      req.signal?.removeEventListener('abort', onAbort);
      q.close();
    }
    return { ok, message, costUsd, ...(ctx ? { used: ctx.used, window: ctx.window } : {}) };
  }
}

async function contextOf(q: ReturnType<typeof query>): Promise<Extract<AgentEvent, { type: 'context' }> | null> {
  try {
    const u = await Promise.race([q.getContextUsage({ detail: 'summary' }), new Promise<null>(r => setTimeout(() => r(null), 3000))]);
    return u ? { type: 'context', used: u.totalTokens, window: u.rawMaxTokens || u.maxTokens } : null;
  } catch {
    return null;
  }
}

// Claude Code's own wording when the account is out of usage ("You've hit your limit · resets 3pm").
export const isUsageLimit = (text: string) => USAGE_LIMIT_ERROR_PREFIXES.some(p => text.trimStart().startsWith(p));

export function providerCost(usage: Record<string, ModelUsage> | undefined): number {
  let total = 0;
  for (const [model, u] of Object.entries(usage ?? {})) {
    const p = priceFor(model);
    if (p) total += costOf(p, { input: u.inputTokens + u.cacheCreationInputTokens, cached: u.cacheReadInputTokens, output: u.outputTokens });
  }
  return total;
}

// The text parts of a tool result (images and other blocks are left out).
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(c => (c && typeof c === 'object' && (c as { type?: string }).type === 'text' ? String((c as { text?: unknown }).text ?? '') : '')).filter(Boolean).join('\n');
}

// Map SDK messages from the top-level agent to AgentEvents. A subagent's
// messages, tool progress and thinking only count as activity: the runner
// must not take a long subagent run for a stuck member.
export function translate(m: SDKMessage): AgentEvent[] {
  const activity: AgentEvent[] = [{ type: 'activity' }];
  switch (m.type) {
    case 'system':
      if (m.subtype === 'init') return [{ type: 'session', id: m.session_id }];
      return m.subtype === 'task_progress' || m.subtype === 'task_started' ? activity : [];
    case 'tool_progress':
      return activity;
    case 'stream_event': {
      if (m.parent_tool_use_id !== null) return activity;
      const e = m.event;
      if (e.type === 'message_start') return [{ type: 'segment' }];
      if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') return [{ type: 'text_delta', text: e.delta.text }];
      return activity;
    }
    case 'assistant': {
      if (m.parent_tool_use_id !== null) return activity;
      return m.message.content
        .filter(b => b.type === 'tool_use')
        .map(b => ({ type: 'tool_call' as const, id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> }));
    }
    case 'user': {
      if (m.parent_tool_use_id !== null) return activity;
      if (typeof m.message.content === 'string') return [];
      const out: AgentEvent[] = [];
      for (const b of m.message.content) {
        if (b.type === 'tool_result') out.push({ type: 'tool_result', id: b.tool_use_id, ok: !b.is_error, text: resultText(b.content) });
      }
      return out;
    }
    case 'result': {
      const base = { costUsd: m.total_cost_usd, durationMs: m.duration_ms };
      if (m.subtype === 'success') return [{ type: 'session', id: m.session_id }, { type: 'result', text: m.result, isError: m.is_error, ...base }];
      const why = m.subtype === 'error_max_budget_usd' ? '本轮花费达到上限，已停止' : m.errors.join('；') || m.subtype;
      return [{ type: 'session', id: m.session_id }, { type: 'result', text: why, isError: true, budgetExceeded: m.subtype === 'error_max_budget_usd', ...base }];
    }
    default:
      return [];
  }
}
