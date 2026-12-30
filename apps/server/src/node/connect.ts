import { createServer } from 'node:http';
import { createWriteStream, existsSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { FILE_LIMITS, type PermissionTier } from '@agentchat/shared';
import type { AgentAdapter } from '../agents/adapter.ts';
import { AcpAdapter, ACP_AGENTS } from '../agents/acp.ts';
import { ApiAdapter } from '../agents/api.ts';
import { ModelCatalog } from '../agents/catalog.ts';
import { ClaudeCodeAdapter } from '../agents/claude-code.ts';
import { CodexAdapter } from '../agents/codex.ts';
import { GroupToolServer } from '../agents/mcp-http.ts';
import { buildLocalTriage, FileModelPrefs, nodeHomeDir, type ModelPrefsStore } from '../agents/node-config.ts';
import { NodeAgent } from './client.ts';
import { Peer, type Wire } from './peer.ts';
import { attachHeartbeat } from '../ws-heartbeat.ts';

// Run this computer as a node for one Hub: the AI runtimes, a local MCP
// endpoint for ACP agents, and a connection that comes back after drops.
// Used by the `agentchat node` command and by the desktop app.

// Group tools for ACP agents: a small MCP endpoint on this computer only.
export async function localMcp(): Promise<GroupToolServer> {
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

export const nodeAdapters = (dataDir: string, catalog: ModelCatalog): Record<string, AgentAdapter> => ({
  'claude-code': new ClaudeCodeAdapter(),
  codex: new CodexAdapter(),
  acp: new AcpAdapter(ACP_AGENTS),
  api: new ApiAdapter(catalog, join(dataDir, 'api-sessions')),
});

export type NodeState =
  | { state: 'connecting' }
  | { state: 'online'; user: string; name: string; kinds: string[] }
  | { state: 'offline'; error?: string }
  // The Hub will not take this computer again until something changes: re-pair or upgrade.
  | { state: 'refused'; why: 'removed' | 'version'; error: string };

export interface NodeLink {
  hub: string;                 // http(s) origin
  token: string;
  dataDir: string;             // this node's skills, sessions and worktrees
  defsDir?: string;            // defaults to ~/.agentchat
  allowedDirs: () => string[]; // read each turn
  ceiling?: () => PermissionTier; // local permission cap enforced on this computer
  heartbeatMs?: number;
  // Shared per-machine instances when running inside desktop daemon mode.
  catalog?: ModelCatalog;
  prefs?: ModelPrefsStore;
  mcp?: GroupToolServer;
  onState?: (s: NodeState) => void;
}

// Connects and keeps reconnecting until stop() or the Hub refuses it for good.
export async function connectNode(link: NodeLink): Promise<{ stop(): void }> {
  const defsDir = link.defsDir ?? nodeHomeDir();
  const prefs = link.prefs ?? new FileModelPrefs(defsDir);
  const catalog = link.catalog ?? new ModelCatalog({
    detect: true,
    apiConfigFiles: [join(defsDir, 'api-models.json'), join(link.dataDir, 'api-models.json')],
    overrides: () => prefs.getTagOverrides(),
  });
  const adapters = nodeAdapters(link.dataDir, catalog);
  const hubOrigin = link.hub.replace(/\/+$/, '');
  const fetchFile = async (groupId: string, fileId: string, destTmpPath: string): Promise<void> => {
    const url = `${hubOrigin}/api/node/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(fileId)}`;
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      headers: { authorization: `Bearer ${link.token}` },
      signal: AbortSignal.timeout(120_000),
    });
    if (!res.ok || !res.body) throw new Error(`下载群文件失败 (${res.status})`);
    const ws = createWriteStream(destTmpPath);
    let written = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        written += chunk.byteLength;
        if (written > FILE_LIMITS.maxBytes) throw new Error('文件超过体积上限');
        if (!ws.write(chunk)) await new Promise<void>(r => ws.once('drain', r));
      }
      await new Promise<void>((r, rej) => { ws.on('error', rej); ws.on('finish', r); ws.end(); });
    } catch (err) {
      ws.destroy();
      try { if (existsSync(destTmpPath)) unlinkSync(destTmpPath); } catch { /* ignore */ }
      throw err;
    }
  };
  const agent = new NodeAgent({
    adapters, catalog, dataDir: link.dataDir, worktreeRoot: join(link.dataDir, 'wt'),
    defsDir,
    mcp: link.mcp ?? await localMcp(),
    allowedDirs: link.allowedDirs, ceiling: link.ceiling,
    triage: () => buildLocalTriage(catalog, adapters, prefs.getListenModel()),
    fetchFile,
  });
  const report = link.onState ?? (() => {});
  let wait = 1000;
  let stopped = false;
  let ws: WebSocket | null = null;
  let timer: NodeJS.Timeout | null = null;
  const connect = () => {
    if (stopped) return;
    report({ state: 'connecting' });
    const url = link.hub.replace(/^http/, 'ws') + '/api/node/ws';
    const sock = new WebSocket(url, { headers: { authorization: `Bearer ${link.token}` } });
    ws = sock;
    let opened = false;
    let lastError = '';
    sock.on('open', () => {
      opened = true;
      attachHeartbeat(sock, link.heartbeatMs);
      const peer = new Peer(sock as unknown as Wire);
      agent.attach(peer, hostname()).then(h => {
        wait = 1000;
        report({ state: 'online', user: h.user, name: h.name, kinds: agent.kinds() });
      }).catch(e => { lastError = `Hub 拒绝了连接：${(e as Error).message}`; sock.close(); });
    });
    sock.on('close', code => {
      if (ws === sock) ws = null;
      if (stopped) return;
      if (code === 4401) return report({ state: 'refused', why: 'removed', error: 'Hub 不认这台电脑了（在网页里被移除，或 Hub 换了数据库），需要重新连接。' });
      if (code === 4426) return report({ state: 'refused', why: 'version', error: '这台电脑和 Hub 的版本不一样，请升级到同一版本。' });
      report({ state: 'offline', error: code === 4409 ? '同一台电脑在别处又连上了' : lastError || (opened ? '和 Hub 断开了' : undefined) });
      timer = setTimeout(connect, wait);
      wait = Math.min(wait * 2, 30_000);
    });
    sock.on('error', e => { if (!opened) lastError = `连不上 ${link.hub}：${e.message}`; });
  };
  connect();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      agent.dispose();
      ws?.close();
    },
  };
}
