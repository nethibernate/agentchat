import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { COLLAB_PHASES, DOC_LIMITS, isReservedName, NAME_RULE, type AgentModel, type MemberDirPlan, type Message, type MyAgentDir, type User } from '@agentchat/shared';
import { safeBranch, samePath } from './git/worktree.ts';
import { openDb } from './db.ts';
import { Auth } from './auth.ts';
import { checkDir, HttpError, Store } from './store.ts';
import { Hub } from './hub.ts';
import type { AgentAdapter } from './agents/adapter.ts';
import { ClaudeCodeAdapter } from './agents/claude-code.ts';
import { AgentRunner } from './agents/runner.ts';
import { ModelCatalog, runtimeKind } from './agents/catalog.ts';
import { checkLocalEnv } from './agents/env-check.ts';
import { CodexAdapter } from './agents/codex.ts';
import { AcpAdapter, ACP_AGENTS } from './agents/acp.ts';
import { ApiAdapter } from './agents/api.ts';
import { GroupToolServer } from './agents/mcp-http.ts';
import { LanShare } from './share.ts';
import { Throttle } from './throttle.ts';
import { catalogLookup, composeDef, DefinitionLibrary, ID_RULE, type LibraryOpts, type ModelLookup } from './agents/library.ts';
import { pickAutoTriageModel, type TagOverrides } from './agents/model-meta.ts';
import { adapterTriage, apiTriage, claudeTriage, type Triage } from './agents/triage.ts';
import { registerAuthRoutes } from './auth-routes.ts';
import { registerDefRoutes } from './defs-routes.ts';
import { registerDocRoutes } from './doc-routes.ts';
import { registerThemeRoutes } from './theme-routes.ts';
import { ThemeLibrary } from './themes.ts';
import { LocalHost } from './agents/local-host.ts';
import { REQUIREMENT_DOC, starterDocs } from './agents/starter-docs.ts';
import { NodeRegistry, RemoteHost, RoutingHost } from './node/remote-host.ts';
import { checkDirsOnNode, registerNodeRoutes } from './node/routes.ts';
import { attachHeartbeat } from './ws-heartbeat.ts';

const COOKIE = 'ac_session';

const name = z.string().trim().regex(NAME_RULE, '名称 1–32 个字符，不能包含空格或 @').refine(n => !isReservedName(n), '「all」和「所有人」用于 @所有人，不能作为名字');
const groupName = z.string().trim().min(1).max(60);
const tier = z.enum(['readonly', 'default', 'full', 'bypass']);
const dirMode = z.enum(['direct', 'worktree', 'branch']);
const dirAccess = z.enum(['write', 'read']);
// Folders inside a repository, for git sparse-checkout: relative, '/'-separated,
// no '..', no glob characters. "Assets\\Scripts/" is kept as "Assets/Scripts".
const sparsePaths = z.array(z.string().trim().transform(s => s.replace(/\\/g, '/').replace(/^\.\/|\/+$/g, '')).pipe(
  z.string().min(1, '目录不能为空').max(300)
    .refine(s => !/^\/|^[A-Za-z]:/.test(s), '只检出的目录要写成仓库里的相对路径，例如 Assets/Scripts')
    .refine(s => !s.split('/').some(p => p === '..' || p === '.' || p === '' || p === '.git'), '目录里不能有 .. 或 .git')
    .refine(s => !/[*?[\]!#\n\r]/.test(s), '目录名里不能有 * ? [ ] ! #'),
)).max(50).transform(a => [...new Set(a)]);
const dirInputItem = z.union([
  z.string().trim().min(1).max(4096),
  z.object({
    path: z.string().trim().min(1).max(4096),
    mode: dirMode.optional(),
    access: dirAccess.optional(),
    base: z.string().trim().max(200).optional(),
    branch: z.string().trim().max(200).optional(),
    sparse: sparsePaths.optional(),
  }),
]);

export interface AppOptions {
  dbFile: string;
  webDist?: string;    // serve the built web client from here when present
  dataDir?: string;    // app data (definitions, skills, API sessions); defaults to the db file's folder
  worktreeRoot?: string; // AI members' git worktrees; default ~/.agentchat/wt (outside any project)
  secureCookie?: boolean;
  adapters?: Record<string, AgentAdapter>; // tests pass fakes here
  detectRuntimes?: boolean;  // probe installed CLIs for models (off in tests)
  extraModels?: AgentModel[]; // tests add models for other runtimes
  envHost?: string;           // HOST the server was started with (0.0.0.0 = always shared)
  lanAddresses?: () => import('./share.ts').LanAddress[]; // tests: where LAN sharing listens
  globalDefsDir?: string;     // global AI member definitions; default ~/.agentchat (tests use a temp dir)
  themesDir?: string;         // installed themes; default ~/.agentchat/themes (tests use a temp dir)
  triage?: Triage | null;     // tests: decides about listening in (null = the owner decides itself)
  heartbeatMs?: number;       // WebSocket ping/pong interval (default 30s; tests may lower it)
}

export async function buildApp(opts: AppOptions) {
  const db = openDb(opts.dbFile);
  const auth = new Auth(db);
  const store = new Store(db);
  store.recoverAfterRestart();
  const hub = new Hub(db, store);
  const dataDir = opts.dataDir ?? (opts.dbFile === ':memory:' ? tmpdir() : dirname(resolve(opts.dbFile)));
  // Your edits to model tags, kept as one JSON setting.
  const tagOverrides = (): TagOverrides => {
    try { return JSON.parse(auth.getSetting('model_tags') ?? '{}') as TagOverrides; } catch { return {}; }
  };
  const catalog = new ModelCatalog({
    detect: opts.detectRuntimes ?? !opts.adapters, apiConfigFile: join(dataDir, 'api-models.json'), extra: opts.extraModels,
    overrides: tagOverrides,
  });
  const mcp = new GroupToolServer();
  const adapters = opts.adapters ?? {
    'claude-code': new ClaudeCodeAdapter(),
    codex: new CodexAdapter(),
    acp: new AcpAdapter(ACP_AGENTS),
    api: new ApiAdapter(catalog, join(dataDir, 'api-sessions')),
  };
  const library = new DefinitionLibrary(dataDir, opts.globalDefsDir);
  const themes = new ThemeLibrary(undefined, opts.themesDir);
  const models: ModelLookup = {
    get: id => catalog.get(id),
    all: () => catalog.snapshot().models,
    available: m => catalog.snapshot().runtimes.find(r => r.runtime === m.runtime)?.available ?? true,
  };
  // Listening triage: any available model across every runtime (Claude Code,
  // Codex, Kiro, Antigravity, API). listen_model: '' = auto, 'none' = owner decides itself.
  const triageModels = () => catalog.snapshot().models.filter(m => !!adapters[runtimeKind(m.runtime)] && models.available(m));
  const listenModel = (): AgentModel | null => {
    const value = auth.getSetting('listen_model') ?? '';
    if (value === 'none') return null;
    const options = triageModels();
    return options.find(m => m.id === value) ?? pickAutoTriageModel(options);
  };
  const listenModelState = () => ({
    value: auth.getSetting('listen_model') ?? '',
    effective: listenModel()?.id ?? null,
    options: triageModels().map(m => ({ id: m.id, client: m.client, tags: m.tags })),
  });
  const triage = (): Triage | null => {
    // Tests with fake runtimes never reach a real model.
    if (opts.triage !== undefined || opts.adapters) return opts.triage ?? null;
    const m = listenModel();
    if (!m) return null;
    const kind = runtimeKind(m.runtime);
    if (kind === 'claude-code') return claudeTriage(m);
    if (kind === 'api') {
      const cfg = catalog.apiConfig(m.runtime);
      return cfg ? apiTriage(cfg, m) : null;
    }
    const adapter = adapters[kind];
    return adapter ? adapterTriage(adapter, m) : null;
  };
  const protectedPaths = [
    ...(opts.dbFile === ':memory:' ? [] : ['', '-wal', '-shm', '-journal'].map(s => resolve(opts.dbFile) + s)),
    join(dataDir, 'api-sessions'),
  ];
  // AIs run on this computer, or on their owner's (a paired node).
  const nodes = new NodeRegistry(store);
  const localHost = new LocalHost(store, adapters, dataDir, {
    mcp, worktreeRoot: opts.worktreeRoot ?? join(homedir(), '.agentchat', 'wt'), protectedPaths,
  });
  const runner = new AgentRunner(store, hub, adapters, dataDir, {
    mcp, defs: { library, models }, triage, host: new RoutingHost(store, localHost, new RemoteHost(store, nodes)),
    nodeModels: id => nodes.models(id),
    ensureNodeModels: id => nodes.ensureModels(id),
    nodeDefs: id => nodes.defs(id),
    refreshNodeDefs: id => nodes.refreshDefs(id),
  });
  // A computer came online or went offline: groups with its AIs show it.
  nodes.onChange = nodeId => {
    for (const gid of store.groupsOfNode(nodeId)) hub.groupChanged(gid, []);
    const n = store.nodeById(nodeId);
    if (n) hub.send(n.userId, { type: 'nodes.changed' });
  };
  const app = Fastify({ logger: false });
  const share = new LanShare(app, {
    envHost: opts.envHost, webBuilt: !!opts.webDist && existsSync(opts.webDist), addresses: opts.lanAddresses,
    load: () => auth.getSetting('lan_share') === 'on', save: on => auth.setSetting('lan_share', on ? 'on' : 'off'),
  });
  app.addHook('onClose', async () => { runner.close(); await share.disable(false); });
  // The MCP endpoint's address is known once the server listens; LAN sharing
  // comes back on if it was on before a restart.
  app.server.on('listening', () => {
    const addr = app.server.address();
    if (addr && typeof addr === 'object') mcp.setBaseUrl(`http://127.0.0.1:${addr.port}`);
    share.restore().catch(err => console.error('LAN sharing:', err));
  });

  // Write requests must come from AgentChat's own pages. With SameSite=Lax a
  // page on another port of the same host still counts as same-site and would
  // get the cookie; the Origin header tells them apart.
  app.addHook('onRequest', async (req, reply) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || !req.url.startsWith('/api/')) return;
    const origin = req.headers.origin;
    if (origin === undefined) return;
    let host = '';
    try { host = new URL(origin).host; } catch { /* "null" or garbage */ }
    if (host !== req.headers.host) return reply.code(403).send({ error: '拒绝了来自其他网页的请求' });
  });

  // Guessing passwords or links: 10 failures per 10 minutes per address
  // (and per account name, for attempts from other computers).
  const throttle = new Throttle();
  const local = (ip: string) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
  const checkThrottle = (keys: string[]) => {
    const wait = Math.max(...keys.map(k => throttle.blockedFor(k)));
    if (wait > 0) throw new HttpError(429, `尝试次数太多，请 ${Math.ceil(wait / 60000)} 分钟后再试`);
  };

  await app.register(cookie);
  await app.register(websocket);
  // The page loads scripts, styles and fonts only from this server, so a theme's
  // CSS cannot pull anything in from elsewhere even if the check missed it.
  // Images stay open: AI replies may show pictures from the web.
  app.addHook('onSend', async (req, reply, payload) => {
    const type = String(reply.getHeader('content-type') ?? '');
    if (type.startsWith('text/html')) {
      const host = req.headers.host ?? '';
      reply.header('content-security-policy', [
        "default-src 'self'", "script-src 'self'", "style-src 'self'", "font-src 'self' data:",
        "img-src * data: blob:", `connect-src 'self' ws://${host} wss://${host}`, "object-src 'none'", "base-uri 'none'", "form-action 'self'",
      ].join('; '));
    }
    return payload;
  });
  if (opts.webDist && existsSync(opts.webDist)) {
    await app.register(fastifyStatic, { root: opts.webDist });
    app.setNotFoundHandler((req, reply) =>
      req.url.startsWith('/api') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'));
  }

  app.setErrorHandler((err: Error, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: err.message });
    if (err instanceof ZodError) return reply.code(400).send({ error: err.issues.map(i => i.message).join('；') });
    if (/UNIQUE constraint failed/.test(String(err.message))) return reply.code(409).send({ error: '名称已被占用' });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: err.message });
    console.error(err);
    return reply.code(500).send({ error: '服务器内部错误' });
  });

  const setSession = (reply: FastifyReply, user: User) =>
    reply.setCookie(COOKIE, auth.createSession(user.id), {
      path: '/', httpOnly: true, sameSite: 'lax', secure: !!opts.secureCookie, maxAge: 30 * 24 * 3600,
    });

  const requireUser = (req: FastifyRequest): User => {
    const user = auth.userForToken(req.cookies[COOKIE]);
    if (!user) throw new HttpError(401, '请先登录');
    return user;
  };
  const requireOwner = (req: FastifyRequest): User => {
    const user = requireUser(req);
    if (user.role !== 'owner') throw new HttpError(403, '只有创建者可以执行此操作');
    return user;
  };
  const requireMember = (groupId: string, user: User) => {
    store.getGroup(groupId, user.id); // 404 if missing
    const m = store.memberForUser(groupId, user.id);
    if (!m) throw new HttpError(403, '你不在这个群聊里');
    return m;
  };
  const isGroupAdmin = (groupId: string, user: User) =>
    user.role === 'owner' || store.groupCreatedBy(groupId) === user.id;
  const requireGroupAdmin = (groupId: string, user: User) => {
    const m = requireMember(groupId, user);
    if (!isGroupAdmin(groupId, user)) throw new HttpError(403, '只有群创建者或管理员可以执行此操作');
    return m;
  };
  const visibleFolders = (user: User) => {
    const all = store.listFolders();
    if (user.role === 'owner') return all;
    const ids = new Set(store.listGroups(user.id).map(g => g.folderId).filter((id): id is string => !!id));
    return all.filter(f => ids.has(f.id));
  };
  // Local (non-remote-node) directories currently bound to any AI in a group.
  const groupProjectDirs = (groupId: string): string[] => {
    const out: string[] = [];
    for (const m of store.members(groupId)) {
      if (m.kind !== 'agent' || store.nodeOfMember(m.id)) continue;
      for (const d of store.memberDirs(m.id)) {
        if (!out.some(x => samePath(x, d.path))) out.push(d.path);
      }
    }
    return out;
  };
  // Validate and normalize a list of directories for an AI member (local or remote node).
  const resolveMemberDirs = async (
    user: User, nodeId: string | null, rawDirs: z.infer<typeof dirInputItem>[], fallbackBranch: string,
  ): Promise<MemberDirPlan[]> => {
    // Always verify node ownership even when rawDirs is empty so a user cannot attach another user's node.
    if (nodeId) store.getNode(user.id, nodeId);
    if (!rawDirs.length) return [];
    if (!nodeId && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以给本机 AI 绑定服务器目录；请使用你的电脑节点或「我的 AI」');
    }
    const want = rawDirs.map(d => (typeof d === 'string' ? { path: d } : d));
    const checked = nodeId
      ? await checkDirsOnNode(nodes, store, user.id, nodeId, want.map(d => d.path))
      : want.map(d => checkDir(d.path));
    const seen = new Set<string>();
    return checked.map((c, i) => {
      const k = /^[a-zA-Z]:/.test(c.path) || (!nodeId && process.platform === 'win32') ? c.path.toLowerCase() : c.path;
      if (seen.has(k)) throw new HttpError(400, `目录重复：${c.path}`);
      seen.add(k);
      const w = want[i]!;
      const access = w.access ?? 'write';
      const mode = access === 'read' || !c.isGitRepo ? 'direct' : (w.mode ?? 'direct');
      if (w.sparse?.length && !c.isGitRepo) throw new HttpError(400, `${c.path} 不是 git 仓库，不能只检出部分目录`);
      if (mode === 'branch') {
        const branch = w.branch?.trim() || fallbackBranch;
        if (!safeBranch(branch)) throw new HttpError(400, `分支名不对：${branch}`);
        return { path: c.path, isGitRepo: c.isGitRepo, mode, access, base: w.base ?? '', branch, sparse: w.sparse ?? [] };
      }
      return { path: c.path, isGitRepo: c.isGitRepo, mode, access, base: '', branch: '', sparse: [] };
    });
  };

  // Per-process server identity so desktop clients can recognize this local
  // server even when reached through aliases (localhost, [::1], LAN IP).
  const serverId = randomUUID();

  // ---- auth, invites, users, LAN share ----
  registerAuthRoutes(app, { auth, hub, share, throttle, cookieName: COOKIE, serverId, localIp: local, checkThrottle, setSession, requireUser, requireOwner });

  // ---- AI member definitions ----
  registerDefRoutes(app, { store, library, models, nodes, requireUser });

  // ---- themes ----
  registerThemeRoutes(app, { auth, themes, requireUser, requireOwner });

  // ---- group folders (pure sidebar organization, no directories) ----
  app.get('/api/folders', async req => ({ folders: visibleFolders(requireUser(req)) }));

  app.post('/api/folders', async req => {
    const user = requireOwner(req);
    const { name: folderName } = z.object({ name: groupName }).parse(req.body);
    const folder = store.createFolder(folderName);
    hub.send(user.id, { type: 'folder.upserted', folder });
    return { folder };
  });

  app.patch('/api/folders/:id', async req => {
    requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const patch = z.object({ name: groupName.optional(), sortOrder: z.number().int().min(0).max(10_000).optional() }).parse(req.body);
    const folder = store.updateFolder(id, patch);
    for (const u of auth.listUsers()) {
      if (visibleFolders(u).some(f => f.id === id)) hub.send(u.id, { type: 'folder.upserted', folder });
    }
    return { folder };
  });

  app.delete('/api/folders/:id', async req => {
    requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const affected = store.allGroupIds().filter(gid => store.getGroup(gid, '').folderId === id);
    const viewers = auth.listUsers().filter(u => visibleFolders(u).some(f => f.id === id));
    store.deleteFolder(id);
    for (const u of viewers) hub.send(u.id, { type: 'folder.deleted', folderId: id });
    for (const gid of affected) hub.groupChanged(gid, []);
    return { ok: true };
  });

  app.get('/api/recent-dirs', async req => {
    const user = requireUser(req);
    return { dirs: store.listRecentDirs(user.id) };
  });

  // ---- my AI: a person's reusable AI presets ----
  app.get('/api/my-agents', async req => {
    const user = requireUser(req);
    return {
      agents: store.listMyAgents(user.id).map(a => ({ ...a, instances: store.instancesOf(a.id) })),
    };
  });

  const myAgentBody = z.object({
    name,
    defId: z.string().regex(ID_RULE, '定义 id 只能用字母、数字、中文、- _ .'),
    // Zero or more folders, each with optional default write mode, access, and sparse paths.
    dirs: z.array(z.union([
      z.string().trim().min(1).max(4096),
      z.object({
        path: z.string().trim().min(1).max(4096),
        mode: dirMode.optional(),
        access: dirAccess.optional(),
        sparse: sparsePaths.optional(),
      }),
    ])).max(20).default([]),
    ceiling: tier.default('default'),
    shareDiff: z.boolean().default(false),
    groupBudgetUsd: z.number().min(0).max(10_000).default(5),   // 0 = only the group budget limits it
    avatar: z.string().max(40).optional(),
    nodeId: z.string().nullable().default(null),   // runs on one of my computers; null = on the Hub's
  });
  // Folders of an AI on one of my computers are checked there, not here.
  // Non-owners cannot bind Hub-local folders (nodeId === null with dirs).
  const myAgentInput = async (user: User, body: z.infer<typeof myAgentBody>) => {
    if (body.nodeId) store.getNode(user.id, body.nodeId);
    const want = body.dirs.map(d => (typeof d === 'string' ? { path: d } : d));
    if (!want.length) return { ...body, dirs: [] as MyAgentDir[] };
    if (!body.nodeId && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以给本机 AI 绑定服务器目录；请先配对并选择你的电脑节点');
    }
    const checked = body.nodeId
      ? await checkDirsOnNode(nodes, store, user.id, body.nodeId, want.map(d => d.path))
      : want.map(d => checkDir(d.path));
    const dirs: MyAgentDir[] = checked.map((c, i) => {
      const w = want[i]!;
      const access = w.access ?? 'write';
      const mode = access === 'read' || !c.isGitRepo ? 'direct' : (w.mode ?? 'direct');
      const sparse = w.sparse ?? [];
      if (sparse.length && !c.isGitRepo) throw new HttpError(400, `${c.path} 不是 git 仓库，不能只检出部分目录`);
      return { path: c.path, isGitRepo: c.isGitRepo, mode, access, ...(sparse.length ? { sparse } : {}) };
    });
    return { ...body, dirs };
  };

  app.post('/api/my-agents', async req => {
    const user = requireUser(req);
    const body = myAgentBody.parse(req.body);
    return { agent: store.saveMyAgent(user.id, await myAgentInput(user, body)) };
  });

  app.put('/api/my-agents/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.getMyAgent(user.id, id);
    const body = myAgentBody.parse(req.body);
    return { agent: store.saveMyAgent(user.id, { ...await myAgentInput(user, body), id }) };
  });

  app.delete('/api/my-agents/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { archived } = store.deleteMyAgent(user.id, id);
    return { ok: true, archived };
  });

  // Bring one of my AIs into any group. Each folder defaults to direct editing
  // (or its preset mode) and may optionally use an isolated worktree or group branch.
  app.post('/api/groups/:id/my-agents', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const group = store.getGroup(id, user.id);
    const body = z.object({
      agentId: z.string(),
      dirs: z.array(z.object({
        path: z.string(),
        mode: dirMode.optional(),
        access: dirAccess.optional(),
        base: z.string().trim().max(200).optional(),
        branch: z.string().trim().max(200).optional(),
        sparse: sparsePaths.optional(),
      })).optional(),
      effort: z.string().optional(),
      // The model the person picked, from their own computer's list. The Hub
      // records it as given; whether it can run is decided where it runs.
      model: z.object({
        id: z.string().min(1).max(200), model: z.string().max(200).default(''), runtime: z.string().min(1).max(200),
        provider: z.string().max(100).default(''), client: z.string().max(100).default(''),
        efforts: z.array(z.string().max(20)).max(20).default([]), defaultEffort: z.string().max(20).default(''),
      }).optional(),
      modelPinned: z.boolean().optional(),
    }).parse(req.body);
    const agent = store.getMyAgent(user.id, body.agentId);
    if (agent.nodeId && store.nodeById(agent.nodeId)?.deleted) {
      throw new HttpError(400, `「${agent.name}」绑定的电脑已被移除，请先在「我的 AI」里重新选择一台电脑`);
    }
    if (!agent.nodeId && agent.dirs.length > 0 && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以把绑定了服务器本机目录的 AI 拉进群；请先配对你的电脑节点');
    }
    if (store.members(id).some(m => m.myAgentId === agent.id)) throw new HttpError(409, `${agent.name} 已经在这个群里了`);
    if (group.members.some(m => m.kind === 'agent' && m.name === agent.name)) throw new HttpError(409, `群里已经有叫 ${agent.name} 的成员`);
    const g8 = id.slice(0, 8);
    const fallbackBranch = group.featureBranch || `agentchat/${g8}/group`;
    const plan: MemberDirPlan[] = agent.dirs.map(d => {
      const want = body.dirs?.find(x => samePath(x.path, d.path));
      const access = want?.access ?? d.access ?? 'write';
      const mode = access === 'read' || !d.isGitRepo ? 'direct' : (want?.mode ?? d.mode ?? 'direct');
      if (mode === 'branch') {
        const branch = want?.branch?.trim() || fallbackBranch;
        if (!safeBranch(branch)) throw new HttpError(400, `分支名不对：${branch}`);
        return { path: d.path, isGitRepo: d.isGitRepo, mode, access, base: want?.base ?? '', branch, sparse: want?.sparse ?? d.sparse ?? [] };
      }
      return { path: d.path, isGitRepo: d.isGitRepo, mode, access, base: '', branch: '', sparse: [] };
    });
    const { def: d, lookup: defLookup } = await resolveUserDef(agent.defId, agent.nodeId ? [] : agent.dirs.map(x => x.path), user, { nodeId: agent.nodeId, lenientModel: true });
    if (!d) throw new HttpError(400, `找不到 ${agent.name} 的 AI 成员定义：${agent.defId}`);
    if (d.problems.length) throw new HttpError(400, `${d.name} 现在不能用：${d.problems.join('；')}`);
    const model = (body.model as AgentModel | undefined) ?? (d.model ? (defLookup.get(d.model) ?? catalog.get(d.model)) : undefined);
    if (!model) throw new HttpError(400, `「${d.name}」的模型 ${d.model ?? '（没写）'} 不在请求里，这台 Hub 上也不认识。先在「我的 AI」里重新选一个模型`);
    const modelPinned = !!body.modelPinned || (!!body.model && !!d.model && body.model.id !== d.model);
    const snapshot = {
      scope: d.scope, name: agent.name, description: d.description, access: d.access, avatar: agent.avatar || d.avatar,
      instructions: d.instructions, skills: d.skills, model: model.id, effort: d.effort,
      ...(modelPinned ? { modelPinned: true } : {}),
      ...(d.scope === 'personal' ? { userId: user.id } : {}),
    };
    const msgs = store.addAgents(id, [{
      model, effort: body.effort, def: { id: d.id, snapshot }, myAgentId: agent.id, nodeId: agent.nodeId, addedBy: user.id, dirs: plan,
    }], actor);
    hub.groupChanged(id, msgs);
    const member = store.members(id).find(m => m.myAgentId === agent.id)!;
    return { group: store.getGroup(id, user.id), memberId: member.id, dirs: plan };
  });

  registerNodeRoutes(app, {
    store, nodes, requireUser, hub, throttle, heartbeatMs: opts.heartbeatMs,
    userOf: id => auth.listUsersInfo([]).find(u => u.id === id),
  });

  // ---- groups ----
  app.get('/api/groups', async req => ({ groups: store.listGroups(requireUser(req).id) }));

  // Node-first role definition resolution for a user (used when creating groups, setting owner, or adding members).
  const resolveUserDef = async (
    defId: string,
    projectDirs: string[],
    user: User,
    defOpts: { nodeId?: string | null; lenientModel?: boolean } = {},
  ) => {
    const conn = defOpts.nodeId
      ? nodes.get(defOpts.nodeId)
      : (user.role !== 'owner' ? nodes.onlineForUser(user.id) : undefined);
    const nodeSnap = conn ? await nodes.refreshDefs(conn.nodeId) : undefined;
    const nodeCat = conn ? await nodes.ensureModels(conn.nodeId) : undefined;
    const lookup = nodeCat?.models.length ? catalogLookup(() => nodeCat) : models;
    const opts: LibraryOpts = {
      ...(defOpts.lenientModel ? { lenientModel: true } : {}),
      ...(conn && nodeSnap ? { nodeDefs: { nodeId: conn.nodeId, nodeName: conn.name, data: nodeSnap } } : {}),
      ...(user.role !== 'owner' ? { isolateBuiltinsFromGlobal: true } : {}),
    };
    let def = library.resolve(defId, projectDirs, lookup, user.id, opts);
    // Hub owner fallback when they saved a personal def on Hub disk before pairing a node.
    if (!def && opts.nodeDefs && user.role === 'owner') {
      def = library.resolve(defId, projectDirs, lookup, user.id, defOpts.lenientModel ? { lenientModel: true } : {});
    }
    return { def, lookup };
  };

  // An AI member definition (by id) resolved against node/project/personal/global/builtin,
  // with optional on-the-spot `modelId` override (marks `modelPinned: true`).
  const defPick = async (
    defId: string,
    projectDirs: string[],
    user: User,
    pickOpts: { effort?: string; modelId?: string; nodeId?: string | null } = {},
  ) => {
    const { def: d, lookup } = await resolveUserDef(defId, projectDirs, user, {
      nodeId: pickOpts.nodeId,
      lenientModel: !!pickOpts.modelId,
    });
    if (!d) throw new HttpError(400, `找不到 AI 成员定义：${defId}`);
    if (pickOpts.modelId) {
      const override = pickOpts.nodeId ? lookup.get(pickOpts.modelId) : (lookup.get(pickOpts.modelId) ?? catalog.get(pickOpts.modelId));
      if (!override) throw new HttpError(400, `未知模型：${pickOpts.modelId}`);
      if (!lookup.available(override) && (pickOpts.nodeId || !models.available(override))) {
        throw new HttpError(400, `${pickOpts.modelId} 当前不可用`);
      }
      const eff = pickOpts.effort ?? (override.efforts.length ? (d.effort && override.efforts.includes(d.effort) ? d.effort : override.defaultEffort) : '');
      return {
        model: override,
        effort: eff,
        def: {
          id: d.id,
          snapshot: {
            scope: d.scope, name: d.name, description: d.description, access: d.access, avatar: d.avatar, instructions: d.instructions,
            skills: d.skills, model: override.id, modelPinned: true, effort: eff,
            ...(d.scope === 'personal' ? { userId: user.id } : {}),
            addedBy: user.id,
          },
        },
      };
    }
    if (d.problems.length || !d.model) throw new HttpError(400, `${d.name} 现在不能用：${d.problems.join('；')}`);
    const model = pickOpts.nodeId ? lookup.get(d.model) : (lookup.get(d.model) ?? catalog.get(d.model));
    if (!model) throw new HttpError(400, `找不到模型：${d.model}`);
    return {
      model, effort: pickOpts.effort,
      def: {
        id: d.id,
        snapshot: {
          scope: d.scope, name: d.name, description: d.description, access: d.access, avatar: d.avatar, instructions: d.instructions,
          skills: d.skills, model: model.id, effort: d.effort,
          ...(d.scope === 'personal' ? { userId: user.id } : {}),
          addedBy: user.id,
        },
      },
    };
  };

  // Node-first target selection for a def-based group owner: if the caller named a
  // node, verify ownership & connectivity; if a non-owner omitted nodeId while
  // having paired node(s), bind to their online node so the owner AI runs on
  // their own computer instead of falling back to the Hub host.
  const resolveOwnerNodeId = (user: User, explicit: string | null | undefined): string | null => {
    if (explicit) {
      store.getNode(user.id, explicit);
      if (!nodes.get(explicit)) throw new HttpError(409, '所选电脑节点当前不在线，请先启动你的桌面客户端后再试');
      return explicit;
    }
    if (user.role !== 'owner') {
      const list = store.listNodes(user.id);
      if (list.length > 0) {
        const online = nodes.onlineForUser(user.id);
        if (!online) throw new HttpError(409, `「${list[0]!.name}」当前不在线，请先启动你的桌面客户端，或暂不设群主`);
        return online.nodeId;
      }
    }
    return null;
  };

  // ---- group owner (orchestrator): optional, at most one ----
  // Anyone in the group may designate an owner (a role def or an existing AI)
  // while there is none; its approvals go to them.
  app.post('/api/groups/:id/owner', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const group = store.getGroup(id, user.id);
    const body = z.object({
      def: z.string().optional(),
      memberId: z.string().optional(),
      modelId: z.string().optional(),
      effort: z.string().optional(),
      dirs: z.array(dirInputItem).max(20).optional(),
      nodeId: z.string().nullable().optional(),
    }).refine(b => !!b.def !== !!b.memberId, '选一个角色，或群里已有的一个 AI').parse(req.body);
    const current = store.owner(id);
    if (current) throw new HttpError(409, `群主已经是 ${current.name}，一个群只能有一个群主。先取消再设置`);
    const msgs: Message[] = [];
    let memberId = body.memberId;
    if (body.def) {
      const nodeId = resolveOwnerNodeId(user, body.nodeId);
      const fallbackBranch = group.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
      const dirs = await resolveMemberDirs(user, nodeId, body.dirs ?? [], fallbackBranch);
      const projDirs = [...dirs.filter(() => !nodeId).map(d => d.path), ...groupProjectDirs(id)];
      const pick = await defPick(body.def, projDirs, user, { effort: body.effort, modelId: body.modelId, nodeId });
      if (store.members(id).some(m => m.kind === 'agent' && m.name === pick.def.snapshot.name)) {
        throw new HttpError(409, `群里已经有叫 ${pick.def.snapshot.name} 的成员`);
      }
      const before = new Set(store.members(id).map(m => m.id));
      msgs.push(...store.addAgents(id, [{ ...pick, nodeId, addedBy: user.id, dirs }], actor));
      memberId = store.members(id).find(m => !before.has(m.id) && m.kind === 'agent')!.id;
    } else {
      const m = store.getMember(id, memberId!);
      // An AI someone else brought in becomes the owner only with its owner's say.
      const mine = m.myAgentId ? store.myAgentOf(m.myAgentId)?.userId : undefined;
      if (mine && mine !== user.id) throw new HttpError(403, `${m.name} 属于别人，只有它的主人可以把它设为群主`);
    }
    msgs.push(store.setOwner(id, memberId!, actor, user.id));
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id), memberId };
  });

  app.delete('/api/groups/:id/owner', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const by = store.ownerBy(id);
    if (!isGroupAdmin(id, user) && by !== user.id) throw new HttpError(403, '只有设置群主的人或群管理员可以取消群主');
    const msg = store.clearOwner(id, actor);
    hub.groupChanged(id, [msg]);
    return { group: store.getGroup(id, user.id) };
  });

  // Any signed-in user may start a group and becomes its group admin.
  app.post('/api/groups', async req => {
    const user = requireUser(req);
    const body = z.object({
      folderId: z.string().nullable().default(null),
      name: groupName,
      permission: tier.optional(),
      collabFlow: z.boolean().default(false),
      featureBranch: z.string().trim().max(200).optional(),
      // Optional initial owner AI (e.g. captain or any role), with optional working dirs and model override.
      owner: z.object({
        def: z.string(),
        modelId: z.string().optional(),
        effort: z.string().optional(),
        dirs: z.array(dirInputItem).max(20).optional(),
        nodeId: z.string().nullable().optional(),
      }).optional(),
      // Optional initial non-owner AI(s) (Hub owner only; e.g. single-AI quick chat).
      agents: z.array(z.object({
        id: z.string().optional(),
        def: z.string().optional(),
        modelId: z.string().optional(),
        effort: z.string().optional(),
        dirs: z.array(dirInputItem).max(20).optional(),
        nodeId: z.string().nullable().optional(),
      }).refine(a => !!a.id !== !!a.def, '每个 AI 选模型或定义其中一个')).max(8).optional(),
      starterDocs: z.boolean().default(false),
      requirement: z.string().max(DOC_LIMITS.body).default(''),
    }).parse(req.body);
    if (body.folderId) {
      if (user.role !== 'owner') throw new HttpError(403, '只有创建者可以把群放到分组里');
      store.getFolder(body.folderId);
    }
    if (body.permission === 'bypass' && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    if (body.agents?.length && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以添加本机共享 AI；建群后可以从「我的 AI」拉入你的 AI');
    }
    const tempBranch = body.featureBranch?.trim() || 'agentchat/group';
    const ownerNodeId = body.owner ? resolveOwnerNodeId(user, body.owner.nodeId) : null;
    const ownerDirs = body.owner ? await resolveMemberDirs(user, ownerNodeId, body.owner.dirs ?? [], tempBranch) : [];
    const ownerPick = body.owner
      ? await defPick(body.owner.def, ownerNodeId ? [] : ownerDirs.map(d => d.path), user, { effort: body.owner.effort, modelId: body.owner.modelId, nodeId: ownerNodeId })
      : null;

    const agentPlans: { pick: { model: AgentModel; effort?: string; def?: { id: string; snapshot: Awaited<ReturnType<typeof defPick>>['def']['snapshot'] } }; nodeId: string | null; dirs: MemberDirPlan[] }[] = [];
    if (body.agents?.length) {
      if (body.agents.some(a => a.id && !catalog.get(a.id))) await catalog.refreshIfStale();
      const catalogNow = catalog.snapshot();
      for (const a of body.agents) {
        const nodeId = a.nodeId ?? null;
        const dirs = await resolveMemberDirs(user, nodeId, a.dirs ?? [], tempBranch);
        if (a.def) {
          agentPlans.push({ pick: await defPick(a.def, nodeId ? [] : dirs.map(d => d.path), user, { effort: a.effort, modelId: a.modelId, nodeId }), nodeId, dirs });
        } else {
          const model = catalog.get(a.id!);
          if (!model) throw new HttpError(400, `未知模型：${a.id}`);
          const rt = catalogNow.runtimes.find(r => r.runtime === model.runtime);
          if (rt && !rt.available) throw new HttpError(400, `${a.id} 暂不可用：${rt.reason ?? ''}`);
          agentPlans.push({ pick: { model, effort: a.effort }, nodeId, dirs });
        }
      }
    }

    const id = store.createGroup({
      folderId: body.folderId, name: body.name, permission: body.permission, collabFlow: body.collabFlow, featureBranch: body.featureBranch,
    }, user);
    const realFallbackBranch = body.featureBranch?.trim() || `agentchat/${id.slice(0, 8)}/group`;
    const fixBranch = (ds: MemberDirPlan[]) => ds.map(d => (d.mode === 'branch' && !body.featureBranch?.trim() && d.branch === tempBranch ? { ...d, branch: realFallbackBranch } : d));

    const msgs = store.listMessages(id, null, 1);
    if (body.starterDocs || body.requirement.trim()) {
      const docs = body.starterDocs ? starterDocs(body.requirement) : [{ path: REQUIREMENT_DOC, body: body.requirement }];
      for (const d of docs) store.writeDoc(id, d.path, d.body, body.starterDocs ? '骨架' : '建群时写的需求', user.name);
      msgs.push(store.systemNotice(id, `📄 ${user.name} 建好了资料：${docs.map(d => d.path).join('、')}。${body.requirement.trim() ? '需求已经写进 需求.md，' : ''}各方按资料对齐推进`, []));
    }
    const me = store.memberForUser(id, user.id)!;
    if (ownerPick) {
      msgs.push(...store.addAgents(id, [{ ...ownerPick, nodeId: ownerNodeId, addedBy: user.id, dirs: fixBranch(ownerDirs) }], me));
      const picked = store.members(id).find(m => m.kind === 'agent');
      if (picked) msgs.push(store.setOwner(id, picked.id, me, user.id));
    }
    if (agentPlans.length) {
      msgs.push(...store.addAgents(id, agentPlans.map(p => ({ ...p.pick, nodeId: p.nodeId, addedBy: user.id, dirs: fixBranch(p.dirs) })), me));
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // Anyone in the group may rename it; owner agent and budget are admin/owner's call.
  app.patch('/api/groups/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const policy = z.enum(['allow', 'approve', 'deny']);
    const body = z.object({
      name: groupName.optional(),
      folderId: z.string().nullable().optional(),
      collabFlow: z.boolean().optional(),
      featureBranch: z.string().trim().max(200).optional(),
      ownerId: z.string().optional(),
      budgetUsd: z.number().min(0).max(10_000).optional(),   // 0 = no limit
      turnBudgetUsd: z.number().min(0).max(10_000).optional(),
      permission: tier.optional(),
      ownerInvite: policy.optional(),
      ownerCreate: policy.optional(),
      listen: z.boolean().optional(),
      goal: z.string().trim().max(1000).optional(),   // any member may set it
      phase: z.number().int().min(0).max(COLLAB_PHASES.length).optional(),
    }).parse(req.body);
    const adminOnly = ['budgetUsd', 'turnBudgetUsd', 'permission', 'listen', 'collabFlow', 'featureBranch'] as const;
    const hubOwnerOnly = ['ownerId', 'ownerInvite', 'ownerCreate', 'folderId'] as const;
    if (hubOwnerOnly.some(k => body[k] !== undefined) && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以修改此项群设置');
    }
    if (adminOnly.some(k => body[k] !== undefined) && !isGroupAdmin(id, user)) {
      throw new HttpError(403, '只有群创建者或管理员可以修改群设置、预算和权限');
    }
    if (user.role !== 'owner' && body.permission === 'bypass') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    if (user.role !== 'owner' && body.budgetUsd === 0) {
      throw new HttpError(403, '只有创建者可以取消群预算上限');
    }
    if (body.featureBranch && !safeBranch(body.featureBranch)) {
      throw new HttpError(400, `分支名不对：${body.featureBranch}`);
    }
    const msgs = [];
    if (body.name !== undefined) msgs.push(store.renameGroup(id, body.name, actor));
    if (body.folderId !== undefined) {
      store.setGroupFolder(id, body.folderId);
      const folder = body.folderId ? store.getFolder(body.folderId) : null;
      if (folder) {
        for (const m of store.members(id)) {
          if (m.kind === 'human' && m.userId) hub.send(m.userId, { type: 'folder.upserted', folder });
        }
      }
    }
    if (body.collabFlow !== undefined && body.collabFlow !== store.getGroup(id, user.id).collabFlow) {
      msgs.push(store.setCollabFlow(id, body.collabFlow, actor));
    }
    if (body.featureBranch !== undefined) msgs.push(store.setFeatureBranch(id, body.featureBranch, actor));
    if (body.goal !== undefined) { const n = store.setGoal(id, body.goal, actor.name); if (n) msgs.push(n); }
    if (body.phase !== undefined) { const n = store.setPhase(id, body.phase, actor.name); if (n) msgs.push(n); }
    if (body.ownerId !== undefined) {
      const target = store.getMember(id, body.ownerId);
      const mine = target.myAgentId ? store.myAgentOf(target.myAgentId)?.userId : undefined;
      if (mine && mine !== user.id) throw new HttpError(403, `${target.name} 属于别人，只有它的主人可以把它设为群主`);
      msgs.push(store.setOwner(id, body.ownerId, actor));
    }
    if (body.budgetUsd !== undefined) { msgs.push(store.setBudget(id, body.budgetUsd, actor)); runner.budgetChanged(id); }
    if (body.turnBudgetUsd !== undefined) store.setTurnBudget(id, body.turnBudgetUsd);
    msgs.push(...store.setOwnerPowers(id, body, actor));
    if (body.permission !== undefined && body.permission !== store.permission(id)) {
      msgs.push(store.setPermission(id, body.permission, actor));
      hub.groupChanged(id, msgs.splice(0));
      runner.permissionChanged(id, body.permission, user.name);
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  app.post('/api/groups/:id/members', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireGroupAdmin(id, user);
    const body = z.object({
      userIds: z.array(z.string()).default([]),
      // id: a model from the catalog; def: an AI member definition file (by id).
      agents: z.array(z.object({
        id: z.string().optional(),
        def: z.string().optional(),
        modelId: z.string().optional(),
        effort: z.string().optional(),
        dirs: z.array(dirInputItem).max(20).optional(),
        nodeId: z.string().nullable().optional(),
      }).refine(a => !!a.id !== !!a.def, '每个 AI 选模型或定义其中一个')).default([]),
    }).refine(b => b.userIds.length + b.agents.length > 0, '至少选择一个成员').parse(req.body);
    if (body.agents.length > 0 && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以添加本机共享 AI；你可以邀请同事，每人从「我的 AI」拉入自己的 AI');
    }
    const users = body.userIds.map(uid => {
      const u = auth.getUser(uid);
      if (!u) throw new HttpError(400, '用户不存在');
      if (u.disabled) throw new HttpError(400, `${u.name} 的账号已停用`);
      return { id: u.id, name: u.name, role: u.role };
    });
    // Only look again (slow) when a requested model is not known yet.
    if (body.agents.some(a => a.id && !catalog.get(a.id))) await catalog.refreshIfStale();
    const catalogNow = catalog.snapshot();
    const gCur = store.getGroup(id, user.id);
    const fallbackBranch = gCur.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
    const baseProjDirs = groupProjectDirs(id);
    const picks = [];
    for (const a of body.agents) {
      const nodeId = a.nodeId ?? null;
      const dirs = await resolveMemberDirs(user, nodeId, a.dirs ?? [], fallbackBranch);
      if (a.def) {
        const projDirs = [...(nodeId ? [] : dirs.map(d => d.path)), ...baseProjDirs];
        picks.push({ ...await defPick(a.def, projDirs, user, { effort: a.effort, modelId: a.modelId, nodeId }), nodeId, addedBy: user.id, dirs });
      } else {
        const model = catalog.get(a.id!);
        if (!model) throw new HttpError(400, `未知模型：${a.id}`);
        const rt = catalogNow.runtimes.find(r => r.runtime === model.runtime);
        if (rt && !rt.available) throw new HttpError(400, `${a.id} 暂不可用：${rt.reason ?? ''}`);
        picks.push({ model, effort: a.effort, nodeId, addedBy: user.id, dirs });
      }
    }
    const msgs = [...store.addHumans(id, users, actor), ...store.addAgents(id, picks, actor)];
    const group = store.getGroup(id, user.id);
    // New human members should see the folder this group sits in.
    const folder = group.folderId ? store.getFolder(group.folderId) : null;
    if (folder) for (const u of users) hub.send(u.id, { type: 'folder.upserted', folder });
    hub.groupChanged(id, msgs);
    return { group };
  });

  app.patch('/api/groups/:id/members/:memberId', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const body = z.object({
      effort: z.string().optional(),
      dirs: z.array(dirInputItem).max(20).optional(),
    }).refine(b => b.effort !== undefined || b.dirs !== undefined, '至少修改一项').parse(req.body);
    const target = store.getMember(id, memberId);
    if (target.kind !== 'agent') throw new HttpError(400, '只能修改 AI 成员的设置');
    const canEditMember = user.role === 'owner' || target.agentOwnerId === user.id;
    if (!canEditMember) throw new HttpError(403, '只有这个 AI 的主人或创建者可以修改它的设置');
    const msgs: Message[] = [];
    if (body.effort !== undefined) {
      const mNodeId = store.nodeOfMember(memberId);
      const modelKey = target.def?.modelId ?? target.name;
      const nodeCat = mNodeId ? await nodes.ensureModels(mNodeId) : undefined;
      const modelMeta = nodeCat?.models.find(m => m.id === modelKey) ?? catalog.get(modelKey);
      msgs.push(store.setEffort(id, memberId, body.effort, actor, modelMeta));
    }
    if (body.dirs !== undefined) {
      if (target.agentOwnerId && target.agentOwnerId !== user.id) {
        throw new HttpError(403, '只有这个 AI 的主人可以修改它的工作目录');
      }
      if (runner.isRunning(memberId) || target.state === 'busy') {
        throw new HttpError(409, `${target.name} 正在工作，等它这一轮结束或先停止它再修改目录`);
      }
      const nodeId = store.nodeOfMember(memberId);
      const group = store.getGroup(id, user.id);
      const fallbackBranch = group.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
      const plan = await resolveMemberDirs(user, nodeId, body.dirs, fallbackBranch);
      store.saveMemberDirs(id, memberId, plan, !nodeId ? user.id : undefined);
      const fmt = (d: MemberDirPlan) => `${d.path}${d.access === 'read' ? '（只读参考）' : d.mode === 'worktree' ? '（worktree）' : d.mode === 'branch' ? `（分支 ${d.branch}）` : ''}`;
      msgs.push(store.systemNotice(id, `${actor.name} 更新了 ${target.name} 的工作目录${plan.length ? '：' + plan.map(fmt).join('、') : '（已清空）'}`));
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // Remove an AI member from a group: Hub creator, group admin, the personal AI's owner,
  // or the member who set a def-based collab group owner.
  app.delete('/api/groups/:id/members/:memberId', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const target = store.members(id).find(m => m.id === memberId);
    if (!target) throw new HttpError(404, '成员不存在');
    if (target.kind !== 'agent') throw new HttpError(400, '只能移出 AI 成员');
    const setAsOwner = store.ownerBy(id) === user.id && store.owner(id)?.id === memberId;
    const addedBySelf = target.def?.addedBy === user.id;
    if (!isGroupAdmin(id, user) && target.agentOwnerId !== user.id && !setAsOwner && !addedBySelf) {
      throw new HttpError(403, '只有这个 AI 的主人或群管理员可以把它移出群聊');
    }
    const { notices, keptBranches } = await runner.removeMember(id, memberId, actor);
    hub.groupChanged(id, notices);
    return { group: store.getGroup(id, user.id), keptBranches };
  });

  // Any member of the group can stop an agent that is working.
  app.post('/api/groups/:id/members/:memberId/stop', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    requireMember(id, user);
    store.getMember(id, memberId);
    return { stopped: runner.stop(memberId) };
  });

  // Start an AI member's session over (Hub creator or the AI's owner): the next turn
  // begins from the recent chat and the task board. The group's history is the shared memory.
  app.post('/api/groups/:id/members/:memberId/reset', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const target = store.members(id).find(m => m.id === memberId && m.kind === 'agent');
    if (!target) throw new HttpError(404, 'AI 成员不存在');
    if (user.role !== 'owner' && target.agentOwnerId !== user.id) {
      throw new HttpError(403, '只有创建者或这个 AI 的主人可以重开会话');
    }
    hub.groupChanged(id, [runner.resetSession(memberId, actor)]);
    return { group: store.getGroup(id, user.id) };
  });

  // Compact an AI member's session now (Hub creator or the AI's owner), with the runtime's own compaction.
  app.post('/api/groups/:id/members/:memberId/compact', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const target = store.members(id).find(m => m.id === memberId && m.kind === 'agent');
    if (!target) throw new HttpError(404, 'AI 成员不存在');
    if (user.role !== 'owner' && target.agentOwnerId !== user.id) {
      throw new HttpError(403, '只有创建者或这个 AI 的主人可以压缩上下文');
    }
    await runner.compact(memberId, actor);
    return { group: store.getGroup(id, user.id) };
  });

  // Save a member the owner created into a definition file (creator).
  app.post('/api/groups/:id/members/:memberId/save', async req => {
    const user = requireOwner(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const b = z.object({ scope: z.enum(['project', 'global']), dir: z.string().nullable().optional(), fileId: z.string().regex(ID_RULE, '文件名只能用字母、数字、中文、- _ .'), overwrite: z.boolean().optional() }).parse(req.body);
    const agent = store.getAgent(memberId);
    if (agent.groupId !== id || !agent.snapshot || agent.snapshot.scope !== 'group') throw new HttpError(400, '只有群主创建、还没保存的成员需要保存');
    const dirs = [...store.memberDirs(memberId).map(d => d.path), ...groupProjectDirs(id)];
    if (b.scope === 'project' && (!b.dir || !existsSync(b.dir))) throw new HttpError(400, '需要选择一个有效的项目目录');
    const projDirs = b.dir ? [b.dir, ...dirs] : dirs;
    const where = { scope: b.scope, dir: b.dir ?? null };
    if (!b.overwrite && library.exists(where, projDirs, b.fileId)) throw new HttpError(409, `那里已经有 ${b.fileId}.md`);
    const s = agent.snapshot;
    library.write(where, projDirs, b.fileId, composeDef(null, { name: s.name, description: s.description, models: [s.model], effort: s.effort, skills: s.skills, access: s.access, avatar: s.avatar || agent.avatar }, s.instructions));
    store.linkDefinition(memberId, b.fileId, { ...s, scope: b.scope });
    hub.groupChanged(id, [store.systemNotice(id, `${actor.name} 把 ${s.name} 保存为${({ project: '项目', global: '全局' })[b.scope]}定义 ${b.fileId}.md，之后按文件里的设定工作`)]);
    return { group: store.getGroup(id, user.id) };
  });

  app.get('/api/agent-models', async req => {
    const user = requireUser(req);
    const q = z.object({ refresh: z.string().optional() }).parse(req.query);
    const force = (q.refresh === '1' || q.refresh === 'true') && user.role === 'owner' && (opts.detectRuntimes ?? !opts.adapters);
    // Wait a little for a re-detection; `?refresh=1` (owner) forces a fresh live probe.
    await Promise.race([
      force ? catalog.refresh().catch(() => {}) : catalog.refreshIfStale(),
      new Promise(r => setTimeout(r, force ? 15_000 : 8_000)),
    ]);
    return catalog.snapshot();
  });

  // Local machine tool & AI runtime diagnostics (creator only: exposes local paths and triggers probes).
  app.get('/api/env', async req => {
    requireOwner(req);
    const q = z.object({ refresh: z.string().optional() }).parse(req.query);
    const refresh = q.refresh === '1' || q.refresh === 'true';
    const probe = opts.detectRuntimes ?? !opts.adapters;
    return checkLocalEnv(catalog, dataDir, { refresh, probe });
  });

  // Change a model's tags, or whether the owner may create members on it (creator).
  app.put('/api/agent-models/:id/tags', async req => {
    requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    if (!catalog.get(id)) throw new HttpError(404, '没有这个模型');
    const body = z.object({
      capability: z.enum(['top', 'strong', 'standard', 'light']).optional(),
      cost: z.enum(['high', 'medium', 'low', 'very-low', 'subscription']).optional(),
      speed: z.enum(['fast', 'medium', 'slow']).optional(),
      context: z.string().max(20).optional(),
      strengths: z.array(z.string().trim().min(1).max(20)).max(12).optional(),
      note: z.string().max(200).optional(),
      ownerUse: z.boolean().optional(),
      reset: z.boolean().optional(),   // back to the defaults
    }).parse(req.body);
    const all = tagOverrides();
    const { reset, ...edit } = body;
    if (reset) delete all[id]; else all[id] = { ...all[id], ...edit };
    auth.setSetting('model_tags', JSON.stringify(all));
    return catalog.snapshot();
  });

  // Which model decides whether the owner listens in on people's un-@ messages.
  app.get('/api/listen-model', async req => {
    const user = requireUser(req);
    const q = z.object({ refresh: z.string().optional() }).parse(req.query);
    const force = (q.refresh === '1' || q.refresh === 'true') && user.role === 'owner' && (opts.detectRuntimes ?? !opts.adapters);
    await Promise.race([
      force ? catalog.refresh().catch(() => {}) : catalog.refreshIfStale(),
      new Promise<void>(r => { const t = setTimeout(r, force ? 15_000 : 8_000); t.unref?.(); }),
    ]);
    return listenModelState();
  });

  app.put('/api/listen-model', async req => {
    requireOwner(req);
    const { value } = z.object({ value: z.string().max(80) }).parse(req.body);
    if (value && value !== 'none' && !triageModels().some(m => m.id === value)) throw new HttpError(400, '这个模型不能用来做旁听判断');
    auth.setSetting('listen_model', value);
    return listenModelState();
  });

  // Only the app owner approves dangerous operations.
  app.post('/api/approvals/:approvalId', async req => {
    const user = requireUser(req);
    const { approvalId } = z.object({ approvalId: z.string() }).parse(req.params);
    const { allow, always, edits } = z.object({
      allow: z.boolean(), always: z.boolean().optional(),
      // A new member's settings, changed by the creator before approving.
      edits: z.object({
        description: z.string().trim().min(1).max(200).optional(),
        instructions: z.string().trim().min(1).max(8000).optional(),
        model: z.string().optional(),
        effort: z.string().optional(),
        access: z.enum(['read', 'write']).optional(),
      }).optional(),
    }).parse(req.body);
    const card = store.approvalMessage(approvalId);
    if (!card) throw new HttpError(404, '审批不存在');
    requireMember(card.groupId, user);
    // An AI's requests are its owner's to decide, nobody else's.
    if (!store.approversFor(card.groupId, card.meta.approval!.memberId).includes(user.id)) {
      throw new HttpError(403, '这个请求只能由这个 AI 的主人处理');
    }
    // "Always allow" adds a rule for every AI in the group: the creator's call.
    if (always && user.role !== 'owner') throw new HttpError(403, '只有创建者可以设置整个群的始终允许');
    if (edits && !card.meta.approval?.spec) throw new HttpError(400, '这个审批没有可以修改的设定');
    const msg = runner.decide(approvalId, allow, user.name, !!always, requireMember(card.groupId, user), edits);
    if (!msg) throw new HttpError(409, '这个审批已经处理过或已失效');
    return { message: msg };
  });

  // ---- questions from AIs (ask_human) ----
  // Any person in the group may answer (or decline to); the answer is posted as
  // their message @-ing the AI that asked, which wakes it like any message.
  app.post('/api/messages/:id/answer', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const body = z.object({
      choices: z.array(z.number().int().min(0)).max(6).default([]),
      text: z.string().trim().max(2000).default(''),
      skip: z.boolean().optional(),
    }).parse(req.body);
    const msg = store.getMessage(id);
    const q = msg?.meta.question;
    if (!msg || !q) throw new HttpError(404, '这条消息没有问题');
    const me = requireMember(msg.groupId, user);
    const choices = [...new Set(body.choices)];
    if (!body.skip) {
      if (choices.some(i => i >= q.options.length)) throw new HttpError(400, '没有这个选项');
      if (!q.multi && choices.length > 1) throw new HttpError(400, '这个问题只能选一个');
      if (!choices.length && !body.text) throw new HttpError(400, q.options.length ? '选一个选项，或者写下你的回答' : '写下你的回答');
    }
    const settled = body.skip
      ? store.settleQuestion(id, 'skipped')
      : store.settleQuestion(id, 'answered', { choices, text: body.text, by: me.name, at: Date.now() });
    if (!settled) throw new HttpError(409, '这个问题已经有人回答了');
    hub.messageChanged(settled);
    if (body.skip) { hub.groupChanged(msg.groupId); return { message: settled }; }
    const asker = store.members(msg.groupId).find(m => m.id === q.askerId);
    const picked = choices.map(i => q.options[i]!.label);
    const said = [picked.join('、'), body.text && (picked.length ? `补充：${body.text}` : body.text)].filter(Boolean).join('。');
    const answer = store.postMessage(msg.groupId, me, `${asker ? '@' + asker.name + ' ' : ''}回答「${q.question}」：${said}`);
    hub.groupChanged(msg.groupId, [answer]);
    runner.onMessage(answer);
    return { message: settled, answer };
  });

  // ---- goal and decisions ----
  app.post('/api/groups/:id/decisions', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { text } = z.object({ text: z.string().trim().min(1).max(500) }).parse(req.body);
    const n = store.recordDecision(id, text, me.name);
    hub.groupChanged(id, [n]);
    return { group: store.getGroup(id, user.id) };
  });

  // ---- shared docs, Feishu import, collab convert, worktrees, branches, diff ----
  registerDocRoutes(app, { store, hub, runner, requireUser, requireOwner, requireMember, isGroupAdmin });

  // ---- messages ----
  // Delete a group (Hub creator or collab group admin): its chat, tasks, AI sessions and worktrees.
  app.delete('/api/groups/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireGroupAdmin(id, user);
    const users = (store.members(id).filter(m => m.userId).map(m => m.userId!));
    const { keptBranches } = await runner.deleteGroup(id);
    hub.groupDeleted(id, users);
    return { ok: true, keptBranches };
  });

  // Approval requests of a group, pending and decided (the chat no longer shows them).
  app.get('/api/groups/:id/approvals', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { approvals: store.listApprovals(id) };
  });

  app.get('/api/groups/:id/messages', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    const q = z.object({
      before: z.coerce.number().int().optional(),
      after: z.coerce.number().int().nonnegative().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
    }).parse(req.query);
    if (q.after !== undefined) return store.listMessagesAfter(id, q.after, q.limit);
    return { messages: store.listMessages(id, q.before ?? null, q.limit) };
  });

  app.get('/api/groups/:id/messages/search', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    const q = z.object({
      q: z.string().trim().min(1).max(200),
      limit: z.coerce.number().int().min(1).max(100).default(50),
    }).parse(req.query);
    return { messages: store.searchMessages(id, q.q, q.limit) };
  });

  app.post('/api/groups/:id/messages', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const sender = requireMember(id, user);
    const { body } = z.object({ body: z.string().trim().min(1).max(20000) }).parse(req.body);
    const message = store.postMessage(id, sender, body);
    hub.groupChanged(id, [message]);
    runner.onMessage(message);
    return { message };
  });

  app.post('/api/groups/:id/read', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const m = requireMember(id, user);
    const { messageId } = z.object({ messageId: z.number().int() }).parse(req.body);
    store.markRead(id, m.id, messageId);
    hub.notificationsRead(store.markNotificationsRead({ userId: user.id, groupId: id, upToMessageId: messageId }));
    hub.send(user.id, { type: 'group.upserted', group: store.getGroup(id, user.id) });
    return { ok: true };
  });

  // ---- permission rules & audit (creator only) ----
  app.delete('/api/groups/:id/rules', async req => {
    const user = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const { rule } = z.object({ rule: z.string().min(1) }).parse(req.query);
    const n = store.removeRule(id, rule, actor);
    hub.groupChanged(id, n ? [n] : []);
    return { group: store.getGroup(id, user.id) };
  });

  app.get('/api/groups/:id/audit', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireGroupAdmin(id, user);
    return { entries: store.listAudit(id, 200) };
  });

  // ---- notifications ----
  app.get('/api/notifications', async req => store.listNotifications(requireUser(req).id));

  app.post('/api/notifications/read', async req => {
    const user = requireUser(req);
    const body = z.object({ ids: z.array(z.number().int()).optional(), all: z.boolean().optional() }).parse(req.body);
    if (!body.all && !body.ids) throw new HttpError(400, '缺少 ids 或 all');
    hub.notificationsRead(store.markNotificationsRead({ userId: user.id, ...(body.all ? {} : { ids: body.ids }) }));
    return { unread: store.unreadNotifications(user.id) };
  });

  // ---- group tools for agents that reach them over MCP (Kiro and other ACP agents) ----
  // Each turn registers a one-time token; only localhost may call.
  app.all('/mcp/:token', async (req, reply) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.ip)) return reply.code(403).send({ error: 'forbidden' });
    const { token } = z.object({ token: z.string() }).parse(req.params);
    reply.hijack();
    await mcp.handle(token, req.raw, reply.raw, req.body);
  });

  // ---- realtime ----
  app.get('/api/ws', { websocket: true }, (socket, req) => {
    // Reject cross-site pages trying to open a socket with the user's cookie.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let host = '';
      try { host = new URL(origin).host; } catch { /* "null" or garbage */ }
      if (host !== req.headers.host) return socket.close(4403, 'bad origin');
    }
    const user = auth.userForToken(req.cookies[COOKIE]);
    if (!user) return socket.close(4401, 'unauthorized');
    hub.add(user.id, socket, req.cookies[COOKIE]);
    attachHeartbeat(socket, opts.heartbeatMs);
    auth.touch(user.id);
    socket.on('close', () => auth.touch(user.id));
  });

  return { app, db, runner, catalog, share, nodes, serverId };
}
