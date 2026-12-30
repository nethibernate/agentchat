import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { ACTIVITY_EVERY_MS, epochMs, GROUP_TOOL_PREFIX, type AgentAdapter, type AgentEvent, type CompactRequest, type CompactResult, type TurnRequest } from './adapter.ts';
import { findCli } from './cli-bin.ts';
import { agentEnv, secretNames } from './env.ts';
import { costOf, priceFor } from './model-meta.ts';
import { EventQueue, RpcError, StdioRpc } from './rpc.ts';

// Codex CLI through `codex app-server` (JSON-RPC over stdio, one process per
// turn; threads persist under ~/.codex, so thread/resume continues a member's
// conversation). Group tools are Codex "dynamic tools" (experimental API).
//
// Permissions: approvalPolicy "untrusted" makes Codex ask before every patch
// and every command outside its own trusted list; each request goes to the
// group's approve() like Claude Code's canUseTool. The sandbox lets commands
// write only to this agent's writable dirs. Codex cannot take a reason with a
// decline, so a refusal with a message is sent after it with turn/steer.
//
// approvalsReviewer "user" on every thread and turn: a user's config.toml may
// route approvals to Codex's own auto-reviewer, which would decide in place of
// the group. The Codex process keeps its environment (a custom provider may
// read its key from it), but the commands Codex runs do not get AgentChat's keys.

export interface CodexOptions {
  command?: string;   // default "codex"
  args?: string[];    // default ["app-server"]
}

// Settings sent with thread/start and thread/resume (dotted config overrides;
// a table value replaces the whole table).
function threadSettings() {
  return {
    approvalsReviewer: 'user',
    config: {
      shell_environment_policy: {
        inherit: 'all',
        // Keep Codex's own rule that drops *KEY*, *SECRET*, *TOKEN* (spelled out:
        // the default has changed between versions).
        ignore_default_excludes: false,
        exclude: [...secretNames(), 'AGENTCHAT_*'],
      },
    },
  };
}

type Item = { type: string; id: string; [k: string]: any };
type Usage = { totalTokens: number; inputTokens: number; cachedInputTokens: number; outputTokens: number };

export class CodexAdapter implements AgentAdapter {
  constructor(private opts: CodexOptions = {}) {}

  async *run(req: TurnRequest): AsyncIterable<AgentEvent> {
    const q = new EventQueue<AgentEvent>();
    const turn = new CodexTurn(req, q, this.opts);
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

  // Compact a member's thread now (Codex's own compaction, run as a turn).
  async compact(req: CompactRequest): Promise<CompactResult> {
    const env = agentEnv('codex');
    const cmd = this.opts.command ?? findCli('codex', { env }) ?? 'codex';
    const rpc = new StdioRpc(cmd, this.opts.args ?? ['app-server'], { cwd: req.cwd, env });
    let window = 0, used = 0;
    let done!: (ok: boolean) => void;
    const finished = new Promise<boolean>(r => (done = r));
    rpc.onNotification((m, p) => {
      if (m === 'thread/tokenUsage/updated' && p.tokenUsage?.modelContextWindow) {
        window = p.tokenUsage.modelContextWindow; used = p.tokenUsage.last.inputTokens + p.tokenUsage.last.outputTokens;
      }
      if (m === 'thread/compacted') done(true);
      if (m === 'turn/completed') done(p.turn?.status === 'completed');
    });
    rpc.onRequest(async () => { throw new RpcError(-32601, 'not during compaction'); });
    const stopped = new Promise<boolean>(r => req.signal?.addEventListener('abort', () => { rpc.close(); r(false); }, { once: true }));
    try {
      await rpc.request('initialize', { clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, 60000);
      rpc.notify('initialized', {});
      await rpc.request('thread/resume', { threadId: req.sessionId, cwd: req.cwd, model: req.model || null, ...threadSettings() }, 60000);
      await rpc.request('thread/compact/start', { threadId: req.sessionId }, 60000);
      const ok = await Promise.race([finished, stopped, new Promise<boolean>(r => setTimeout(() => r(false), 5 * 60_000).unref())]);
      return { ok, message: ok ? '' : req.signal?.aborted ? '已被停止' : 'Codex 没有在 5 分钟内完成压缩', ...(window ? { used, window } : {}) };
    } catch (err) {
      return { ok: false, message: req.signal?.aborted ? '已被停止' : errText(err).slice(0, 300) };
    } finally {
      rpc.close();
    }
  }
}

class CodexTurn {
  private rpc: StdioRpc;
  private items = new Map<string, Item>();
  private reported = new Set<string>();
  private answered = new Map<string, string>();   // group tool call id → what AgentChat answered
  private mcpAsked = new Set<string>();
  private threadId = '';
  private turnId = '';
  private finalText = '';
  private lastError = '';
  // The account is out of usage (codexErrorInfo usageLimitExceeded, not a
  // retried rate limit); resetsAt from account/rateLimits/updated.
  private usageLimited = false;
  private resetsAt: number | undefined;
  private usageFirst: { total: Usage; last: Usage } | null = null;
  private usageTotal: Usage | null = null;
  private context: { used: number; window: number } | null = null;
  private finished!: (turn: { status: string; error?: { message?: string } | null }) => void;
  private turnDone = new Promise<{ status: string; error?: { message?: string } | null }>(r => (this.finished = r));
  private t0 = Date.now();
  private cwd: string;
  private writable: string[];
  private onAbort = () => this.interrupt();

  constructor(private req: TurnRequest, private out: EventQueue<AgentEvent>, opts: CodexOptions) {
    this.writable = req.editsAllowed ? req.writableDirs : [];
    this.cwd = this.writable.find(d => req.cwds.includes(d)) ?? req.cwds[0]!;
    const env = agentEnv('codex');
    const cmd = opts.command ?? findCli('codex', { env }) ?? 'codex';
    this.rpc = new StdioRpc(cmd, opts.args ?? ['app-server'], { cwd: this.cwd, env });
    this.rpc.onNotification((m, p) => this.onNotification(m, p));
    this.rpc.onRequest((m, p) => this.onRequest(m, p));
    req.signal.addEventListener('abort', this.onAbort);
  }

  async drive(): Promise<void> {
    const { req, rpc } = this;
    if (req.signal.aborted) { this.out.push({ type: 'error', message: '已被停止' }); return; }
    await rpc.request('initialize', {
      clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' },
      capabilities: { experimentalApi: true, requestAttestation: false },
    }, 60000);
    rpc.notify('initialized', {});
    // The member's skills: one more skills root for this app-server process.
    if (req.skillRoot) {
      await rpc.request('skills/extraRoots/set', { extraRoots: [join(req.skillRoot, 'skills')] }, 30000)
        .catch(err => console.warn('Codex skills/extraRoots/set:', errText(err)));
    }

    const common = {
      cwd: this.cwd,
      model: req.model || null,
      approvalPolicy: 'untrusted',
      sandbox: req.fullAccess ? 'danger-full-access' : this.writable.length ? 'workspace-write' : 'read-only',
      developerInstructions: req.systemAppend,
      ...threadSettings(),
    };
    let thread: { thread: { id: string } };
    if (req.resumeId) {
      try {
        thread = await rpc.request('thread/resume', { threadId: req.resumeId, ...common }, 60000);
      } catch (err) {
        this.out.push({ type: 'error', message: `无法继续之前的 Codex 会话：${errText(err)}`, resumeFailed: true });
        return;
      }
    } else {
      thread = await rpc.request('thread/start', {
        ...common,
        dynamicTools: req.tools.map(t => ({ type: 'function', name: t.name, description: t.description, inputSchema: z.toJSONSchema(z.object(t.shape)) })),
      }, 60000);
    }
    this.threadId = thread.thread.id;
    this.out.push({ type: 'session', id: this.threadId });

    const sandboxPolicy = req.fullAccess ? { type: 'dangerFullAccess' } : this.writable.length
      ? { type: 'workspaceWrite', writableRoots: this.writable, networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false }
      : { type: 'readOnly', networkAccess: false };
    const input: Record<string, unknown>[] = [{ type: 'text', text: req.prompt, text_elements: [] }];
    for (const img of req.images ?? []) {
      if (existsSync(img.path)) input.push({ type: 'localImage', path: img.path });
    }
    const started = await rpc.request<{ turn: { id: string } }>('turn/start', {
      threadId: this.threadId,
      input,
      cwd: this.cwd,
      sandboxPolicy,
      approvalsReviewer: 'user',
      ...(req.effort ? { effort: req.effort } : {}),
    }, 60000);
    this.turnId = started.turn.id;
    if (req.signal.aborted) this.interrupt();

    const turn = await Promise.race([
      this.turnDone,
      rpc.exited.then(code => ({ status: 'failed', error: { message: `Codex 进程意外退出（${code}）：${rpc.stderrTail(300)}` } })),
    ]);
    const durationMs = Date.now() - this.t0;
    if (this.context) this.out.push({ type: 'context', ...this.context });
    const usageText = this.usageText();
    const costUsd = this.estimatedCost();
    if (req.signal.aborted || (turn.status === 'interrupted' && !this.budgetHit)) {
      this.out.push({ type: 'error', message: '已被停止' });
    } else if (this.budgetHit) {
      this.out.push({ type: 'result', text: '本轮花费达到上限，已停止', isError: true, costUsd, durationMs, budgetExceeded: true, ...(usageText ? { usageText } : {}) });
    } else if (turn.status === 'completed') {
      this.out.push({ type: 'result', text: this.finalText, isError: false, costUsd, durationMs, ...(usageText ? { usageText } : {}) });
    } else {
      const why = turn.error?.message || this.lastError || `Codex 回合结束：${turn.status}`;
      const limited = this.usageLimited || (turn.error as { codexErrorInfo?: unknown } | null | undefined)?.codexErrorInfo === 'usageLimitExceeded';
      this.out.push({
        type: 'result', text: why.slice(0, 500), isError: true, costUsd, durationMs, ...(usageText ? { usageText } : {}),
        ...(limited ? { usageLimit: this.resetsAt ? { resetsAt: this.resetsAt } : {} } : {}),
      });
    }
  }

  failure(err: unknown): AgentEvent {
    if (this.req.signal.aborted) return { type: 'error', message: '已被停止' };
    let message = errText(err);
    if (/ENOENT|not recognized|找不到/.test(message + this.rpc.stderrTail(200))) message = '找不到 codex 命令，请先安装 Codex CLI 并登录';
    return { type: 'error', message: message.slice(0, 500) };
  }

  dispose(): void {
    this.req.signal.removeEventListener('abort', this.onAbort);
    this.rpc.close();
  }

  private interrupt(): void {
    if (!this.threadId || !this.turnId) return;
    this.rpc.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 10000).catch(() => {});
    // If Codex does not confirm in a few seconds, give up on it.
    setTimeout(() => this.finished({ status: 'interrupted' }), 5000).unref();
  }

  private activityAt = 0;
  private activity(): void {
    if (Date.now() - this.activityAt < ACTIVITY_EVERY_MS) return;
    this.activityAt = Date.now();
    this.out.push({ type: 'activity' });
  }

  private budgetHit = false;

  private turnUsage(): { input: number; cached: number; output: number } | null {
    if (!this.usageFirst || !this.usageTotal) return null;
    const base = this.usageFirst.total, first = this.usageFirst.last, now = this.usageTotal;
    const d = (k: keyof Usage) => Math.max(0, now[k] - base[k] + first[k]);
    return { input: d('inputTokens'), cached: d('cachedInputTokens'), output: d('outputTokens') };
  }

  private estimatedCost(): number {
    const u = this.turnUsage();
    const p = u ? priceFor(this.req.model) : undefined;
    if (!u || !p) return 0;
    return costOf(p, { input: Math.max(0, u.input - u.cached), cached: u.cached, output: u.output });
  }

  private usageText(): string {
    const u = this.turnUsage();
    if (!u) return '';
    return `${kTokens(u.input)} 输入${u.cached ? `（缓存 ${kTokens(u.cached)}）` : ''} · ${kTokens(u.output)} 输出 tokens`;
  }

  // ---- what Codex reports ----

  private onNotification(method: string, p: any): void {
    // Sub-agent threads report too: their work only shows as activity.
    if (p?.threadId && this.threadId && p.threadId !== this.threadId) { this.activity(); return; }
    switch (method) {
      case 'item/started': this.onItem(p.item, false); break;
      case 'item/completed': this.onItem(p.item, true); break;
      case 'item/agentMessage/delta': this.out.push({ type: 'text_delta', text: String(p.delta ?? '') }); break;
      case 'item/commandExecution/outputDelta': case 'item/mcpToolCall/progress': case 'item/reasoning/textDelta': case 'item/reasoning/summaryTextDelta':
        this.activity();
        break;
      case 'item/fileChange/patchUpdated': {
        const it = this.items.get(p.itemId);
        if (it) it.changes = p.changes;
        break;
      }
      case 'thread/tokenUsage/updated':
        if (p.turnId && this.turnId && p.turnId !== this.turnId) break;
        this.usageFirst ??= { total: p.tokenUsage.total, last: p.tokenUsage.last };
        this.usageTotal = p.tokenUsage.total;
        // How full the context is: the last request's input against the model's window.
        if (p.tokenUsage.modelContextWindow) this.context = { used: p.tokenUsage.last.inputTokens + p.tokenUsage.last.outputTokens, window: p.tokenUsage.modelContextWindow };
        if (!this.budgetHit && Number.isFinite(this.req.budgetUsd) && this.req.budgetUsd > 0 && this.estimatedCost() >= this.req.budgetUsd) {
          this.budgetHit = true;
          this.interrupt();
        }
        break;
      case 'error':
        if (!p.willRetry) {
          this.lastError = String(p.error?.message ?? '');
          if (p.error?.codexErrorInfo === 'usageLimitExceeded') this.usageLimited = true;
        }
        break;
      case 'account/rateLimits/updated': {
        // The latest reset among the windows that are used up.
        const rl = p.rateLimits ?? {};
        const full = [rl.primary, rl.secondary].filter((w: any) => w && w.usedPercent >= 100 && w.resetsAt);
        if (full.length) this.resetsAt = epochMs(Math.max(...full.map((w: any) => Number(w.resetsAt))));
        break;
      }
      case 'turn/completed':
        if (!this.turnId || p.turn?.id === this.turnId) this.finished(p.turn);
        break;
    }
  }

  private onItem(it: Item, done: boolean): void {
    if (!done) this.items.set(it.id, it);
    if (it.type === 'agentMessage') {
      if (!done) this.out.push({ type: 'segment' });
      else if (it.text) this.finalText = it.text;
      return;
    }
    const t = this.toolOf(it);
    if (!t) return;
    if (!this.reported.has(it.id)) {
      this.reported.add(it.id);
      this.out.push({ type: 'tool_call', id: it.id, ...t });
    }
    if (done) this.out.push({ type: 'tool_result', id: it.id, ok: toolOk(it), text: toolText(it) || this.answered.get(it.id) || '' });
  }

  private toolOf(it: Item): { name: string; input: Record<string, unknown> } | null {
    switch (it.type) {
      case 'commandExecution': {
        const u = unwrapShell(String(it.command ?? ''));
        return { name: u.tool, input: { command: u.command } };
      }
      case 'fileChange': {
        const changes = (it.changes ?? []) as { path: string; kind?: { type?: string } }[];
        const name = changes.length === 1 && changes[0]!.kind?.type === 'add' ? 'Write' : 'Edit';
        return { name, input: { file_path: changes.map(c => this.abs(c.path)).join('、') } };
      }
      case 'dynamicToolCall': return { name: GROUP_TOOL_PREFIX + it.tool, input: obj(it.arguments) };
      case 'mcpToolCall': return { name: `${it.server}.${it.tool}`, input: obj(it.arguments) };
      case 'webSearch': return { name: 'WebSearch', input: { query: String(it.query ?? '') } };
      default: return null;
    }
  }

  private abs(p: string): string { return resolve(this.cwd, p); }

  // ---- what Codex asks ----

  private async onRequest(method: string, p: any): Promise<unknown> {
    const { req } = this;
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const net = p.networkApprovalContext as { host: string; protocol: string } | null | undefined;
        const u = unwrapShell(String(p.command ?? this.items.get(p.itemId)?.command ?? ''));
        const r = net
          ? await req.approve({ tool: 'WebFetch', input: { url: `${net.protocol || 'https'}://${net.host}` }, signal: req.signal })
          : await req.approve({ tool: u.tool, input: { command: u.command }, signal: req.signal });
        if (!r.allow) this.steer(r.message);
        return { decision: r.allow ? 'accept' : 'decline' };
      }
      case 'item/fileChange/requestApproval': {
        const changes = await this.changesOf(p.itemId);
        const asks = changes.map(c => ({ tool: c.kind?.type === 'add' ? 'Write' : 'Edit', path: this.abs(c.path) }));
        if (p.grantRoot) asks.push({ tool: 'Write', path: this.abs(String(p.grantRoot)) });
        if (!asks.length) {
          this.steer('AgentChat 看不到这次要改哪些文件，已拒绝。请重新生成补丁。');
          return { decision: 'decline' };
        }
        for (const a of asks) {
          const r = await req.approve({ tool: a.tool, input: { file_path: a.path }, signal: req.signal });
          if (!r.allow) { this.steer(r.message); return { decision: 'decline' }; }
        }
        return { decision: 'accept' };
      }
      case 'item/tool/call': {
        const tool = req.tools.find(t => t.name === p.tool);
        const answer = (text: string, success: boolean) => { this.answered.set(String(p.callId ?? ''), text); return { contentItems: [{ type: 'inputText', text }], success }; };
        if (!tool) return answer(`没有这个工具：${p.tool}`, false);
        try {
          return answer(await tool.run(obj(p.arguments)), true);
        } catch (err) {
          return answer(errText(err), false);
        }
      }
      // Extra sandbox permissions: grant nothing (commands then ask one by one).
      case 'item/permissions/requestApproval': return { permissions: {}, scope: 'turn' };
      // Codex asks before running a tool from the user's own MCP servers
      // (e.g. desktop-commander): the group decides, as for Claude Code.
      case 'mcpServer/elicitation/request': {
        if (p.mode === 'url') return { action: 'decline', content: null, _meta: null };
        const item = [...this.items.values()].reverse()
          .find(i => i.type === 'mcpToolCall' && i.server === p.serverName && !this.mcpAsked.has(i.id));
        if (item) this.mcpAsked.add(item.id);
        const r = await req.approve({
          tool: item ? `${item.server}.${item.tool}` : String(p.serverName ?? 'mcp'),
          input: item ? obj(item.arguments) : { message: String(p.message ?? '') },
          signal: req.signal,
        });
        if (!r.allow) this.steer(r.message);
        return r.allow ? { action: 'accept', content: {}, _meta: null } : { action: 'decline', content: null, _meta: null };
      }
      // Questions go to the group as text, not to a dialog nobody sees.
      case 'item/tool/requestUserInput': return { answers: {} };
      case 'currentTime/read': return { currentTimeAt: Math.floor(Date.now() / 1000) };
      case 'applyPatchApproval': case 'execCommandApproval':
        return { decision: { denied: { rejection: 'AgentChat 只处理新版审批请求' } } };
      default: throw new RpcError(-32601, `AgentChat 不支持 ${method}`);
    }
  }

  // The approval request names only the item; its changes came with item/started.
  private async changesOf(itemId: string): Promise<{ path: string; kind?: { type?: string } }[]> {
    for (let i = 0; i < 20; i++) {
      const c = this.items.get(itemId)?.changes;
      if (Array.isArray(c) && c.length) return c;
      await new Promise(r => setTimeout(r, 100));
    }
    return [];
  }

  // Tell the model why something was refused (after the decline has been sent).
  private steer(message: string | undefined): void {
    if (!message || !this.turnId) return;
    setTimeout(() => {
      this.rpc.request('turn/steer', {
        threadId: this.threadId, expectedTurnId: this.turnId,
        input: [{ type: 'text', text: `（AgentChat）刚才的操作被拒绝：${message}`, text_elements: [] }],
      }, 15000).catch(() => {});
    }, 0);
  }
}

// What a finished item returned, for the step list.
function toolText(it: Item): string {
  switch (it.type) {
    case 'commandExecution': {
      const code = it.exitCode != null && it.exitCode !== 0 ? `退出码 ${it.exitCode}\n` : '';
      return code + String(it.aggregatedOutput ?? '');
    }
    case 'mcpToolCall':
      if (it.error) return String(it.error.message ?? JSON.stringify(it.error));
      return ((it.result?.content ?? []) as { type?: string; text?: string }[]).map(c => c.text ?? '').filter(Boolean).join('\n');
    case 'dynamicToolCall':
      return ((it.contentItems ?? []) as { text?: string }[]).map(c => c.text ?? '').filter(Boolean).join('\n');
    case 'fileChange':
      return ((it.changes ?? []) as { path: string; kind?: { type?: string } }[]).map(c => `${c.kind?.type ?? ''} ${c.path}`.trim()).join('\n');
    default:
      return '';
  }
}

function toolOk(it: Item): boolean {
  switch (it.type) {
    case 'commandExecution': return it.status === 'completed' && (it.exitCode ?? 0) === 0;
    case 'dynamicToolCall': return it.status === 'completed' && it.success !== false;
    case 'mcpToolCall': return it.status === 'completed' && !it.error;
    case 'fileChange': return it.status === 'completed';
    default: return it.status !== 'failed';
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {});
const errText = (err: unknown) => String((err as Error)?.message ?? err);
const kTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 100_000 ? 0 : 1)}k` : String(n));

// Codex reports commands as one shell-quoted string of the full invocation:
//   C:\...\pwsh.exe -Command 'node a.test.js; git status'   or   /bin/bash -lc 'npm test'
// (POSIX quoting, so a ' inside the script appears as '"'"'). The group's
// command rules look at the script inside the shell.
export function unwrapShell(cmd: string): { tool: 'Bash' | 'PowerShell'; command: string } {
  const words = shellWords(cmd);
  const exe = (words[0] ?? '').replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.exe$/, '');
  const after = (flag: RegExp) => {
    const i = words.findIndex((w, k) => k > 0 && flag.test(w));
    return i > 0 && i + 1 < words.length ? words.slice(i + 1).join(' ') : null;
  };
  if (exe === 'powershell' || exe === 'pwsh') {
    const c = after(/^-(command|c)$/i);
    if (c !== null) return { tool: 'PowerShell', command: c };
  } else if (exe === 'bash' || exe === 'sh' || exe === 'zsh') {
    const c = after(/^-l?c$/);
    if (c !== null) return { tool: 'Bash', command: c };
  } else if (exe === 'cmd') {
    const c = after(/^\/c$/i);
    if (c !== null) return { tool: 'Bash', command: c };
  }
  return { tool: 'Bash', command: cmd };
}

// Split a POSIX-quoted command line into words. A backslash outside quotes
// only escapes quotes, spaces and itself, so Windows paths survive.
export function shellWords(s: string): string[] {
  const out: string[] = [];
  let cur = '', has = false, i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      cur += j < 0 ? s.slice(i + 1) : s.slice(i + 1, j);
      i = j < 0 ? s.length : j + 1;
      has = true;
    } else if (c === '"') {
      i++;
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && i + 1 < s.length && '"\\$`'.includes(s[i + 1]!)) { cur += s[i + 1]; i += 2; } else cur += s[i++];
      }
      i++;
      has = true;
    } else if (c === '\\' && i + 1 < s.length && /[\s'"\\]/.test(s[i + 1]!)) {
      cur += s[i + 1]; i += 2; has = true;
    } else if (/\s/.test(c)) {
      if (has) { out.push(cur); cur = ''; has = false; }
      i++;
    } else {
      cur += c; i++; has = true;
    }
  }
  if (has) out.push(cur);
  return out;
}
