import { readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { AgentModel } from '@agentchat/shared';
import type { AgentAdapter } from './adapter.ts';
import { findClaude } from './claude-bin.ts';
import { providerCost, providerSetup } from './claude-code.ts';
import type { ApiModelConfig } from './catalog.ts';
import { costOf, priceFor } from './model-meta.ts';

// Listening in: with two or more people in a group, a message that @s nobody
// may be people talking to each other. A cheap model reads it first and says
// whether the owner should be woken; the owner can still pass with [[PASS]].

export interface TriageInput {
  groupName: string;
  ownerName: string;
  people: string[];
  agents: { name: string; about: string }[];
  tasks: string[];                                     // "#1 写前端（sonnet，进行中）"
  earlier: { sender: string; ai: boolean; body: string }[]; // context before the new messages
  fresh: { sender: string; body: string }[];          // the un-@ messages to judge
}

export interface TriageResult { join: boolean; reason: string; costUsd: number }
export type Triage = (input: TriageInput, signal: AbortSignal) => Promise<TriageResult>;

export const TRIAGE_SYSTEM = [
  '你是一个群聊的分诊助手。群里有人类和 AI 成员；AI 群主负责安排 AI 成员干活。',
  '人类发的消息没有 @ 任何人时，由你判断要不要叫 AI 群主来看。',
  '叫群主（JOIN）：有人提出了要 AI 做的事、需求或改动（即使没有点名）；有人问了 AI 能回答的问题，或者问「谁能」「有没有人」这类对整个群的问题；内容影响正在进行的任务（改需求、叫停、换方案、给出 AI 在等的答复）；有人明显在等 AI 回应。',
  '不叫（PASS）：人类之间的闲聊、寒暄、商量私事；明显是对某个人说的话；只是「好的」「收到」这类确认。',
  '拿不准时：和正在进行的任务有关就 JOIN，否则 PASS。',
  '只回答一行：JOIN: <一句话原因> 或 PASS: <一句话原因>。',
].join('\n');

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export function triagePrompt(t: TriageInput): string {
  return [
    `群：${t.groupName}`,
    `人类：${t.people.join('、')}`,
    `AI 群主：${t.ownerName}`,
    `AI 成员：${t.agents.map(a => (a.about ? `${a.name}（${clip(a.about, 60)}）` : a.name)).join('、') || '（只有群主）'}`,
    `任务看板：${t.tasks.length ? '\n' + t.tasks.join('\n') : '（空）'}`,
    '',
    '之前的对话：',
    ...(t.earlier.length ? t.earlier.map(m => `${m.sender}${m.ai ? '（AI）' : ''}：${clip(m.body, 400)}`) : ['（没有）']),
    '',
    '要判断的新消息（没有 @ 任何人）：',
    ...t.fresh.map(m => `${m.sender}：${clip(m.body, 1000)}`),
    '',
    '——',
    `问题：要不要叫 AI 群主「${t.ownerName}」来看上面这些新消息？你不是群里的成员，不要替任何人回复，也不要解释过程。`,
    '只输出一行：JOIN: <一句话原因> 或 PASS: <一句话原因>',
  ].join('\n');
}

// "JOIN: …" / "PASS: …". Anything else counts as JOIN: the owner can still pass.
export function parseTriage(text: string): { join: boolean; reason: string } {
  const m = /\b(JOIN|PASS)\b\s*[:：]?\s*(.*)/i.exec(text);
  if (!m) return { join: true, reason: clip(text.trim(), 200) || '旁听判断没有给出明确结论' };
  return { join: m[1]!.toUpperCase() === 'JOIN', reason: clip(m[2]!.trim(), 200) };
}

// The env section of ~/.claude/settings.json (e.g. your own gateway). Triage
// loads no settings files (no hooks, plugins or MCP servers), so it applies
// this itself, the way Claude Code would: settings env over process env.
function userClaudeEnv(): Record<string, string> {
  try {
    const dir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude');
    const s = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as { env?: Record<string, unknown> };
    return Object.fromEntries(Object.entries(s.env ?? {}).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  } catch {
    return {};
  }
}

// A model on Claude Code (haiku on your login, or deepseek-flash through DeepSeek).
export function claudeTriage(m: AgentModel): Triage {
  return async (input, signal) => {
    const exe = findClaude();
    if (!exe) throw new Error('没有找到本机的 Claude Code');
    const setup = providerSetup(m.runtime, m.model);
    const provider = !!setup.settingSources;
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    signal.addEventListener('abort', onAbort);
    const q = query({
      prompt: triagePrompt(input),
      options: {
        pathToClaudeCodeExecutable: exe,
        model: m.model, systemPrompt: TRIAGE_SYSTEM, tools: [], maxTurns: 1, persistSession: false,
        settingSources: [], strictMcpConfig: true, mcpServers: {}, thinking: { type: 'disabled' },
        env: provider ? setup.env : { ...setup.env, ...userClaudeEnv() },
        cwd: tmpdir(), abortController: abort, permissionMode: 'default',
        canUseTool: async () => ({ behavior: 'deny', message: '分诊不运行工具' }),
      },
    });
    try {
      for await (const msg of q) {
        if (msg.type !== 'result') continue;
        if (msg.subtype !== 'success' || msg.is_error) throw new Error(msg.subtype === 'success' ? msg.result : msg.errors.join('；'));
        return { ...parseTriage(msg.result), costUsd: provider ? providerCost(msg.modelUsage) : msg.total_cost_usd };
      }
      throw new Error('没有得到结果');
    } finally {
      signal.removeEventListener('abort', onAbort);
      q.close();
    }
  };
}

// A model behind an OpenAI-compatible API (DeepSeek's own API).
export function apiTriage(cfg: ApiModelConfig, m: AgentModel, fetchImpl: typeof fetch = fetch): Triage {
  return async (input, signal) => {
    const key = process.env[cfg.apiKeyEnv];
    if (!key) throw new Error(`没有设置环境变量 ${cfg.apiKeyEnv}`);
    const model = m.model || cfg.model;
    const res = await fetchImpl(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model, temperature: 0, max_tokens: 1024, stream: false,
        messages: [{ role: 'system', content: TRIAGE_SYSTEM }, { role: 'user', content: triagePrompt(input) }],
      }),
    });
    if (!res.ok) throw new Error(`API 返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 200)}`);
    const j = await res.json() as any;
    const text = String(j.choices?.[0]?.message?.content ?? '');
    const u = j.usage ?? {};
    const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
    const price = cfg.price ?? priceFor(model);
    const costUsd = price ? costOf(price, { input: Math.max(0, (u.prompt_tokens ?? 0) - cached), cached, output: u.completion_tokens ?? 0 }) : 0;
    return { ...parseTriage(text), costUsd };
  };
}

// Generic triage for any other AgentAdapter (Codex, Kiro, Antigravity, etc.):
// runs a single tool-free, read-only turn and parses the one-line JOIN / PASS answer.
export function adapterTriage(adapter: AgentAdapter, m: AgentModel): Triage {
  return async (input, signal) => {
    const effort = m.efforts.includes('low') ? 'low' : m.efforts.includes('minimal') ? 'minimal' : m.defaultEffort;
    let text = '';
    let streamed = '';
    let costUsd = 0;
    let failed = '';
    for await (const ev of adapter.run({
      runtime: m.runtime,
      model: m.model,
      effort,
      cwds: [tmpdir()],
      editsAllowed: false,
      writableDirs: [],
      prompt: triagePrompt(input),
      systemAppend: TRIAGE_SYSTEM,
      resumeId: null,
      signal,
      budgetUsd: 0.2,
      tools: [],
      approve: async () => ({ allow: false, message: '旁听判断不运行工具' }),
    })) {
      if (ev.type === 'text_delta') streamed += ev.text;
      if (ev.type === 'error') failed = ev.message;
      if (ev.type === 'result') {
        if (ev.isError) failed = ev.text || '旁听判断失败';
        else text = ev.text;
        costUsd = ev.costUsd ?? 0;
      }
    }
    if (failed) throw new Error(failed);
    const out = (text || streamed).trim();
    if (!out) throw new Error('没有得到结果');
    return { ...parseTriage(out), costUsd };
  };
}
