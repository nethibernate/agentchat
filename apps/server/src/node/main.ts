import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import type { PermissionTier } from '@agentchat/shared';
import { ModelCatalog } from '../agents/catalog.ts';
import { createLocalOps } from '../agents/local-ops.ts';
import { FileModelPrefs, nodeHomeDir } from '../agents/node-config.ts';
import { TIER_ORDER } from '../agents/permissions.ts';
import { ThemeLibrary } from '../themes.ts';
import { connectNode, localMcp, nodeAdapters } from './connect.ts';

// agentchat-node: this computer runs its owner's AIs for a Hub.
//
//   npm run node -- pair http://192.168.1.20:8787 7KQ2-M9XD   pair with a code from 「我的电脑」
//   npm run node -- allow D:\game\client                       let AIs use a folder (and what is inside)
//   npm run node -- disallow D:\game\client
//   npm run node -- ceiling default                            set the strictest local permission cap (readonly/default/full)
//   npm run node -- status
//   npm run node                                               connect and keep running
//
// Settings live in ~/.agentchat/node.json (AGENTCHAT_NODE_HOME to put them elsewhere).

interface NodeConfig { hub: string; token: string; nodeId: string; name: string; allowedDirs: string[]; ceiling?: PermissionTier }

const home = resolve(process.env.AGENTCHAT_NODE_HOME ?? join(homedir(), '.agentchat'));
const configFile = join(home, 'node.json');

function load(): NodeConfig | null {
  if (!existsSync(configFile)) return null;
  return JSON.parse(readFileSync(configFile, 'utf8')) as NodeConfig;
}

function save(c: NodeConfig) {
  mkdirSync(dirname(configFile), { recursive: true });
  // The token is a password: only this user may read the file (where the OS honours modes).
  writeFileSync(configFile, JSON.stringify(c, null, 2), { mode: 0o600 });
}

function need(): NodeConfig {
  const c = load();
  if (!c) { console.error(`还没有配对。先在网页「我的电脑」里生成配对码，再运行：npm run node -- pair <Hub 地址> <配对码>`); process.exit(1); }
  return c;
}

const fail = (msg: string): never => { console.error(msg); process.exit(1); };

async function pair(hubArg: string | undefined, code: string | undefined) {
  if (!hubArg || !code) fail('用法：npm run node -- pair <Hub 地址> <配对码>');
  const hub = new URL(hubArg!).origin;
  const r = await fetch(`${hub}/api/nodes/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  }).catch(e => fail(`连不上 ${hub}：${(e as Error).message}`));
  const body = await r.json().catch(() => ({})) as { token?: string; node?: { id: string; name: string }; error?: string };
  if (!r.ok || !body.token || !body.node) fail(`配对失败：${body.error ?? r.status}`);
  const old = load();
  save({ hub, token: body.token!, nodeId: body.node!.id, name: body.node!.name, allowedDirs: old?.allowedDirs ?? [], ...(old?.ceiling ? { ceiling: old.ceiling } : {}) });
  console.log(`已配对为「${body.node!.name}」。${old?.allowedDirs.length ? '' : '接着用 npm run node -- allow <目录> 允许 AI 使用你的代码目录，'}然后运行 npm run node 连上 Hub。`);
}

function overlapsPath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = resolve(p);
    try { r = realpathSync(r); } catch { /* fall back to resolve */ }
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  const x = norm(a);
  const y = norm(b);
  const xp = x.endsWith(sep) ? x : x + sep;
  const yp = y.endsWith(sep) ? y : y + sep;
  return x === y || x.startsWith(yp) || y.startsWith(xp);
}

function allow(dir: string | undefined, on: boolean) {
  const c = need();
  if (!dir) fail(`用法：npm run node -- ${on ? 'allow' : 'disallow'} <绝对路径>`);
  if (!isAbsolute(dir!)) fail(`不是绝对路径：${dir}`);
  const abs = resolve(dir!);
  if (on && !(existsSync(abs) && statSync(abs).isDirectory())) fail(`目录不存在：${abs}`);
  if (on) {
    const guarded = [home, nodeHomeDir(), ...(process.env.AGENTCHAT_USER_DATA ? [resolve(process.env.AGENTCHAT_USER_DATA)] : [])];
    if (guarded.some(g => overlapsPath(abs, g))) {
      fail(`不能放行与 AgentChat 数据目录重叠的路径：${abs}（请选择具体的项目代码目录）`);
    }
  }
  const same = (x: string) => (process.platform === 'win32' ? x.toLowerCase() === abs.toLowerCase() : x === abs);
  c.allowedDirs = on ? [...c.allowedDirs.filter(x => !same(x)), abs] : c.allowedDirs.filter(x => !same(x));
  save(c);
  console.log(on ? `已允许：${abs}` : `已取消：${abs}`);
  console.log(c.allowedDirs.length ? `允许的目录：\n  ${c.allowedDirs.join('\n  ')}` : '现在没有允许任何目录，这台电脑上的 AI 都不能工作。');
}

function setCeiling(raw: string | undefined) {
  const c = need();
  if (!raw || !TIER_ORDER.includes(raw as PermissionTier)) {
    fail(`用法：npm run node -- ceiling <${TIER_ORDER.join('|')}>`);
  }
  c.ceiling = raw as PermissionTier;
  save(c);
  console.log(`已设置本机权限上限为：${c.ceiling}（无论 Hub 下发什么档位，节点都不会超过此上限，且始终禁止访问已放行目录以外的路径）`);
}

function status() {
  const c = need();
  console.log(`Hub：${c.hub}\n名字：${c.name}\n本机权限上限：${c.ceiling ?? 'full（默认）'}\n允许的目录：${c.allowedDirs.length ? `\n  ${c.allowedDirs.join('\n  ')}` : '（没有）'}`);
}

type ParentPort = {
  postMessage(m: unknown): void;
  on(event: 'message', cb: (e: { data: unknown }) => void): void;
};
const parent = (process as unknown as { parentPort?: ParentPort }).parentPort;

function loadAt(file: string): NodeConfig | null {
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')) as NodeConfig; } catch { return null; }
}

// Electron desktop daemon mode: ONE shared ModelCatalog, ONE local preferences
// store (~/.agentchat), direct local tool/model/subagent IPC (zero Hub round-trip),
// and multiplexed WebSocket node links to 0..N remote Hubs.
async function runDaemon() {
  const defsDir = nodeHomeDir();
  const prefs = new FileModelPrefs(defsDir);
  const catalog = new ModelCatalog({
    detect: true,
    apiConfigFiles: [join(defsDir, 'api-models.json')],
    overrides: () => prefs.getTagOverrides(),
  });
  catalog.onChange(() => parent?.postMessage({ type: 'local.modelsChanged' }));
  const mcp = await localMcp();
  const links = new Map<string, { homeDir: string; stop(): void }>();
  const hubSeq = new Map<string, number>();
  const sharedAdapters = nodeAdapters(defsDir, catalog);
  const localOps = createLocalOps({
    catalog,
    adapters: sharedAdapters,
    prefs,
    dataDir: defsDir,
    themes: new ThemeLibrary(undefined, join(defsDir, 'themes')),
    // Scope project `.claude/agents` scans strictly to the calling Hub's allowedDirs
    // so one Hub can never see another Hub's project folders.
    extraClaudeDirs: origin => {
      if (!origin) return [];
      const link = links.get(origin);
      return link ? (loadAt(join(link.homeDir, 'node.json'))?.allowedDirs ?? []) : [];
    },
  });

  const stopHub = (origin: string) => {
    hubSeq.set(origin, (hubSeq.get(origin) ?? 0) + 1);
    links.get(origin)?.stop();
    links.delete(origin);
  };

  const startHub = async (origin: string, homeDir: string) => {
    const seq = (hubSeq.get(origin) ?? 0) + 1;
    hubSeq.set(origin, seq);
    links.get(origin)?.stop();
    links.delete(origin);
    const cfgFile = join(homeDir, 'node.json');
    const first = loadAt(cfgFile);
    if (!first) return;
    const handle = await connectNode({
      hub: first.hub,
      token: first.token,
      dataDir: homeDir,
      defsDir,
      catalog,
      prefs,
      mcp,
      allowedDirs: () => loadAt(cfgFile)?.allowedDirs ?? [],
      ceiling: () => loadAt(cfgFile)?.ceiling ?? 'full',
      onState: s => {
        if (hubSeq.get(origin) !== seq) return;
        parent?.postMessage({ type: 'node', origin, state: s });
        if (s.state === 'refused') {
          links.get(origin)?.stop();
          links.delete(origin);
        }
      },
    });
    if (hubSeq.get(origin) !== seq) {
      handle.stop();
      return;
    }
    links.set(origin, { homeDir, stop: handle.stop });
  };

  parent?.on('message', async ({ data }) => {
    const m = data as { type?: string; id?: string; origin?: string; homeDir?: string; op?: string; payload?: Record<string, unknown> } | null;
    if (!m || typeof m !== 'object') return;
    if (m.type === 'hub.start' && m.origin && m.homeDir) {
      await startHub(m.origin, m.homeDir).catch(err => {
        parent.postMessage({ type: 'node', origin: m.origin, state: { state: 'offline', error: String((err as Error).message) } });
      });
    } else if (m.type === 'hub.stop' && m.origin) {
      stopHub(m.origin);
    } else if (m.type === 'local' && m.id && m.op) {
      try {
        const result = await localOps.dispatch(m.op, m.payload ?? {});
        parent.postMessage({ type: 'local.res', id: m.id, ok: true, result });
      } catch (e) {
        parent.postMessage({ type: 'local.res', id: m.id, ok: false, error: String((e as Error)?.message ?? e) });
      }
    }
  });
  parent?.postMessage({ type: 'daemon.ready' });
  // Keep alive while Electron owns this utilityProcess.
  setInterval(() => {}, 60_000);
}

async function run() {
  const first = need();
  if (!first.allowedDirs.length) console.warn('提示：还没有允许任何目录。用 npm run node -- allow <目录> 添加。');
  await connectNode({
    hub: first.hub, token: first.token, dataDir: home,
    // Read each time: allow / disallow / ceiling take effect without a restart.
    allowedDirs: () => load()?.allowedDirs ?? [],
    ceiling: () => load()?.ceiling ?? 'full',
    onState: s => {
      // Inside the desktop app's utility process: the tray and the page show it.
      parent?.postMessage({ type: 'node', state: s });
      if (s.state === 'online') console.log(`已连上 ${first.hub}，这台电脑是 ${s.user} 的「${s.name}」。可运行：${s.kinds.join('、')}`);
      else if (s.state === 'offline' && s.error) console.log(`${s.error}，稍后重连…`);
      else if (s.state === 'refused') fail(s.why === 'removed' ? 'Hub 不认这台电脑了（在网页里被移除，或 Hub 换了数据库）。请重新配对。' : s.error);
    },
  });
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'pair') await pair(args[0], args[1]);
else if (cmd === 'allow') allow(args[0], true);
else if (cmd === 'disallow') allow(args[0], false);
else if (cmd === 'ceiling') setCeiling(args[0]);
else if (cmd === 'status') status();
else if (cmd === 'daemon') await runDaemon();
else if (!cmd || cmd === 'run') await run();
else fail(`不认识的命令：${cmd}。可用：pair、allow、disallow、ceiling、status、run、daemon`);
