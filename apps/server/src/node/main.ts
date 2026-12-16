import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { PermissionTier } from '@agentchat/shared';
import { TIER_ORDER } from '../agents/permissions.ts';
import { connectNode } from './connect.ts';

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

function allow(dir: string | undefined, on: boolean) {
  const c = need();
  if (!dir) fail(`用法：npm run node -- ${on ? 'allow' : 'disallow'} <绝对路径>`);
  if (!isAbsolute(dir!)) fail(`不是绝对路径：${dir}`);
  const abs = resolve(dir!);
  if (on && !(existsSync(abs) && statSync(abs).isDirectory())) fail(`目录不存在：${abs}`);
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

const parent = (process as unknown as { parentPort?: { postMessage(m: unknown): void } }).parentPort;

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
else if (!cmd || cmd === 'run') await run();
else fail(`不认识的命令：${cmd}。可用：pair、allow、disallow、ceiling、status、run`);
