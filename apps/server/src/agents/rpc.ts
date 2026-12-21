import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { shellSafeCommand, winNeedsShell } from './cli-bin.ts';

// Minimal JSON-RPC 2.0 over a child process's stdin/stdout (one JSON message
// per line). Used for Codex `app-server` and ACP agents (Kiro, Gemini, ...).
// The other side may also send requests (permission prompts, tool calls);
// `onRequest` answers them.

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout };

// Turns pushed values into an async iterable: adapters push events from RPC
// callbacks and the runner reads them with for-await.
export class EventQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter: (() => void) | null = null;
  private done = false;

  push(v: T): void { if (this.done) return; this.items.push(v); this.wake(); }
  end(): void { this.done = true; this.wake(); }
  private wake() { const w = this.waiter; this.waiter = null; w?.(); }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.done) return;
      await new Promise<void>(r => (this.waiter = r));
    }
  }
}

export class RpcError extends Error {
  constructor(public code: number, message: string, public data?: unknown) { super(message); }
}

export interface RpcOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  jsonrpcField?: boolean;   // include "jsonrpc": "2.0" (ACP needs it; Codex accepts it)
  trace?: (dir: 'in' | 'out', msg: unknown) => void;
}

export class StdioRpc {
  private proc: ChildProcess;
  private nextId = 1;
  private pending = new Map<number | string, Pending>();
  private buf = '';
  private stderr: string[] = [];
  private requestHandler: (method: string, params: any) => Promise<unknown> = async m => { throw new RpcError(-32601, `method not found: ${m}`); };
  private notificationHandler: (method: string, params: any) => void = () => {};
  readonly exited: Promise<number | null>;
  closed = false;

  constructor(command: string, args: string[], private opts: RpcOptions = {}) {
    // AGENTCHAT_RPC_TRACE=<dir>: log every message to <dir>/<command>-<time>.jsonl (debugging runtimes).
    const traceDir = process.env.AGENTCHAT_RPC_TRACE;
    if (traceDir && !opts.trace) {
      mkdirSync(traceDir, { recursive: true });
      const file = join(traceDir, `${basename(command).replace(/\W+/g, '_')}-${Date.now()}.jsonl`);
      this.opts = { ...opts, trace: (dir, msg) => appendFileSync(file, JSON.stringify({ t: Date.now(), dir, msg }) + '\n') };
    }
    // npm shims on Windows are .cmd files, which only run through a shell.
    const useShell = winNeedsShell(command);
    this.proc = spawn(shellSafeCommand(command, useShell), args, { cwd: opts.cwd, env: opts.env as NodeJS.ProcessEnv, shell: useShell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdout!.setEncoding('utf8');
    this.proc.stdout!.on('data', (d: string) => this.onData(d));
    this.proc.stderr!.setEncoding('utf8');
    this.proc.stderr!.on('data', (d: string) => { this.stderr.push(d); if (this.stderr.length > 80) this.stderr.shift(); });
    this.exited = new Promise(res => this.proc.on('exit', code => {
      this.closed = true;
      for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error(`进程已退出（${code}）：${this.stderrTail(400)}`)); }
      this.pending.clear();
      res(code);
    }));
    this.proc.on('error', err => { this.stderr.push(String(err)); });
  }

  stderrTail(n = 1000): string { return this.stderr.join('').slice(-n).trim(); }

  onRequest(h: (method: string, params: any) => Promise<unknown>) { this.requestHandler = h; }
  onNotification(h: (method: string, params: any) => void) { this.notificationHandler = h; }

  request<T = any>(method: string, params: unknown, timeoutMs = 0): Promise<T> {
    if (this.closed) return Promise.reject(new Error(`进程已退出：${this.stderrTail(400)}`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve: resolve as (v: unknown) => void, reject };
      if (timeoutMs) p.timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method} 超时（${timeoutMs}ms）`)); }, timeoutMs);
      this.pending.set(id, p);
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void { this.write({ method, params }); }

  close(): void {
    if (this.closed) return;
    try { this.proc.stdin!.end(); } catch { /* ignore */ }
    // Give the process a moment to exit on its own, then make sure it is gone
    // (on Windows a shell-wrapped child needs its whole tree killed).
    setTimeout(() => {
      if (this.closed || !this.proc.pid) return;
      if (process.platform === 'win32') spawn('taskkill', ['/pid', String(this.proc.pid), '/T', '/F'], { windowsHide: true });
      else this.proc.kill('SIGTERM');
    }, 1500).unref();
  }

  private write(msg: Record<string, unknown>) {
    const full = this.opts.jsonrpcField === false ? msg : { jsonrpc: '2.0', ...msg };
    this.opts.trace?.('out', full);
    this.proc.stdin!.write(JSON.stringify(full) + '\n');
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { this.stderr.push(`[stdout] ${line}\n`); continue; }
      this.opts.trace?.('in', msg);
      void this.dispatch(msg);
    }
  }

  private async dispatch(msg: any) {
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      try {
        const result = await this.requestHandler(msg.method, msg.params);
        this.write({ id: msg.id, result: result ?? null });
      } catch (err) {
        const e = err instanceof RpcError ? err : new RpcError(-32603, String((err as Error)?.message ?? err));
        this.write({ id: msg.id, error: { code: e.code, message: e.message, ...(e.data !== undefined ? { data: e.data } : {}) } });
      }
      return;
    }
    if (msg.method) { this.notificationHandler(msg.method, msg.params); return; }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new RpcError(msg.error.code ?? -1, msg.error.message ?? 'error', msg.error.data));
    else p.resolve(msg.result);
  }
}
