import { randomBytes, randomInt } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Catalog, User, UserInfo } from '@agentchat/shared';
import type { Throttle } from '../throttle.ts';
import type { Hub } from '../hub.ts';
import { HttpError, type Store } from '../store.ts';
import { NODE_PROTOCOL, Peer, type Wire } from './peer.ts';
import type { NodeRegistry } from './remote-host.ts';
import { attachHeartbeat } from '../ws-heartbeat.ts';

// "My computers": pair a computer with a one-time code, list and remove
// them, and the socket a paired computer keeps open to the Hub.

// Codes people type: no 0/O/1/I. Eight characters, shown as XXXX-XXXX.
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('');
export const normalizeCode = (c: string) => c.toUpperCase().replace(/[^A-Z0-9]/g, '');

export function registerNodeRoutes(app: FastifyInstance, ctx: {
  store: Store; nodes: NodeRegistry; hub: Hub; requireUser: (req: FastifyRequest) => User;
  userOf: (id: string) => UserInfo | undefined; throttle: Throttle; heartbeatMs?: number;
}) {
  const { store, nodes, hub, requireUser, userOf, throttle, heartbeatMs } = ctx;

  app.get('/api/nodes', async req => ({ nodes: store.listNodes(requireUser(req).id) }));

  // What one of my computers can run. Returns Hub's live pushed cache right away
  // when available (avoiding an 8s wait on every `nodes.changed` refresh), and
  // queries the node directly when empty or `?refresh=1`.
  app.get('/api/nodes/:id/models', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ refresh: z.string().optional() }).parse(req.query);
    const refresh = q.refresh === '1' || q.refresh === 'true';
    store.getNode(user.id, id);
    if (!refresh) {
      const cached = nodes.models(id);
      if (cached && (cached.checkedAt || cached.runtimes.some(r => r.available))) return cached;
    }
    const cat = await modelsOnNode(nodes, store, user.id, id, refresh);
    nodes.setModels(id, cat);
    return nodes.models(id) ?? cat;
  });

  // A code for one computer, valid 10 minutes, shown once.
  app.post('/api/nodes/pairing', async req => {
    const user = requireUser(req);
    const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body);
    const code = newCode();
    const expiresAt = store.createPairing(user.id, name, code);
    return { code: `${code.slice(0, 4)}-${code.slice(4)}`, expiresAt };
  });

  app.patch('/api/nodes/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const body = z.object({
      name: z.string().trim().min(1).max(60).optional(),
      ceiling: z.enum(['readonly', 'default', 'full', 'bypass']).optional(),
      shareDiff: z.boolean().optional(),
      groupBudgetUsd: z.number().min(0).max(10_000).optional(),
    }).refine(b => Object.values(b).some(v => v !== undefined), '至少修改一项').parse(req.body);
    const node = store.updateNode(user.id, id, body);
    if (body.name !== undefined) {
      const conn = nodes.get(id);
      if (conn) conn.name = node.name;
      for (const gid of store.groupsOfNode(id)) hub.groupChanged(gid, []);
    }
    hub.send(user.id, { type: 'nodes.changed' });
    return { node };
  });

  app.delete('/api/nodes/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.deleteNode(user.id, id);
    nodes.drop(id);
    for (const gid of store.groupsOfNode(id)) hub.groupChanged(gid, []);
    hub.send(user.id, { type: 'nodes.changed' });
    return { ok: true };
  });

  // The node trades the code for its token. No login: the code is the proof.
  app.post('/api/nodes/claim', async req => {
    const { code } = z.object({ code: z.string().max(40) }).parse(req.body);
    const key = `pair:${req.ip}`;
    const wait = throttle.blockedFor(key);
    if (wait > 0) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(wait / 60000)} 分钟后再试`);
    const token = randomBytes(32).toString('base64url');
    let node;
    try { node = store.claimPairing(normalizeCode(code), token); } catch (e) { throttle.fail(key); throw e; }
    throttle.clear(key);
    hub.send(node.userId, { type: 'nodes.changed' });
    return { token, node: { id: node.id, name: node.name } };
  });

  // A paired computer's connection. The token comes in a header, never in the URL.
  app.get('/api/node/ws', { websocket: true }, (socket, req) => {
    const auth = String(req.headers.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    const node = token ? store.nodeForToken(token) : null;
    if (!node) return socket.close(4401, 'unauthorized');
    if (userOf(node.userId)?.disabled) return socket.close(4403, 'user disabled');
    attachHeartbeat(socket, heartbeatMs);
    const peer = new Peer(socket as unknown as Wire);
    // The node says hello first; until then it gets nothing else.
    let ready = false;
    const timer = setTimeout(() => { if (!ready) peer.close(4408, 'no hello'); }, 10_000);
    timer.unref?.();
    peer.onClose(() => clearTimeout(timer));
    peer.handle('hello', (p: { protocol?: unknown; kinds?: unknown; compactKinds?: unknown }) => {
      if (ready) throw new Error('已经连上了');
      if (p.protocol !== NODE_PROTOCOL) {
        setTimeout(() => peer.close(4426, 'protocol'), 50);
        throw new Error(`版本不匹配：这个 Hub 用协议 ${NODE_PROTOCOL}，你的节点用 ${String(p.protocol)}。请把两边升级到同一版本`);
      }
      ready = true;
      clearTimeout(timer);
      const kinds = Array.isArray(p.kinds) ? p.kinds.filter((k): k is string => typeof k === 'string').slice(0, 20) : [];
      const compactKinds = Array.isArray(p.compactKinds)
        ? p.compactKinds.filter((k): k is string => typeof k === 'string').slice(0, 20)
        : undefined;
      nodes.add({ nodeId: node.id, userId: node.userId, name: node.name, kinds, ...(compactKinds ? { compactKinds } : {}), peer });
      return { nodeId: node.id, name: node.name, user: userOf(node.userId)?.name ?? '' };
    });
  });
}

// The models one of this person's computers can run. Asked of the computer
// itself each time (like its folders); the Hub keeps no copy.
export async function modelsOnNode(nodes: NodeRegistry, store: Store, userId: string, nodeId: string, refresh = false): Promise<Catalog> {
  const node = store.getNode(userId, nodeId);
  const c = nodes.get(nodeId);
  if (!c) throw new HttpError(409, `「${node.name}」现在不在线。在那台电脑上启动 AgentChat 后再试`);
  try {
    return await new Promise<Catalog>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('20 秒内没有回答')), 20_000);
      c.peer.request<Catalog>('models.list', refresh ? { refresh: true } : {}).then(
        v => { clearTimeout(t); resolve(v); },
        e => { clearTimeout(t); reject(e); },
      );
    });
  } catch (e) {
    throw new HttpError(400, `${node.name} 没有回答模型列表：${(e as Error).message}`);
  }
}

// My AI on one of my computers: its folders are checked there.
export async function checkDirsOnNode(nodes: NodeRegistry, store: Store, userId: string, nodeId: string, paths: string[]) {
  const node = store.getNode(userId, nodeId);
  const c = nodes.get(nodeId);
  if (!c) throw new HttpError(409, `「${node.name}」现在不在线。启动那台电脑上的节点后再保存`);
  try {
    return await c.peer.request<{ path: string; isGitRepo: boolean }[]>('dirs.check', { paths });
  } catch (e) {
    throw new HttpError(400, String((e as Error).message));
  }
}
