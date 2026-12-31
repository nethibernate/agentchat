import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { FILE_LIMITS, SAFE_IMAGE_MIMES } from '@agentchat/shared';
import { GROUP_TOOL_PREFIX, summarizeTool, type AgentAdapter, type AgentEvent, type ApprovalRequest, type TurnRequest } from './adapter.ts';
import { findCli, type CliName } from './cli-bin.ts';
import { agentEnv } from './env.ts';
import { textToolGuide } from './group-tools.ts';
import { costOf, creditCostUsd, priceFor } from './model-meta.ts';
import { EventQueue, RpcError, StdioRpc } from './rpc.ts';

// Agents that speak the Agent Client Protocol over stdio (Kiro CLI and
// Antigravity CLI; others work the same way). One process per turn; the agent
// keeps sessions itself, so session/load continues a member's conversation.
// Group tools reach the agent as an MCP server over HTTP (toolsUrl).
//
// Permissions: the agent asks with session/request_permission; each request
// goes to the group's approve() by tool kind (execute → command rules,
// edit → path rules). "Always" options are never picked: the group keeps its
// own rules.

export interface AcpAgentConfig {
  label: string;
  command: string;
  args: string[];
  modelFlag?: string;    // passes the member's model on the command line
  prepare?: () => void;  // runs before each turn (e.g. writes the agent's own settings)
  ownFiles?: () => string; // a folder of the agent's own that it may always read (its tool descriptions)
}

// Mutable so tests can shorten it.
export const ACP_LIMITS = {
  cancelGraceMs: 15_000,   // after a stop, how long the agent gets to wind down before it is closed
};

// Antigravity keeps AgentChat's sessions and settings in a folder of their own
// (~/.gemini/agentchat), apart from the user's own `agy`. Its settings make it
// ask before reading, writing and running anything, so every such call reaches
// the group's rules; the sign-in is shared with the user's `agy`.
export const ANTIGRAVITY_DIR = 'agentchat';
export const antigravityHome = () => join(homedir(), '.gemini', ANTIGRAVITY_DIR);
export const ANTIGRAVITY_SETTINGS = {
  allowNonWorkspaceAccess: false,
  permissions: { ask: ['read_file(*)', 'write_file(*)', 'command(*)', 'read_url(*)', 'execute_url(*)'] },
};
function prepareAntigravity(): void {
  const file = join(antigravityHome(), 'settings.json');
  const want = JSON.stringify(ANTIGRAVITY_SETTINGS, null, 2);
  try { if (readFileSync(file, 'utf8') === want) return; } catch { /* not there yet */ }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, want);
}

export const ACP_AGENTS: Record<string, AcpAgentConfig> = {
  // The v3 engine needs an interactive Kiro sign-in even when `kiro-cli chat` works.
  kiro: { label: 'Kiro CLI', command: 'kiro-cli', args: ['acp', '--agent-engine', 'v2'], modelFlag: '--model' },
  antigravity: {
    label: 'Antigravity CLI', command: 'agy', args: ['acp', '--app-data-dir', ANTIGRAVITY_DIR, '--disable-telemetry'],
    prepare: prepareAntigravity, ownFiles: () => join(antigravityHome(), 'mcp'),
  },
};

type ConfigOption = { id: string; category?: string; currentValue?: string; options?: { value: string }[] };
type SessionInfo = { sessionId?: string; models?: { currentModelId?: string }; configOptions?: ConfigOption[] };

type ToolCall = {
  toolCallId: string; title?: string | null; name?: string | null; kind?: string | null; status?: string | null;
  rawInput?: unknown; locations?: { path: string }[] | null;
  content?: { type?: string; content?: { type?: string; text?: string }; path?: string }[] | null; rawOutput?: unknown;
};

// What a finished tool call returned: its text content, a diff's file, or the raw output.
function acpText(tc: ToolCall): string {
  const parts = (tc.content ?? []).map(c => (c.type === 'content' ? c.content?.text ?? '' : c.type === 'diff' ? `修改 ${c.path ?? ''}` : '')).filter(Boolean);
  if (parts.length) return parts.join('\n');
  if (tc.rawOutput === undefined || tc.rawOutput === null) return '';
  return typeof tc.rawOutput === 'string' ? tc.rawOutput : JSON.stringify(tc.rawOutput);
}

export class AcpAdapter implements AgentAdapter {
  constructor(private agents: Record<string, AcpAgentConfig> = ACP_AGENTS) {}

  async *run(req: TurnRequest): AsyncIterable<AgentEvent> {
    const name = req.runtime.slice('acp:'.length);
    const cfg = this.agents[name];
    if (!cfg) { yield { type: 'error', message: `未配置 ACP 运行方式：${name}` }; return; }
    const q = new EventQueue<AgentEvent>();
    const turn = new AcpTurn(req, q, cfg);
    const driving = turn.drive()
      .catch(err => q.push(turn.failure(err)))
      .finally(() => q.end());
    try {
      for await (const ev of q) yield ev;
    } finally {
      turn.dispose();
      await driving;
    }
  }
}

class AcpTurn {
  private rpc: StdioRpc;
  private sessionId = '';
  private loading = false;            // session/load replays history as updates; ignore it
  private tools = new Map<string, ToolCall>();
  private reported = new Set<string>();
  private finishedTools = new Set<string>();
  private segment = '';
  private lastSegment = '';
  private inText = false;
  private credits = 0;
  private budgetHit = false;
  private contextPct: number | null = null;  // Kiro reports how full the context is, in percent
  private mcpBlocked = false;
  private lastDenied: { summary: string; message?: string } | null = null;
  private t0 = Date.now();
  private cwd: string;
  private killTimer: NodeJS.Timeout | null = null;
  // Stop: ask the agent to cancel; an agent that does not wind down in time is
  // closed (session/prompt then fails and the turn ends as stopped).
  private onAbort = () => {
    if (this.sessionId) this.rpc.notify('session/cancel', { sessionId: this.sessionId });
    this.killTimer ??= setTimeout(() => this.rpc.close(), ACP_LIMITS.cancelGraceMs);
    this.killTimer.unref?.();
  };

  constructor(private req: TurnRequest, private out: EventQueue<AgentEvent>, private cfg: AcpAgentConfig) {
    this.cwd = (req.editsAllowed && req.writableDirs.find(d => req.cwds.includes(d))) || req.cwds[0]!;
    const args = [...cfg.args, ...(cfg.modelFlag && req.model ? [cfg.modelFlag, req.model] : [])];
    cfg.prepare?.();
    const env = agentEnv('acp');
    const resolvedCmd = (cfg.command === 'agy' || cfg.command === 'kiro-cli')
      ? (findCli(cfg.command as CliName, { env }) ?? cfg.command)
      : cfg.command;
    this.rpc = new StdioRpc(resolvedCmd, args, { cwd: this.cwd, env });
    this.rpc.onNotification((m, p) => this.onNotification(m, p));
    this.rpc.onRequest((m, p) => this.onRequest(m, p));
    req.signal.addEventListener('abort', this.onAbort);
  }

  async drive(): Promise<void> {
    const { req, rpc } = this;
    if (req.signal.aborted) { this.out.push({ type: 'error', message: '已被停止' }); return; }
    const init = await rpc.request<{ agentCapabilities?: { loadSession?: boolean; mcpCapabilities?: { http?: boolean }; promptCapabilities?: { image?: boolean }; sessionCapabilities?: { additionalDirectories?: unknown } } }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' },
    }, 90000);
    const caps = init.agentCapabilities ?? {};
    const mcpServers = req.toolsUrl && caps.mcpCapabilities?.http ? [{ type: 'http', name: 'agentchat', url: req.toolsUrl, headers: [] }] : [];
    const extraDirs = req.cwds.filter(d => d !== this.cwd);
    const dirs = caps.sessionCapabilities?.additionalDirectories && extraDirs.length ? { additionalDirectories: extraDirs } : {};

    let session: SessionInfo = {};
    let fresh = true;
    if (req.resumeId) {
      if (!caps.loadSession) { this.out.push({ type: 'error', message: `${this.cfg.label} 不支持继续之前的会话`, resumeFailed: true }); return; }
      this.loading = true;
      try {
        session = await rpc.request('session/load', { sessionId: req.resumeId, cwd: this.cwd, mcpServers, ...dirs }, 120000) ?? {};
      } catch (err) {
        this.out.push({ type: 'error', message: `无法继续之前的 ${this.cfg.label} 会话：${errText(err)}`, resumeFailed: true });
        return;
      } finally {
        this.loading = false;
      }
      this.sessionId = req.resumeId;
      fresh = false;
    } else {
      const s = await rpc.request<SessionInfo & { sessionId: string }>('session/new', { cwd: this.cwd, mcpServers, ...dirs }, 120000);
      this.sessionId = s.sessionId;
      session = s;
    }
    this.out.push({ type: 'session', id: this.sessionId });
    await this.chooseModel(session);
    if (req.signal.aborted) { this.out.push({ type: 'error', message: '已被停止' }); return; }

    // No system-prompt capability in ACP agents we know: the member's standing
    // instructions open the first message of a session instead. Without MCP
    // (not supported, or switched off — Kiro reports "mcp/governance_disabled"),
    // the group tools are offered as text calls the runner picks up.
    const toolsReachable = mcpServers.length > 0 && !this.mcpBlocked;
    const guide = !toolsReachable && req.tools.length ? `\n\n${textToolGuide(req.tools)}` : '';
    const text = (fresh ? `${req.systemAppend}\n\n---\n\n${req.prompt}` : req.prompt) + guide;
    const promptBlocks: Record<string, unknown>[] = [{ type: 'text', text }];
    if (caps.promptCapabilities?.image && req.images?.length) {
      for (const img of req.images) {
        if (!SAFE_IMAGE_MIMES.has(img.mime) || !existsSync(img.path)) continue;
        try {
          if (statSync(img.path).size > FILE_LIMITS.maxImagePromptBytes) continue;
          promptBlocks.push({ type: 'image', mimeType: img.mime, data: readFileSync(img.path).toString('base64') });
        } catch { /* fallback: path is still present in text prompt */ }
      }
    }
    const res = await rpc.request<{ stopReason: string; usage?: { inputTokens?: number; outputTokens?: number; cachedReadTokens?: number } }>('session/prompt', { sessionId: this.sessionId, prompt: promptBlocks }, 0);
    for (const id of this.reported) if (!this.finishedTools.has(id)) this.out.push({ type: 'tool_result', id, ok: res.stopReason === 'end_turn' });
    const durationMs = Date.now() - this.t0;
    if (this.contextPct !== null) this.out.push({ type: 'context', used: Math.round(this.contextPct), window: 100 });
    // Kiro reports credits; Antigravity reports the turn's tokens with the result.
    const u = res.usage;
    const usageText = this.credits ? `${this.credits.toFixed(this.credits < 1 ? 3 : 2)} credits`
      : u?.inputTokens || u?.outputTokens
        ? `${kTokens((u.inputTokens ?? 0) + (u.cachedReadTokens ?? 0))} 输入${u.cachedReadTokens ? `（缓存 ${kTokens(u.cachedReadTokens)}）` : ''} · ${kTokens(u.outputTokens ?? 0)} 输出 tokens`
        : '';
    const p = priceFor(req.model);
    const costUsd = this.credits ? creditCostUsd(this.credits)
      : p && u ? costOf(p, { input: u.inputTokens ?? 0, cached: u.cachedReadTokens ?? 0, output: u.outputTokens ?? 0 }) : 0;
    const body = this.segment.trim() ? this.segment : this.lastSegment;
    if (req.signal.aborted || (res.stopReason === 'cancelled' && !this.budgetHit)) {
      this.out.push({ type: 'error', message: '已被停止' });
    } else if (this.budgetHit) {
      this.out.push({ type: 'result', text: '本轮花费达到上限，已停止', isError: true, costUsd, durationMs, budgetExceeded: true, ...(usageText ? { usageText } : {}) });
    } else if (res.stopReason === 'refusal') {
      this.out.push({ type: 'result', text: `${this.cfg.label} 拒绝了这个请求`, isError: true, costUsd, durationMs, ...(usageText ? { usageText } : {}) });
    } else if (this.lastDenied) {
      const detail = this.lastDenied.summary ? `「${this.lastDenied.summary.slice(0, 120)}」` : '某项操作';
      const why = this.lastDenied.message ? `（${this.lastDenied.message}）` : '';
      const text = body.trim()
        ? `${body}\n\n⚠ 随后在执行 ${detail} 时被权限规则拦截${why}，${this.cfg.label} 未继续输出。`
        : `⚠ 本轮在执行 ${detail} 时被权限规则拦截${why}，${this.cfg.label} 随即中止了本轮输出（前面已完成的步骤保留在上方执行记录中）。`;
      this.out.push({
        type: 'result', text, isError: false, costUsd, durationMs, ...(usageText ? { usageText } : {}),
      });
    } else {
      const note = res.stopReason === 'end_turn' ? '' : `（${res.stopReason === 'max_tokens' ? '回复达到长度上限' : '达到单轮请求上限'}）`;
      this.out.push({ type: 'result', text: body + (note && body ? `\n\n${note}` : note), isError: false, costUsd, durationMs, ...(usageText ? { usageText } : {}) });
    }
  }

  // The member's model and effort. Agents with session config options
  // (Antigravity: "model", "thought_level") take them there; others take the
  // model through session/set_model (or on the command line).
  private async chooseModel(session: SessionInfo): Promise<void> {
    const { req, rpc } = this;
    const opts = session.configOptions ?? [];
    const set = async (category: string, value: string) => {
      const o = opts.find(x => (x.category ?? x.id) === category);
      if (!o || !value || o.currentValue === value || !(o.options ?? []).some(v => v.value === value)) return !!o && o.currentValue === value;
      await rpc.request('session/set_config_option', { sessionId: this.sessionId, configId: o.id, value }, 30000).catch(() => {});
      return true;
    };
    const modelSet = await set('model', req.model);
    const current = session.models?.currentModelId;
    if (!modelSet && req.model && current && current !== req.model) {
      await rpc.request('session/set_model', { sessionId: this.sessionId, modelId: req.model }, 30000).catch(() => {});
    }
    await set('thought_level', req.effort);
  }

  failure(err: unknown): AgentEvent {
    if (this.req.signal.aborted) return { type: 'error', message: '已被停止' };
    if (this.budgetHit) {
      const usageText = this.credits ? `${this.credits.toFixed(this.credits < 1 ? 3 : 2)} credits` : '';
      return { type: 'result', text: '本轮花费达到上限，已停止', isError: true, costUsd: creditCostUsd(this.credits), durationMs: Date.now() - this.t0, budgetExceeded: true, ...(usageText ? { usageText } : {}) };
    }
    let message = errText(err);
    if (/ENOENT|not recognized|找不到/.test(message + this.rpc.stderrTail(200))) message = `找不到 ${this.cfg.command} 命令，请先安装 ${this.cfg.label} 并登录`;
    return { type: 'error', message: message.slice(0, 500) };
  }

  dispose(): void {
    this.req.signal.removeEventListener('abort', this.onAbort);
    if (this.killTimer) clearTimeout(this.killTimer);
    this.rpc.close();
  }

  // ---- what the agent reports ----

  private checkCreditBudget(): void {
    if (!this.budgetHit && Number.isFinite(this.req.budgetUsd) && this.req.budgetUsd > 0 && creditCostUsd(this.credits) >= this.req.budgetUsd) {
      this.budgetHit = true;
      this.onAbort();
    }
  }

  private onNotification(method: string, p: any): void {
    if (method === '_kiro.dev/mcp/governance_disabled') { this.mcpBlocked = true; return; }
    if (method === '_kiro.dev/metadata') {
      const mu = Array.isArray(p?.meteringUsage) ? p.meteringUsage as { value?: number; unit?: string }[] : [];
      const c = mu.filter(x => /credit/i.test(String(x.unit ?? ''))).reduce((s, x) => s + (Number(x.value) || 0), 0);
      if (c) { this.credits = c; this.checkCreditBudget(); }
      if (typeof p?.contextUsagePercentage === 'number' && !this.loading) this.contextPct = p.contextUsagePercentage;
      return;
    }
    if (method !== 'session/update' || this.loading) return;
    if (p?.sessionId && this.sessionId && p.sessionId !== this.sessionId) return;
    const u = p?.update ?? {};
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const t = u.content?.type === 'text' ? String(u.content.text ?? '') : '';
        if (!t) return;
        if (t.trim()) this.lastDenied = null;
        if (!this.inText) {
          if (this.segment.trim()) this.lastSegment = this.segment;
          this.segment = '';
          this.inText = true;
          this.out.push({ type: 'segment' });
        }
        this.segment += t;
        this.out.push({ type: 'text_delta', text: t });
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onTool(u as ToolCall);
        return;
      case 'usage_update':
        if (u.cost?.currency && /credit/i.test(u.cost.currency) && Number(u.cost.amount)) {
          this.credits = Number(u.cost.amount);
          this.checkCreditBudget();
        }
        return;
    }
  }

  private onTool(u: ToolCall): void {
    const prev = this.tools.get(u.toolCallId);
    const tc: ToolCall = { ...prev, ...Object.fromEntries(Object.entries(u).filter(([, v]) => v !== null && v !== undefined)) } as ToolCall;
    this.tools.set(u.toolCallId, tc);
    this.inText = false;
    const hadInput = !!prev && Object.keys(obj(prev.rawInput)).length > 0;
    const nowInput = Object.keys(obj(tc.rawInput)).length > 0;
    if (!this.reported.has(tc.toolCallId) || (!hadInput && nowInput)) {
      // Agents often send the input in a later update; report the call again then.
      this.reported.add(tc.toolCallId);
      const shown = this.display(tc);
      this.out.push({ type: 'tool_call', id: tc.toolCallId, name: shown.name, input: shown.input });
    }
    if ((tc.status === 'completed' || tc.status === 'failed') && !this.finishedTools.has(tc.toolCallId)) {
      this.finishedTools.add(tc.toolCallId);
      this.out.push({ type: 'tool_result', id: tc.toolCallId, ok: tc.status === 'completed', text: acpText(tc) });
    }
  }

  // A call to our own MCP server: kind "other", and both the server name and
  // a group tool name appear as words. A shell command or search that merely
  // mentions "update_task" must not pass as one (group tools skip approval).
  private groupTool(tc: ToolCall): string | undefined {
    // Antigravity: one call_mcp_tool with the server and tool named in its input.
    if (tc.name === 'call_mcp_tool') {
      const raw = lowerKeys(tc.rawInput);
      const tool = str(raw.toolname);
      return str(raw.servername) === 'agentchat' && this.req.tools.some(t => t.name === tool) ? tool : undefined;
    }
    if (tc.kind && tc.kind !== 'other') return undefined;
    const hay = `${tc.name ?? ''} ${tc.title ?? ''}`;
    if (!/(^|[^\w])agentchat([^\w]|$)/i.test(hay)) return undefined;
    return this.req.tools.map(t => t.name).find(n => new RegExp(`(^|[^\\w])${n}([^\\w]|$)`).test(hay));
  }

  private ownFile(tc: ToolCall): boolean {
    const dir = this.cfg.ownFiles?.();
    const file = this.asApproval(tc)?.input.file_path;
    if (!dir || typeof file !== 'string') return false;
    const rel = relative(resolve(dir), resolve(file));
    return !!rel && !rel.startsWith('..') && !/^[a-z]:/i.test(rel) && !rel.startsWith('/') && !rel.startsWith('\\');
  }

  // How a call shows in the chat: as the matching Claude-style tool when there is one.
  private display(tc: ToolCall): { name: string; input: Record<string, unknown> } {
    const g = this.groupTool(tc);
    if (g) return { name: GROUP_TOOL_PREFIX + g, input: tc.name === 'call_mcp_tool' ? obj(lowerKeys(tc.rawInput).arguments) : obj(tc.rawInput) };
    const ask = this.asApproval(tc);
    if (ask) return { name: ask.tool, input: ask.input };
    return { name: tc.title || tc.name || '工具', input: {} };
  }

  // The same mapping the group's permission rules understand.
  private asApproval(tc: ToolCall): Omit<ApprovalRequest, 'signal'> | null {
    const raw = lowerKeys(tc.rawInput);
    const path = str(raw.path) || str(raw.filepath) || str(raw.absolutepath) || str(raw.targetfile)
      || str(raw.searchpath) || str(raw.directorypath) || tc.locations?.[0]?.path || '';
    const abs = path ? resolve(this.cwd, path) : '';
    switch (tc.kind) {
      case 'execute': {
        const command = str(raw.command) || str(raw.cmd) || str(raw.commandline) || tc.title || '';
        return { tool: 'Bash', input: { command } };
      }
      case 'edit': case 'delete': case 'move':
        return abs ? { tool: tc.kind === 'edit' && (tc.name === 'write_file' || /creat|new/i.test(`${tc.title} ${str(raw.command)}`)) ? 'Write' : 'Edit', input: { file_path: abs } } : null;
      case 'read':
        return abs ? { tool: 'Read', input: { file_path: abs } } : null;
      case 'search':
        return { tool: 'Grep', input: { pattern: str(raw.pattern) || str(raw.query) || tc.title || '', ...(abs ? { path: abs } : {}) } };
      case 'fetch':
        return { tool: 'WebFetch', input: { url: str(raw.url) || tc.title || '' } };
      default:
        return null;
    }
  }

  // ---- what the agent asks ----

  private async onRequest(method: string, p: any): Promise<unknown> {
    if (method !== 'session/request_permission') throw new RpcError(-32601, `AgentChat 不支持 ${method}`);
    const known = this.tools.get(p.toolCall?.toolCallId);
    const tc: ToolCall = { ...known, ...Object.fromEntries(Object.entries(p.toolCall ?? {}).filter(([, v]) => v !== null && v !== undefined)) } as ToolCall;
    const options = (p.options ?? []) as { optionId: string; kind: string }[];
    const pick = (allow: boolean) => {
      const o = options.find(x => x.kind === (allow ? 'allow_once' : 'reject_once'))
        ?? options.find(x => x.kind.startsWith(allow ? 'allow' : 'reject'));
      return o ? { outcome: { outcome: 'selected', optionId: o.optionId } } : { outcome: { outcome: 'cancelled' } };
    };
    if (this.req.signal.aborted) return { outcome: { outcome: 'cancelled' } };
    // The group's own tools never need a person.
    if (this.groupTool(tc)) { this.lastDenied = null; return pick(true); }
    // Nor does the agent reading its own tool descriptions (Antigravity reads an
    // MCP tool's schema from a file in its app folder before calling it).
    if (tc.kind === 'read' && this.ownFile(tc)) return pick(true);
    const ask = this.asApproval(tc) ?? { tool: tc.name || tc.title || 'tool', input: obj(tc.rawInput) };
    const r = await this.req.approve({ ...ask, signal: this.req.signal });
    // ACP has no reason field on a refusal; record it so if the agent aborts
    // the turn silently without text, we tell the group what was blocked.
    // A subsequent allowed tool clears any earlier denial since the turn moved on.
    if (r.allow) this.lastDenied = null;
    else this.lastDenied = { summary: summarizeTool(ask.tool, ask.input), message: r.message };
    return pick(r.allow);
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
// Antigravity spells its inputs Path / CommandLine / TargetFile: compare in lower case.
const lowerKeys = (v: unknown): Record<string, unknown> => Object.fromEntries(Object.entries(obj(v)).map(([k, x]) => [k.toLowerCase().replace(/_/g, ''), x]));
const kTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));
const str = (v: unknown) => (typeof v === 'string' ? v : '');
const errText = (err: unknown) => String((err as Error)?.message ?? err);
