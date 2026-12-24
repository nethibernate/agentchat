import { utilityProcess, type UtilityProcess } from 'electron';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { readJson, writeJson } from './config.ts';
import { paths } from './paths.ts';
import { resourceEnv } from './server.ts';

// This computer as a peer node: ONE shared local daemon utility process owns
// this machine's single ModelCatalog, local tool diagnostics, local model tags,
// and multiplexed WebSocket connections to 0..N remote Hubs.
// Started lazily when at least one remote Hub is paired OR when the UI asks
// for local diagnostics/models while viewing a remote Hub.

interface NodeFile { hub: string; token: string; nodeId: string; name: string; userId?: string; allowedDirs: string[]; ceiling?: string }
export type NodeState =
  | { state: 'connecting' } | { state: 'online'; user: string; name: string; kinds: string[] }
  | { state: 'offline'; error?: string } | { state: 'refused'; why: string; error: string };

export interface NodeStatus {
  paired: boolean;
  suggestedName: string;
  autoPairOff?: boolean;
  nodeId?: string; name?: string; userId?: string; allowedDirs?: string[];
  state?: NodeState['state']; refusedWhy?: string; error?: string;
}

const slug = (origin: string) => new URL(origin).host.replace(/[^\w.-]/g, '_');
const home = (origin: string) => join(paths.data(), 'nodes', slug(origin));
const file = (origin: string) => join(home(origin), 'node.json');
const read = (origin: string) => readJson<NodeFile | null>(file(origin), null);

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const wanted = new Set<string>();
const states = new Map<string, NodeState>();
const refused = new Map<string, NodeState>();
const pending = new Map<string, PendingCall>();
let callSeq = 0;
let daemon: UtilityProcess | null = null;
let daemonReady = false;
let readyWaiters: Array<{ resolve: () => void; reject: (e: Error) => void }> = [];
let respawnTimer: ReturnType<typeof setTimeout> | null = null;
let stopping = false;
let changed: () => void = () => {};
let localModelsChanged: () => void = () => {};
export const onNodesChanged = (fn: () => void) => { changed = fn; };
export const onDaemonModelsChanged = (fn: () => void) => { localModelsChanged = fn; };

function flushWaiters(err?: Error) {
  const list = readyWaiters;
  readyWaiters = [];
  for (const w of list) {
    if (err) w.reject(err); else w.resolve();
  }
}

function sendHubStart(origin: string) {
  if (!daemon || !daemonReady || !read(origin)) return;
  states.set(origin, { state: 'connecting' });
  daemon.postMessage({ type: 'hub.start', origin, homeDir: home(origin) });
}

function ensureDaemon(): Promise<void> {
  if (daemon && daemonReady) return Promise.resolve();
  if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
  if (!daemon) {
    stopping = false;
    daemonReady = false;
    const proc = utilityProcess.fork(paths.nodeScript, ['daemon'], {
      serviceName: 'AgentChat node daemon',
      stdio: 'pipe',
      env: { ...process.env, ...resourceEnv() },
    });
    daemon = proc;
    proc.stdout?.on('data', (b: Buffer) => process.stdout.write(`[node] ${b}`));
    proc.stderr?.on('data', (b: Buffer) => process.stderr.write(`[node] ${b}`));
    proc.on('message', (raw: unknown) => {
      if (daemon !== proc) return;
      const m = raw as { type?: string; origin?: string; state?: NodeState; id?: string; ok?: boolean; result?: unknown; error?: string } | null;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'daemon.ready') {
        daemonReady = true;
        flushWaiters();
        for (const o of wanted) sendHubStart(o);
        changed();
      } else if (m.type === 'node' && m.origin && m.state) {
        states.set(m.origin, m.state);
        if (m.state.state === 'refused') {
          refused.set(m.origin, m.state);
          wanted.delete(m.origin);
        }
        changed();
      } else if (m.type === 'local.modelsChanged') {
        localModelsChanged();
      } else if (m.type === 'local.res' && m.id) {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(m.error || '本机操作失败'));
      }
    });
    proc.on('exit', code => {
      if (daemon !== proc) return;
      daemon = null;
      daemonReady = false;
      const err = new Error(`本机节点服务已退出（退出码 ${code}）`);
      flushWaiters(err);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
      pending.clear();
      for (const o of wanted) states.set(o, { state: 'offline' });
      changed();
      if (!stopping && wanted.size > 0) {
        respawnTimer = setTimeout(() => { respawnTimer = null; if (!stopping && wanted.size > 0) void ensureDaemon().catch(() => {}); }, 3000);
      }
    });
  }
  return new Promise<void>((resolve, reject) => {
    if (daemon && daemonReady) { resolve(); return; }
    readyWaiters.push({ resolve, reject });
  });
}

function start(origin: string) {
  if (wanted.has(origin) || !read(origin)) return;
  wanted.add(origin);
  refused.delete(origin);
  if (daemon && daemonReady) {
    sendHubStart(origin);
  } else {
    states.set(origin, { state: 'connecting' });
    void ensureDaemon().catch(() => {});
  }
}

function stop(origin: string) {
  wanted.delete(origin);
  states.delete(origin);
  if (daemon && daemonReady) daemon.postMessage({ type: 'hub.stop', origin });
}

export const nodes = {
  startAll(origins: string[]) { for (const o of origins) start(o); },

  stopAll() {
    stopping = true;
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    wanted.clear();
    states.clear();
    const proc = daemon;
    daemon = null;
    daemonReady = false;
    flushWaiters(new Error('应用正在退出'));
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('应用正在退出')); }
    pending.clear();
    proc?.kill();
  },

  isRunning: () => !!daemon,

  // Release an idle launcher-only daemon (no paired Hubs and no in-flight local RPCs)
  // once the local server has started to handle local diagnostics directly.
  stopIfIdle() {
    if (!daemon || wanted.size > 0 || pending.size > 0 || readyWaiters.length > 0) return;
    if (respawnTimer) { clearTimeout(respawnTimer); respawnTimer = null; }
    const proc = daemon;
    daemon = null;
    daemonReady = false;
    proc.kill();
  },

  // Direct local capability RPC into this computer's node daemon (zero Hub round-trip).
  async localCall<T = unknown>(op: string, payload: Record<string, unknown> = {}, timeoutMs = 35_000): Promise<T> {
    await ensureDaemon();
    if (!daemon) throw new Error('本机节点服务未就绪');
    const id = String(++callSeq);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('本机检测超时，请稍后重试'));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      daemon!.postMessage({ type: 'local', id, op, payload });
    });
  },

  status(origin: string): NodeStatus {
    const f = read(origin);
    const suggestedName = `${userInfo().username} 的 ${hostname()}`.trim().slice(0, 60) || '我的电脑';
    if (!f) return { paired: false, suggestedName };
    const s = states.get(origin) ?? refused.get(origin) ?? { state: 'offline' as const };
    return {
      paired: true, suggestedName, nodeId: f.nodeId, name: f.name, userId: f.userId, allowedDirs: f.allowedDirs,
      state: s.state, refusedWhy: s.state === 'refused' ? s.why : undefined, error: 'error' in s ? s.error : undefined,
    };
  },

  // Trade a pairing code (made by this person on that Hub's page) for a token.
  async pair(origin: string, code: string, userId?: string): Promise<NodeStatus> {
    const r = await fetch(`${origin}/api/nodes/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
    });
    const body = await r.json().catch(() => ({})) as { token?: string; node?: { id: string; name: string }; error?: string };
    if (!r.ok || !body.token || !body.node) throw new Error(`连接失败：${body.error ?? r.status}`);
    const old = read(origin);
    const sameUser = !old?.userId || !userId || old.userId === userId;
    stop(origin);
    refused.delete(origin);
    writeJson(file(origin), {
      hub: origin, token: body.token, nodeId: body.node.id, name: body.node.name,
      ...(userId ? { userId } : {}),
      allowedDirs: sameUser ? (old?.allowedDirs ?? []) : [],
      ...(old?.ceiling ? { ceiling: old.ceiling } : {}),
    });
    start(origin);
    changed();
    return nodes.status(origin);
  },

  unpair(origin: string) {
    stop(origin);
    refused.delete(origin);
    rmSync(file(origin), { force: true });
    changed();
  },

  // Only from the system folder picker (the person chose it) or the tray.
  // Refuse authorizing AgentChat's own userData folder (or any parent/child
  // overlapping it) so remote AIs can never tamper with OTA bundles or tokens.
  allow(origin: string, dir: string): boolean {
    const f = read(origin);
    if (!f) return false;
    const abs = resolve(dir);
    if (!(existsSync(abs) && statSync(abs).isDirectory())) return false;
    const norm = (p: string) => {
      let r = resolve(p);
      try { r = realpathSync(r); } catch { /* fall back to resolve */ }
      return process.platform === 'win32' ? r.toLowerCase() : r;
    };
    const cand = norm(abs);
    const userData = norm(paths.data());
    const candPref = cand.endsWith(sep) ? cand : cand + sep;
    const dataPref = userData.endsWith(sep) ? userData : userData + sep;
    if (cand === userData || cand.startsWith(dataPref) || userData.startsWith(candPref)) {
      return false;
    }
    const same = (x: string) => (process.platform === 'win32' ? x.toLowerCase() === abs.toLowerCase() : x === abs);
    if (f.allowedDirs.some(same)) return true;
    f.allowedDirs.push(abs);
    writeJson(file(origin), f);   // the node reads the list again each turn
    changed();
    return true;
  },

  disallow(origin: string, dir: string) {
    const f = read(origin);
    if (!f) return;
    const same = (x: string) => (process.platform === 'win32' ? x.toLowerCase() === dir.toLowerCase() : x === dir);
    f.allowedDirs = f.allowedDirs.filter(x => !same(x));
    writeJson(file(origin), f);
    changed();
  },

  online: (origin: string) => states.get(origin)?.state === 'online',
};
