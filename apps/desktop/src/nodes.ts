import { utilityProcess, type UtilityProcess } from 'electron';
import { existsSync, rmSync, statSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { readJson, writeJson } from './config.ts';
import { paths } from './paths.ts';
import { resourceEnv } from './server.ts';

// This computer as a node for each Hub it joined: AIs that colleagues see in
// the group run here, on this person's folders. Same code and same node.json
// as `npm run node`, one utility process and one folder per Hub.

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

const refused = new Map<string, NodeState>();   // why a node stopped for good
const running = new Map<string, { proc: UtilityProcess; state: NodeState }>();
let changed: () => void = () => {};
export const onNodesChanged = (fn: () => void) => { changed = fn; };

function start(origin: string) {
  if (running.has(origin) || !read(origin)) return;
  const proc = utilityProcess.fork(paths.nodeScript, ['run'], {
    serviceName: `AgentChat node ${slug(origin)}`,
    stdio: 'pipe',
    env: { ...process.env, ...resourceEnv(), AGENTCHAT_NODE_HOME: home(origin) },
  });
  const entry = { proc, state: { state: 'connecting' } as NodeState };
  running.set(origin, entry);
  proc.stdout?.on('data', (b: Buffer) => process.stdout.write(`[node ${slug(origin)}] ${b}`));
  proc.stderr?.on('data', (b: Buffer) => process.stderr.write(`[node ${slug(origin)}] ${b}`));
  proc.on('message', (m: { type?: string; state?: NodeState }) => {
    if (m?.type === 'node' && m.state) { entry.state = m.state; changed(); }
  });
  proc.on('exit', () => {
    if (running.get(origin) !== entry) return;
    running.delete(origin);
    // Refused for good (removed on the Hub, or another version): stay stopped
    // and say why. Anything else: start again shortly.
    if (entry.state.state !== 'refused') setTimeout(() => start(origin), 5000);
    else refused.set(origin, entry.state);
    changed();
  });
}

function stop(origin: string) {
  const r = running.get(origin);
  running.delete(origin);
  r?.proc.kill();
}

export const nodes = {
  startAll(origins: string[]) { for (const o of origins) start(o); },
  stopAll() { for (const o of [...running.keys()]) stop(o); },

  status(origin: string): NodeStatus {
    const f = read(origin);
    const suggestedName = `${userInfo().username} 的 ${hostname()}`.trim().slice(0, 60) || '我的电脑';
    if (!f) return { paired: false, suggestedName };
    const s = running.get(origin)?.state ?? refused.get(origin) ?? { state: 'offline' as const };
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
  allow(origin: string, dir: string) {
    const f = read(origin);
    if (!f) return;
    const abs = resolve(dir);
    if (!(existsSync(abs) && statSync(abs).isDirectory())) return;
    const same = (x: string) => (process.platform === 'win32' ? x.toLowerCase() === abs.toLowerCase() : x === abs);
    if (f.allowedDirs.some(same)) return;
    f.allowedDirs.push(abs);
    writeJson(file(origin), f);   // the node reads the list again each turn
    changed();
  },

  disallow(origin: string, dir: string) {
    const f = read(origin);
    if (!f) return;
    const same = (x: string) => (process.platform === 'win32' ? x.toLowerCase() === dir.toLowerCase() : x === dir);
    f.allowedDirs = f.allowedDirs.filter(x => !same(x));
    writeJson(file(origin), f);
    changed();
  },

  online: (origin: string) => running.get(origin)?.state.state === 'online',
};
