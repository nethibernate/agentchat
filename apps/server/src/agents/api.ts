import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import { FILE_LIMITS, SAFE_IMAGE_MIMES, type Runtime } from '@agentchat/shared';
import { GROUP_TOOL_PREFIX, type AgentAdapter, type AgentEvent, type CompactRequest, type CompactResult, type TurnRequest } from './adapter.ts';
import type { ApiModelConfig } from './catalog.ts';
import { agentEnv } from './env.ts';
import { costOf, defaultTags, priceFor } from './model-meta.ts';

// Models reached through an OpenAI-compatible chat/completions API (xAI,
// DeepSeek, OpenRouter, a local server, ...). The API itself cannot touch
// files, so AgentChat gives the model its own small tool set — read, list,
// search, write, edit, delete, run a command — and every call goes through
// the group's approve(), named like Claude Code's tools so the same
// permission rules apply. The conversation is kept as a JSON file per session.

export interface ApiConfigSource { apiConfig(runtime: Runtime): ApiModelConfig | undefined }

type UserContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
type Msg =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | UserContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Call[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string };
type Call = { id: string; type: 'function'; function: { name: string; arguments: string } };

const userText = (c: string | UserContentPart[]): string =>
  typeof c === 'string' ? c : c.map(p => (p.type === 'text' ? p.text : '[图片]')).join('\n');

// Replace inline base64 data URLs before persisting to session JSON so subsequent
// turns do not re-send multi-MB old screenshots over the wire.
function stripInlineImages(messages: Msg[]): Msg[] {
  return messages.map(m => (
    m.role === 'user' && Array.isArray(m.content)
      ? { role: 'user', content: userText(m.content) }
      : m
  ));
}

const LIMITS = { steps: 40, toolOutput: 20_000, readBytes: 400_000, commandMs: 120_000, historyChars: 400_000, searchMatches: 100 };
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', 'target', '__pycache__']);

function parseContextTokens(spec: string): number | undefined {
  const m = spec.trim().match(/^(\d+(?:\.\d+)?)\s*([kKmM])?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (m[2] ?? '').toLowerCase();
  return Math.round(n * (unit === 'm' ? 1_000_000 : unit === 'k' ? 1_000 : 1));
}

function contextWindowOf(cfg: ApiModelConfig, model: string): number {
  if (typeof cfg.contextWindow === 'number' && Number.isFinite(cfg.contextWindow) && cfg.contextWindow > 0) {
    return Math.round(cfg.contextWindow);
  }
  const tag = defaultTags({
    id: model, model, runtime: `api:${cfg.name}`, provider: cfg.provider ?? '', client: '', efforts: [], defaultEffort: '',
  }).context;
  return parseContextTokens(tag) ?? 128_000;
}

export class ApiAdapter implements AgentAdapter {
  constructor(private configs: ApiConfigSource, private sessionsDir: string, private fetchImpl: typeof fetch = fetch) {}

  async *run(req: TurnRequest): AsyncIterable<AgentEvent> {
    const cfg = this.configs.apiConfig(req.runtime);
    if (!cfg) { yield { type: 'error', message: `没有找到 ${req.runtime} 的 API 配置` }; return; }
    const key = process.env[cfg.apiKeyEnv];
    if (!key) { yield { type: 'error', message: `没有设置环境变量 ${cfg.apiKeyEnv}` }; return; }

    const t0 = Date.now();
    let sessionId = req.resumeId;
    let messages: Msg[];
    if (sessionId) {
      const loaded = this.load(sessionId);
      if (!loaded) { yield { type: 'error', message: '找不到之前的对话记录', resumeFailed: true }; return; }
      messages = loaded;
      messages[0] = { role: 'system', content: systemPrompt(req) };
    } else {
      sessionId = randomUUID();
      messages = [{ role: 'system', content: systemPrompt(req) }];
    }
    yield { type: 'session', id: sessionId };
    let userContent: string | UserContentPart[] = req.prompt;
    if (cfg.vision && req.images?.length) {
      const parts: UserContentPart[] = [{ type: 'text', text: req.prompt }];
      for (const img of req.images) {
        if (!SAFE_IMAGE_MIMES.has(img.mime) || !existsSync(img.path)) continue;
        try {
          if (statSync(img.path).size > FILE_LIMITS.maxImagePromptBytes) continue;
          const b64 = readFileSync(img.path).toString('base64');
          parts.push({ type: 'image_url', image_url: { url: `data:${img.mime};base64,${b64}` } });
        } catch { /* fallback to path in text */ }
      }
      if (parts.length > 1) userContent = parts;
    }
    messages.push({ role: 'user', content: userContent });

    const tools = new Toolbox(req);
    const usage = { input: 0, cached: 0, output: 0, last: 0 };
    const modelName = req.model || cfg.model;
    const price = cfg.price ?? priceFor(modelName);
    const window = contextWindowOf(cfg, modelName);
    // Cost from tokens when a price is configured or known; input here includes cache hits.
    const cost = () => (price ? costOf(price, { input: Math.max(0, usage.input - usage.cached), cached: usage.cached, output: usage.output }) : 0);
    let finalText = '';
    try {
      for (let step = 0; step < LIMITS.steps; step++) {
        if (req.signal.aborted) { yield { type: 'error', message: '已被停止' }; return; }
        yield { type: 'segment' };
        const reply: { text: string; calls: Call[]; reasoning: string } = { text: '', calls: [], reasoning: '' };
        for await (const ev of this.complete(cfg, key, messages, tools.specs(), req, usage, reply)) yield ev;
        if (usage.last > 0) yield { type: 'context', used: usage.last, window };
        // DeepSeek's thinking mode wants its reasoning sent back while a tool loop goes on.
        const keepReasoning = reply.reasoning && reply.calls.length && /deepseek/i.test(cfg.baseUrl);
        if (reply.text.trim()) finalText = reply.text;
        const spent = cost();
        if (!reply.calls.length) {
          messages.push({ role: 'assistant', content: reply.text || null });
          yield { type: 'result', text: finalText, isError: false, costUsd: spent, durationMs: Date.now() - t0, usageText: usageText(usage) };
          return;
        }
        // Stop before executing more tools if the turn budget is exhausted;
        // do NOT push dangling tool_calls into the persisted session history,
        // and keep an assistant turn so strict alternating proxies accept resume.
        if (Number.isFinite(req.budgetUsd) && req.budgetUsd > 0 && spent >= req.budgetUsd) {
          messages.push({ role: 'assistant', content: reply.text.trim() || '（本轮因达到预算上限已停止）' });
          yield {
            type: 'result', text: '本轮花费达到上限，已停止',
            isError: true, costUsd: spent, durationMs: Date.now() - t0, usageText: usageText(usage), budgetExceeded: true,
          };
          return;
        }
        messages.push({ role: 'assistant', content: reply.text || null, tool_calls: reply.calls, ...(keepReasoning ? { reasoning_content: reply.reasoning } : {}) });
        for (const c of reply.calls) {
          let args: Record<string, unknown> = {};
          try { args = c.function.arguments ? JSON.parse(c.function.arguments) : {}; } catch { /* reported below */ }
          const shown = tools.display(c.function.name, args);
          yield { type: 'tool_call', id: c.id, name: shown.name, input: shown.input };
          const r = await tools.call(c.function.name, args, c.function.arguments);
          yield { type: 'tool_result', id: c.id, ok: r.ok, text: r.text };
          messages.push({ role: 'tool', tool_call_id: c.id, content: clip(r.text, LIMITS.toolOutput) });
        }
        this.save(sessionId, messages);
      }
      yield { type: 'result', text: finalText || `已连续调用工具 ${LIMITS.steps} 次，本轮先停在这里。`, isError: false, costUsd: cost(), durationMs: Date.now() - t0, usageText: usageText(usage) };
    } catch (err) {
      yield { type: 'error', message: req.signal.aborted ? '已被停止' : String((err as Error)?.message ?? err).slice(0, 500) };
    } finally {
      this.save(sessionId, messages);
    }
  }

  // Summarize the stored JSON conversation history into one compact checkpoint
  // so API-backed agents have the same manual compaction capability as Claude Code and Codex.
  async compact(req: CompactRequest): Promise<CompactResult> {
    const cfg = this.configs.apiConfig(req.runtime);
    if (!cfg) return { ok: false, message: `没有找到 ${req.runtime} 的 API 配置` };
    const key = process.env[cfg.apiKeyEnv];
    if (!key) return { ok: false, message: `没有设置环境变量 ${cfg.apiKeyEnv}` };
    const messages = this.load(req.sessionId);
    if (!messages || messages.length <= 3) return { ok: false, message: '会话还很短，暂时不需要压缩' };

    const transcript = messages.slice(1).map(m => {
      if (m.role === 'user') return `用户：${clip(userText(m.content), 2000)}`;
      if (m.role === 'assistant') return `助手：${clip(m.content ?? '', 2000)}`;
      return `工具结果：${clip(m.content, 600)}`;
    }).join('\n\n');
    const prompt = [
      '请把上面的历史对话压缩成一份简洁、准确的工作摘要，保留：',
      '1. 当前目标与已确认的决策；',
      '2. 已修改或检查过的关键文件与结论；',
      '3. 未完成的事项、待确认问题和下一步计划。',
      '直接输出摘要内容，不要寒暄。',
    ].join('\n');
    try {
      const res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST', signal: req.signal,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model: req.model || cfg.model,
          stream: false,
          temperature: 0,
          messages: [
            { role: 'system', content: '你是一个技术对话摘要助手，用简洁中文保留所有关键事实、文件路径和决策。' },
            { role: 'user', content: `${clip(transcript, 120_000)}\n\n---\n${prompt}` },
          ],
        }),
      });
      if (!res.ok) return { ok: false, message: `API 返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 200)}` };
      const j = await res.json() as any;
      const summary = String(j.choices?.[0]?.message?.content ?? '').trim();
      if (!summary) return { ok: false, message: '模型没有返回摘要内容' };
      const u = j.usage ?? {};
      const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
      const price = cfg.price ?? priceFor(req.model || cfg.model);
      const costUsd = price ? costOf(price, { input: Math.max(0, (u.prompt_tokens ?? 0) - cached), cached, output: u.completion_tokens ?? 0 }) : 0;
      const compacted: Msg[] = [
        messages[0]!,
        { role: 'user', content: '【之前对话的压缩摘要】' },
        { role: 'assistant', content: summary },
      ];
      this.save(req.sessionId, compacted);
      const modelName = req.model || cfg.model;
      const window = contextWindowOf(cfg, modelName);
      const sysTokens = Math.ceil(String(messages[0]?.content ?? '').length / 3);
      const summaryTokens = Number(u.completion_tokens) || Math.ceil(summary.length / 3);
      return { ok: true, message: '', used: sysTokens + summaryTokens, window, costUsd };
    } catch (err) {
      return { ok: false, message: req.signal?.aborted ? '已被停止' : String((err as Error)?.message ?? err).slice(0, 300) };
    }
  }

  // One streamed chat completion; text deltas are yielded as they arrive.
  private async *complete(cfg: ApiModelConfig, key: string, messages: Msg[], tools: unknown[], req: TurnRequest,
    usage: { input: number; cached: number; output: number; last: number }, reply: { text: string; calls: Call[]; reasoning: string }): AsyncIterable<AgentEvent> {
    const body = {
      model: req.model || cfg.model, messages, tools, stream: true, stream_options: { include_usage: true },
      ...(req.effort ? { reasoning_effort: req.effort } : {}),
    };
    const res = await this.fetchImpl(`${cfg.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST', signal: req.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    if (!res.ok || !res.body) throw new Error(`API 返回 ${res.status}：${(await res.text().catch(() => '')).slice(0, 300)}`);
    const calls = new Map<number, Call>();
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (data === '[DONE]') continue;
        let j: any;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.error) throw new Error(`API 错误：${String(j.error.message ?? JSON.stringify(j.error)).slice(0, 300)}`);
        if (j.usage) {
          usage.input += j.usage.prompt_tokens ?? 0;
          usage.output += j.usage.completion_tokens ?? 0;
          // DeepSeek reports cache hits its own way.
          usage.cached += j.usage.prompt_tokens_details?.cached_tokens ?? j.usage.prompt_cache_hit_tokens ?? 0;
          usage.last = (j.usage.prompt_tokens ?? 0) + (j.usage.completion_tokens ?? 0);
        }
        const delta = j.choices?.[0]?.delta;
        if (!delta) continue;
        if (typeof delta.reasoning_content === 'string') reply.reasoning += delta.reasoning_content;
        if (typeof delta.content === 'string' && delta.content) {
          reply.text += delta.content;
          yield { type: 'text_delta', text: delta.content };
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = tc.index ?? 0;
          const c = calls.get(idx) ?? { id: '', type: 'function' as const, function: { name: '', arguments: '' } };
          if (tc.id) c.id = tc.id;
          if (tc.function?.name) c.function.name += tc.function.name;
          if (tc.function?.arguments) c.function.arguments += tc.function.arguments;
          calls.set(idx, c);
        }
      }
    }
    reply.calls = [...calls.entries()].sort((a, b) => a[0] - b[0]).map(([i, c]) => ({ ...c, id: c.id || `call_${Date.now()}_${i}` }));
  }

  private file(id: string) { return join(this.sessionsDir, `${id.replace(/[^\w-]/g, '')}.json`); }

  private load(id: string): Msg[] | null {
    const f = this.file(id);
    if (!existsSync(f)) return null;
    try { return JSON.parse(readFileSync(f, 'utf8')) as Msg[]; } catch { return null; }
  }

  private save(id: string, messages: Msg[]) {
    mkdirSync(this.sessionsDir, { recursive: true });
    writeFileSync(this.file(id), JSON.stringify(trimHistory(stripInlineImages(messages))));
  }
}

// Keep the system message and the newest turns within a size budget, never
// starting on a tool result whose call was dropped.
export function trimHistory(messages: Msg[]): Msg[] {
  const size = (m: Msg) => JSON.stringify(m).length;
  let total = messages.reduce((s, m) => s + size(m), 0);
  const rest = messages.slice(1);
  while (total > LIMITS.historyChars && rest.length > 2) total -= size(rest.shift()!);
  while (rest.length && (rest[0]!.role === 'tool' || rest[0]!.role === 'assistant')) rest.shift();
  return [messages[0]!, ...rest];
}

function systemPrompt(req: TurnRequest): string {
  const shell = process.platform === 'win32' ? 'Windows cmd.exe' : 'sh';
  return [
    req.systemAppend,
    '',
    '## 工具',
    `你通过函数调用操作文件和命令。工作目录：${req.cwds[0]}${req.cwds.length > 1 ? `；其他可用目录：${req.cwds.slice(1).join('、')}` : ''}。`,
    `路径可以是绝对路径，或相对工作目录的路径。run_command 在 ${shell} 中执行。改文件前先 read_file，修改用 edit_file（精确替换），新文件用 write_file。`,
    '有些操作需要群里的人类批准；被拒绝时工具会返回原因，换一种做法或在回复里说明。',
  ].join('\n');
}

const usageText = (u: { input: number; cached: number; output: number }) => {
  const k = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
  return u.input || u.output ? `${k(u.input)} 输入${u.cached ? `（缓存 ${k(u.cached)}）` : ''} · ${k(u.output)} 输出 tokens` : '';
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + `\n…（已截断，共 ${s.length} 字符）` : s);
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const quote = (p: string) => (/[\s"]/.test(p) ? `"${p.replace(/"/g, '\\"')}"` : p);

type Result = { ok: boolean; text: string };

// AgentChat's own tools for API models, plus the group tools.
class Toolbox {
  private cwd: string;
  constructor(private req: TurnRequest) {
    this.cwd = (req.editsAllowed && req.writableDirs.find(d => req.cwds.includes(d))) || req.cwds[0]!;
  }

  private builtins = {
    read_file: {
      description: '读取一个文本文件，返回带行号的内容。大文件可用 offset/limit 分段读。',
      shape: { path: z.string(), offset: z.number().int().min(1).optional().describe('起始行（从 1 开始）'), limit: z.number().int().min(1).optional().describe('最多读多少行，默认 2000') },
    },
    list_dir: { description: '列出目录里的文件和子目录。', shape: { path: z.string().optional().describe('默认工作目录') } },
    search: {
      description: '在目录里按正则表达式搜索文件内容（跳过 .git、node_modules），返回 路径:行号: 内容。',
      shape: { pattern: z.string(), path: z.string().optional().describe('默认工作目录'), glob: z.string().optional().describe('只搜文件名匹配的文件，例如 *.ts') },
    },
    write_file: { description: '创建或覆盖一个文件。', shape: { path: z.string(), content: z.string() } },
    edit_file: {
      description: '把文件里的 old_string 精确替换成 new_string。old_string 必须在文件里唯一，除非 replace_all。',
      shape: { path: z.string(), old_string: z.string(), new_string: z.string(), replace_all: z.boolean().optional() },
    },
    delete_file: { description: '删除一个文件。', shape: { path: z.string() } },
    run_command: {
      description: '运行一条命令（测试、构建、git 等），返回输出和退出码。超时 120 秒。',
      shape: { command: z.string(), cwd: z.string().optional().describe('默认工作目录') },
    },
  } as const;

  specs(): unknown[] {
    const fn = (name: string, description: string, shape: z.ZodRawShape) =>
      ({ type: 'function', function: { name, description, parameters: z.toJSONSchema(z.object(shape)) } });
    return [
      ...Object.entries(this.builtins).map(([n, t]) => fn(n, t.description, t.shape)),
      ...this.req.tools.map(t => fn(t.name, t.description, t.shape)),
    ];
  }

  private abs(p: unknown): string { return resolve(this.cwd, str(p) || '.'); }

  // How the call shows in the chat (and in approvals): as Claude Code's tool.
  display(name: string, a: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
    if (this.req.tools.some(t => t.name === name)) return { name: GROUP_TOOL_PREFIX + name, input: a };
    switch (name) {
      case 'read_file': return { name: 'Read', input: { file_path: this.abs(a.path) } };
      case 'list_dir': return { name: 'LS', input: { path: this.abs(a.path) } };
      case 'search': return { name: 'Grep', input: { pattern: str(a.pattern), path: this.abs(a.path) } };
      case 'write_file': return { name: 'Write', input: { file_path: this.abs(a.path) } };
      case 'edit_file': return { name: 'Edit', input: { file_path: this.abs(a.path) } };
      case 'delete_file': return { name: 'Bash', input: { command: `rm ${quote(this.abs(a.path))}` } };
      case 'run_command': return { name: 'Bash', input: { command: str(a.command), ...(a.cwd ? { cwd: this.abs(a.cwd) } : {}) } };
      default: return { name, input: a };
    }
  }

  async call(name: string, a: Record<string, unknown>, rawArgs: string): Promise<Result> {
    const group = this.req.tools.find(t => t.name === name);
    try {
      if (rawArgs && !Object.keys(a).length && rawArgs.trim() !== '{}') return { ok: false, text: `参数不是合法的 JSON：${rawArgs.slice(0, 200)}` };
      if (group) return { ok: true, text: await group.run(a) };
      if (!(name in this.builtins)) return { ok: false, text: `没有这个工具：${name}` };
      const shown = this.display(name, a);
      const blockedPath = name === 'run_command' && a.cwd ? this.abs(a.cwd)
        : name === 'delete_file' ? this.abs(a.path) : undefined;
      const r = await this.req.approve({ tool: shown.name, input: shown.input, ...(blockedPath ? { blockedPath } : {}), signal: this.req.signal });
      if (!r.allow) return { ok: false, text: r.message ?? '群里的人类拒绝了这次操作。换一种做法，或在回复里说明需要什么。' };
      return await this.exec(name, a);
    } catch (err) {
      return { ok: false, text: String((err as Error)?.message ?? err) };
    }
  }

  private async exec(name: string, a: Record<string, unknown>): Promise<Result> {
    const p = this.abs(a.path);
    switch (name) {
      case 'read_file': {
        const st = await stat(p);
        if (st.size > LIMITS.readBytes * 10) return { ok: false, text: `文件太大（${st.size} 字节）` };
        const lines = (await readFile(p, 'utf8')).split(/\r?\n/);
        const from = Math.max(1, Number(a.offset) || 1), n = Number(a.limit) || 2000;
        const part = lines.slice(from - 1, from - 1 + n).map((l, i) => `${String(from + i).padStart(5)}  ${l}`).join('\n');
        const more = from - 1 + n < lines.length ? `\n…（共 ${lines.length} 行，用 offset 继续读）` : '';
        return { ok: true, text: clip(part, LIMITS.readBytes) + more };
      }
      case 'list_dir': {
        const entries = await readdir(p, { withFileTypes: true });
        return { ok: true, text: entries.map(e => e.name + (e.isDirectory() ? '/' : '')).sort().join('\n') || '（空目录）' };
      }
      case 'search': {
        let re: RegExp;
        try { re = new RegExp(str(a.pattern)); } catch (err) { return { ok: false, text: `正则无效：${(err as Error).message}` }; }
        const glob = str(a.glob) ? globRe(str(a.glob)) : null;
        const hits: string[] = [];
        await walk(p, async f => {
          if (glob && !glob.test(f.split(/[\\/]/).pop()!)) return;
          const st = await stat(f);
          if (st.size > 1_000_000) return;
          const text = await readFile(f, 'utf8').catch(() => '');
          if (text.includes('\u0000')) return;
          text.split(/\r?\n/).forEach((l, i) => { if (hits.length < LIMITS.searchMatches && re.test(l)) hits.push(`${relative(this.cwd, f) || f}:${i + 1}: ${l.slice(0, 200)}`); });
        }, () => hits.length >= LIMITS.searchMatches);
        return { ok: true, text: hits.length ? hits.join('\n') : '没有匹配' };
      }
      case 'write_file': {
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, str(a.content));
        return { ok: true, text: `已写入 ${p}` };
      }
      case 'edit_file': {
        const text = await readFile(p, 'utf8');
        const oldS = str(a.old_string), newS = str(a.new_string);
        if (!oldS) return { ok: false, text: 'old_string 不能为空' };
        const count = text.split(oldS).length - 1;
        if (!count) return { ok: false, text: '文件里没有找到 old_string（注意空格和换行要完全一致）' };
        if (count > 1 && !a.replace_all) return { ok: false, text: `old_string 出现了 ${count} 次；请提供更多上下文让它唯一，或设置 replace_all` };
        await writeFile(p, a.replace_all ? text.split(oldS).join(newS) : text.replace(oldS, () => newS));
        return { ok: true, text: `已修改 ${p}（${a.replace_all ? count : 1} 处）` };
      }
      case 'delete_file':
        await rm(p);
        return { ok: true, text: `已删除 ${p}` };
      case 'run_command':
        return runCommand(str(a.command), a.cwd ? this.abs(a.cwd) : this.cwd, this.req.signal);
      default:
        return { ok: false, text: `没有这个工具：${name}` };
    }
  }
}

async function walk(dir: string, onFile: (f: string) => Promise<void>, stop: () => boolean, depth = 0): Promise<void> {
  if (depth > 12 || stop()) return;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    if (stop()) return;
    const f = join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(f, onFile, stop, depth + 1); }
    else if (e.isFile()) await onFile(f);
  }
}

const globRe = (g: string) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');

function runCommand(command: string, cwd: string, signal: AbortSignal): Promise<Result> {
  return new Promise(res => {
    const child = spawn(command, { cwd, shell: true, env: agentEnv('command') as NodeJS.ProcessEnv, windowsHide: true });
    let out = '';
    const add = (d: Buffer) => { out += d.toString('utf8'); if (out.length > LIMITS.toolOutput * 2) out = out.slice(-LIMITS.toolOutput * 2); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
      else child.kill('SIGTERM');
    };
    const timer = setTimeout(() => { out += '\n（超时，已终止）'; kill(); }, LIMITS.commandMs);
    signal.addEventListener('abort', kill, { once: true });
    child.on('error', err => { clearTimeout(timer); res({ ok: false, text: String(err.message) }); });
    child.on('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      res({ ok: code === 0, text: `${clip(out.trim(), LIMITS.toolOutput) || '（没有输出）'}\n\n退出码：${code}` });
    });
  });
}
