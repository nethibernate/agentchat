import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import WebSocket from 'ws';
import type { AgentAdapter } from '../agents/adapter.ts';
import { AcpAdapter, ACP_AGENTS } from '../agents/acp.ts';
import { ClaudeCodeAdapter } from '../agents/claude-code.ts';
import { CodexAdapter } from '../agents/codex.ts';
import { GroupToolServer } from '../agents/mcp-http.ts';
import { NodeAgent } from './client.ts';
import { Peer, type Wire } from './peer.ts';

// agentchat-node: this computer runs its owner's AIs for a Hub.
//
//   npm run node -- pair http://192.168.1.20:8787 7KQ2-M9XD   pair with a code from 「我的电脑」
//   npm run node -- allow D:\game\client                       let AIs use a folder (and what is inside)
//   npm run node -- disallow D:\game\client
//   npm run node -- status
//   npm run node                                               connect and keep running
//
// Settings live in ~/.agentchat/node.json (AGENTCHAT_NODE_HOME to put them elsewhere).

interface NodeConfig { hub: string; token: string; nodeId: string; name: string; allowedDirs: string[] }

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
  save({ hub, token: body.token!, nodeId: body.node!.id, name: body.node!.name, allowedDirs: old?.allowedDirs ?? [] });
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

function status() {
  const c = need();
  console.log(`Hub：${c.hub}\n名字：${c.name}\n允许的目录：${c.allowedDirs.length ? `\n  ${c.allowedDirs.join('\n  ')}` : '（没有）'}`);
}

// Group tools for ACP agents: a small MCP endpoint on this computer only.
async function localMcp(): Promise<GroupToolServer> {
  const mcp = new GroupToolServer();
  const server = createServer((req, res) => {
    const m = /^\/mcp\/([\w-]+)$/.exec(req.url ?? '');
    if (!m) return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      let body: unknown;
      try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined; } catch { return void res.writeHead(400).end(); }
      mcp.handle(m[1]!, req, res, body).catch(() => { if (!res.headersSent) res.writeHead(500).end(); });
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  if (addr && typeof addr === 'object') mcp.setBaseUrl(`http://127.0.0.1:${addr.port}`);
  server.unref();
  return mcp;
}

async function run() {
  const first = need();
  if (!first.allowedDirs.length) console.warn('提示：还没有允许任何目录。用 npm run node -- allow <目录> 添加。');
  const adapters: Record<string, AgentAdapter> = {
    'claude-code': new ClaudeCodeAdapter(), codex: new CodexAdapter(), acp: new AcpAdapter(ACP_AGENTS),
  };
  const agent = new NodeAgent({
    adapters, dataDir: home, worktreeRoot: join(home, 'wt'), mcp: await localMcp(),
    // Read each time: allow / disallow take effect without a restart.
    allowedDirs: () => load()?.allowedDirs ?? [],
  });
  let wait = 1000;
  const connect = () => {
    const c = need();
    const url = c.hub.replace(/^http/, 'ws') + '/api/node/ws';
    const ws = new WebSocket(url, { headers: { authorization: `Bearer ${c.token}` } });
    let opened = false;
    ws.on('open', () => {
      opened = true;
      const peer = new Peer(ws as unknown as Wire);
      agent.attach(peer, hostname()).then(h => {
        wait = 1000;
        console.log(`已连上 ${c.hub}，这台电脑是 ${h.user} 的「${h.name}」。可运行：${agent.kinds().join('、')}`);
      }).catch(e => { console.error(`Hub 拒绝了连接：${(e as Error).message}`); ws.close(); });
    });
    ws.on('close', code => {
      if (code === 4401) fail('Hub 不认这台电脑了（在网页里被移除，或 Hub 换了数据库）。请重新配对。');
      if (code === 4426) fail('节点和 Hub 的版本不一样，请升级到同一版本。');
      if (code === 4409) console.log('同一台电脑在别处又连上了，这个连接让位。');
      if (opened) console.log('和 Hub 断开了，稍后重连…');
      setTimeout(connect, wait);
      wait = Math.min(wait * 2, 30_000);
    });
    ws.on('error', e => { if (!opened) console.error(`连不上 ${c.hub}：${e.message}`); });
  };
  connect();
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'pair') await pair(args[0], args[1]);
else if (cmd === 'allow') allow(args[0], true);
else if (cmd === 'disallow') allow(args[0], false);
else if (cmd === 'status') status();
else if (!cmd || cmd === 'run') await run();
else fail(`不认识的命令：${cmd}。可用：pair、allow、disallow、status、run`);
