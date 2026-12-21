import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';
import { buildApp } from '../src/app.ts';

// Tests must not depend on whether lark-cli is installed on this machine
// (test/lark.test.ts points it at a fake instead).
process.env.AGENTCHAT_LARK_CLI ??= '0';

// A tiny HTTP client that keeps one session cookie, like a browser tab.
export class Client {
  cookie = '';
  constructor(public base: string) {}

  async req(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(this.base + path, {
      method,
      headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(this.cookie ? { cookie: this.cookie } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) this.cookie = set.split(';')[0]!;
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data: data as any };
  }

  // Open a socket and collect every event it receives.
  async socket() {
    const ws = new WebSocket(this.base.replace('http', 'ws') + '/api/ws', { headers: { cookie: this.cookie } });
    const events: any[] = [];
    ws.on('message', d => events.push(JSON.parse(String(d))));
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const waitFor = async (pred: (e: any) => boolean, ms = 2000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const hit = events.find(pred);
        if (hit) return hit;
        await new Promise(r => setTimeout(r, 20));
      }
      throw new Error('event not received');
    };
    return { ws, events, waitFor };
  }
}

export interface ServerOptions {
  adapters?: Record<string, import('../src/agents/adapter.ts').AgentAdapter>;
  extraModels?: import('@agentchat/shared').AgentModel[];
  lanAddresses?: () => import('../src/share.ts').LanAddress[];
  envHost?: string;
  dir?: string;      // reuse a data folder (restart tests)
  port?: number;
  triage?: import('../src/agents/triage.ts').Triage | null;
  worktreeRoot?: string;
}

export async function startServer(opts: ServerOptions = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'agentchat-test-'));
  const repo = join(dir, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  const plain = join(dir, 'plain');
  mkdirSync(plain, { recursive: true });
  const { app, db, runner, share, nodes } = await buildApp({
    dbFile: join(dir, 'test.db'), adapters: opts.adapters, extraModels: opts.extraModels, detectRuntimes: false,
    lanAddresses: opts.lanAddresses ?? (() => []), envHost: opts.envHost, globalDefsDir: join(dir, 'global-defs'), themesDir: join(dir, 'themes'),
    triage: opts.triage, worktreeRoot: opts.worktreeRoot ?? join(dir, 'wt'),
  });
  // A test database is thrown away, so it need not survive a power cut. Without
  // this every commit waits for an fsync; with ~20 test files flushing at once
  // (plus git writing worktrees) Windows can stall a flush for 5–10 s, which
  // freezes that test process's event loop and makes timing-based waits fail.
  db.exec('PRAGMA synchronous = OFF');
  await app.listen({ port: opts.port ?? 0, host: '127.0.0.1' });
  const port = (app.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  return { app, runner, share, nodes, dir, base, port, repo, plain, client: (b = base) => new Client(b) };
}
