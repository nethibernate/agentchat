import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { COLLAB_PHASES, DOC_LIMITS, isReservedName, NAME_RULE, type AgentModel, type BranchOp, type FileDiff, type Group, type Member, type MemberDirPlan, type Message, type MyAgentDir, type User, type Workspace } from '@agentchat/shared';
import { safeBranch, samePath } from './git/worktree.ts';
import { repoName } from './agents/workspace.ts';
import { openDb } from './db.ts';
import { Auth } from './auth.ts';
import { checkDir, HttpError, Store } from './store.ts';
import { Hub } from './hub.ts';
import type { AgentAdapter } from './agents/adapter.ts';
import { ClaudeCodeAdapter } from './agents/claude-code.ts';
import { AgentRunner } from './agents/runner.ts';
import { ModelCatalog, runtimeKind } from './agents/catalog.ts';
import { CodexAdapter } from './agents/codex.ts';
import { AcpAdapter, ACP_AGENTS } from './agents/acp.ts';
import { ApiAdapter } from './agents/api.ts';
import { GroupToolServer } from './agents/mcp-http.ts';
import { LanShare } from './share.ts';
import { Throttle } from './throttle.ts';
import { composeDef, DefinitionLibrary, ID_RULE, type ModelLookup } from './agents/library.ts';
import type { TagOverrides } from './agents/model-meta.ts';
import { apiTriage, claudeTriage, TRIAGE_DEFAULTS, type Triage } from './agents/triage.ts';
import { registerDefRoutes } from './defs-routes.ts';
import { registerThemeRoutes } from './theme-routes.ts';
import { ThemeLibrary } from './themes.ts';
import { LocalHost } from './agents/local-host.ts';
import { REQUIREMENT_DOC, starterDocs } from './agents/starter-docs.ts';
import { larkCli, larkFetchDoc } from './agents/lark.ts';
import { NodeRegistry, RemoteHost, RoutingHost } from './node/remote-host.ts';
import { checkDirsOnNode, registerNodeRoutes } from './node/routes.ts';
import { attachHeartbeat } from './ws-heartbeat.ts';

const COOKIE = 'ac_session';

const name = z.string().trim().regex(NAME_RULE, '名称 1–32 个字符，不能包含空格或 @').refine(n => !isReservedName(n), '「all」和「所有人」用于 @所有人，不能作为名字');
const password = z.string().min(8, '密码至少 8 位').max(200);
const groupName = z.string().trim().min(1).max(60);
const tier = z.enum(['readonly', 'default', 'full', 'bypass']);
// Folders inside a repository, for git sparse-checkout: relative, '/'-separated,
// no '..', no glob characters. "Assets\\Scripts/" is kept as "Assets/Scripts".
const sparsePaths = z.array(z.string().trim().transform(s => s.replace(/\\/g, '/').replace(/^\.\/|\/+$/g, '')).pipe(
  z.string().min(1, '目录不能为空').max(300)
    .refine(s => !/^\/|^[A-Za-z]:/.test(s), '只检出的目录要写成仓库里的相对路径，例如 Assets/Scripts')
    .refine(s => !s.split('/').some(p => p === '..' || p === '.' || p === '' || p === '.git'), '目录里不能有 .. 或 .git')
    .refine(s => !/[*?[\]!#\n\r]/.test(s), '目录名里不能有 * ? [ ] ! #'),
)).max(50).transform(a => [...new Set(a)]);
const DIFF_MAX_CHARS = 1_000_000;   // one file's diff sent to the browser at most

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
  // Listening triage: a cheap model on Claude Code or an API. Setting
  // listen_model: '' = pick automatically, 'none' = the owner decides itself.
  const triageModels = () => catalog.snapshot().models.filter(m => ['claude-code', 'api'].includes(runtimeKind(m.runtime)) && models.available(m));
  const listenModel = (): AgentModel | null => {
    const value = auth.getSetting('listen_model') ?? '';
    if (value === 'none') return null;
    const options = triageModels();
    return options.find(m => m.id === value)
      ?? TRIAGE_DEFAULTS.map(id => options.find(m => m.id === id)).find(m => !!m) ?? null;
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
    if (runtimeKind(m.runtime) !== 'api') return claudeTriage(m);
    const cfg = catalog.apiConfig(m.runtime);
    return cfg ? apiTriage(cfg, m) : null;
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
    user.role === 'owner' || (store.getGroupMode(groupId) === 'collab' && store.groupCreatedBy(groupId) === user.id);
  const requireGroupAdmin = (groupId: string, user: User) => {
    const m = requireMember(groupId, user);
    if (!isGroupAdmin(groupId, user)) throw new HttpError(403, '只有群创建者或管理员可以执行此操作');
    return m;
  };
  const visibleWorkspaces = (user: User) => {
    const all = store.listWorkspaces();
    if (user.role === 'owner') return all;
    const ids = new Set(store.listGroups(user.id).map(g => g.workspaceId).filter((id): id is string => !!id));
    return all.filter(w => ids.has(w.id));
  };

  // The folders a collaboration member's definitions are resolved from: its
  // own bound folders (a solo group has a workspace instead).
  const planWorkspace = (group: Group, memberId: string): Workspace | null => {
    const plan = store.memberDirs(memberId);
    if (!plan.length) return null;
    return { id: `agent-${memberId}`, name: group.name, createdAt: 0, dirs: plan.map(d => ({ path: d.path, isGitRepo: d.isGitRepo })) };
  };
  const workspaceOf = (group: Group): Workspace | null => {
    if (group.workspaceId) return store.getWorkspace(group.workspaceId);
    const member = group.members.find(m => m.myAgentId);
    return member ? planWorkspace(group, member.id) : null;
  };

  // ---- auth ----
  app.get('/api/setup', async () => ({ needsSetup: !auth.hasOwner() }));

  app.post('/api/setup', async (req, reply) => {
    if (auth.hasOwner()) throw new HttpError(409, '已经完成初始化');
    const body = z.object({ name, password }).parse(req.body);
    const user = auth.createUser(body.name, 'owner', body.password);
    setSession(reply, user);
    return { user };
  });

  app.post('/api/login', async (req, reply) => {
    const body = z.object({ name: z.string(), password: z.string() }).parse(req.body);
    const name = body.name.trim();
    const keys = [`login:${req.ip}`, ...(local(req.ip) ? [] : [`login-name:${name.toLowerCase()}`])];
    checkThrottle(keys);
    const user = auth.login(name, body.password);
    if (!user) { keys.forEach(k => throttle.fail(k)); throw new HttpError(401, '用户名或密码错误'); }
    if (user === 'disabled') throw new HttpError(403, '这个账号已被创建者停用');
    keys.forEach(k => throttle.clear(k));
    setSession(reply, user);
    return { user };
  });

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) auth.deleteSession(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', async req => {
    const user = requireUser(req);
    return { user: { ...user, theme: auth.getTheme(user.id), colorMode: auth.getColorMode(user.id) } };
  });

  app.post('/api/me/password', async req => {
    const user = requireUser(req);
    const body = z.object({ oldPassword: z.string(), newPassword: password }).parse(req.body);
    checkThrottle([`login:${req.ip}`]);
    if (!auth.changePassword(user.id, body.oldPassword, body.newPassword, req.cookies[COOKIE])) {
      throttle.fail(`login:${req.ip}`);
      throw new HttpError(400, '当前密码不对');
    }
    hub.kick(user.id, req.cookies[COOKIE]);
    return { ok: true };
  });

  // Sign out on every other browser / computer.
  app.post('/api/me/logout-others', async req => {
    const user = requireUser(req);
    const ended = auth.deleteSessions(user.id, req.cookies[COOKIE]);
    hub.kick(user.id, req.cookies[COOKIE]);
    return { ended };
  });

  // ---- invites and reset links ----
  app.post('/api/invites', async req => auth.createInvite(requireOwner(req).id));

  app.get('/api/invites', async req => { requireOwner(req); return { invites: auth.listLinks() }; });

  app.delete('/api/invites/:code', async req => {
    requireOwner(req);
    const { code } = z.object({ code: z.string() }).parse(req.params);
    if (!auth.revokeLink(code)) throw new HttpError(404, '链接不存在或已失效');
    return { ok: true };
  });

  // Public: what a link is for, so the page can greet the right way (or say it expired).
  app.get('/api/links/:code', async req => {
    const { code } = z.object({ code: z.string() }).parse(req.params);
    checkThrottle([`link:${req.ip}`]);
    const info = auth.linkInfo(code);
    if (!info) { throttle.fail(`link:${req.ip}`); throw new HttpError(410, '链接无效、已使用或已过期'); }
    return info;
  });

  app.post('/api/invites/:code/redeem', async (req, reply) => {
    const { code } = z.object({ code: z.string() }).parse(req.params);
    const body = z.object({ name, password }).parse(req.body);
    checkThrottle([`link:${req.ip}`]);
    const user = auth.redeemInvite(code, body.name, body.password);
    if (!user) { throttle.fail(`link:${req.ip}`); throw new HttpError(410, '邀请链接无效、已使用或已过期'); }
    setSession(reply, user);
    hub.broadcast({ type: 'users.changed' });
    return { user };
  });

  app.post('/api/reset/:code', async (req, reply) => {
    const { code } = z.object({ code: z.string() }).parse(req.params);
    const body = z.object({ password }).parse(req.body);
    checkThrottle([`link:${req.ip}`]);
    const user = auth.redeemReset(code, body.password);
    if (!user) { throttle.fail(`link:${req.ip}`); throw new HttpError(410, '重置链接无效、已使用或已过期'); }
    hub.kick(user.id);
    setSession(reply, user);
    return { user };
  });

  // ---- people (the creator manages accounts) ----
  app.get('/api/users', async req => {
    requireUser(req);
    return { users: auth.listUsersInfo(hub.online()) };
  });

  app.patch('/api/users/:id', async req => {
    const owner = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { disabled } = z.object({ disabled: z.boolean() }).parse(req.body);
    const target = auth.getUser(id);
    if (!target) throw new HttpError(404, '用户不存在');
    if (target.role === 'owner' || id === owner.id) throw new HttpError(400, '不能停用创建者');
    auth.setDisabled(id, disabled);
    if (disabled) hub.kick(id);
    hub.broadcast({ type: 'users.changed' });
    return { users: auth.listUsersInfo(hub.online()) };
  });

  app.post('/api/users/:id/reset-link', async req => {
    const owner = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const target = auth.getUser(id);
    if (!target) throw new HttpError(404, '用户不存在');
    if (target.disabled) throw new HttpError(400, '先启用这个账号');
    if (target.role === 'owner') throw new HttpError(400, '创建者请在「我的账号」里修改密码；忘了密码可以在服务器上运行 npm run reset-link');
    return auth.createResetLink(owner.id, id);
  });

  // ---- AI member definitions (creator) ----
  registerDefRoutes(app, { store, library, models, requireUser });

  // ---- themes ----
  registerThemeRoutes(app, { auth, themes, requireUser, requireOwner });

  // ---- LAN sharing (creator) ----
  app.get('/api/share', async req => { requireOwner(req); return share.state(); });

  app.put('/api/share', async req => {
    requireOwner(req);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    return share.set(enabled);
  });

  // ---- workspaces ----
  const wsBody = z.object({ name: groupName, dirs: z.array(z.string().min(1)).min(1).max(20) });

  app.get('/api/workspaces', async req => ({ workspaces: visibleWorkspaces(requireUser(req)) }));

  app.post('/api/workspaces', async req => {
    const user = requireOwner(req);
    const workspace = store.saveWorkspace(wsBody.parse(req.body), user.id);
    hub.send(user.id, { type: 'workspace.upserted', workspace });
    return { workspace };
  });

  app.put('/api/workspaces/:id', async req => {
    const user = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const workspace = store.saveWorkspace({ ...wsBody.parse(req.body), id }, user.id);
    // Only users who can already see this workspace get the update.
    for (const u of auth.listUsers()) {
      if (visibleWorkspaces(u).some(w => w.id === id)) hub.send(u.id, { type: 'workspace.upserted', workspace });
    }
    return { workspace };
  });

  // ---- my AI (M12b): a person's own AI, with that person's folders ----
  app.get('/api/my-agents', async req => {
    const user = requireUser(req);
    return {
      agents: store.listMyAgents(user.id).map(a => ({ ...a, instances: store.instancesOf(a.id) })),
    };
  });

  const myAgentBody = z.object({
    name,
    defId: z.string().regex(ID_RULE, '定义 id 只能用字母、数字、中文、- _ .'),
    // A folder path, or a path with the folders its group worktrees check out.
    dirs: z.array(z.union([
      z.string().trim().min(1).max(4096),
      z.object({ path: z.string().trim().min(1).max(4096), sparse: sparsePaths }),
    ])).min(1),
    ceiling: tier.default('default'),
    shareDiff: z.boolean().default(false),
    groupBudgetUsd: z.number().min(0).max(10_000).default(5),   // 0 = only the group budget limits it
    avatar: z.string().max(40).optional(),
    nodeId: z.string().nullable().default(null),   // runs on one of my computers; null = on the Hub's
  });
  // Folders of an AI on one of my computers are checked there, not here.
  const myAgentInput = async (userId: string, body: z.infer<typeof myAgentBody>) => {
    const want = body.dirs.map(d => (typeof d === 'string' ? { path: d, sparse: [] } : d));
    const checked = body.nodeId
      ? await checkDirsOnNode(nodes, store, userId, body.nodeId, want.map(d => d.path))
      : want.map(d => checkDir(d.path));
    const dirs: MyAgentDir[] = checked.map((c, i) => {
      const sparse = want[i]!.sparse;
      if (!sparse.length) return { path: c.path, isGitRepo: c.isGitRepo };
      if (!c.isGitRepo) throw new HttpError(400, `${c.path} 不是 git 仓库，不能只检出部分目录`);
      return { path: c.path, isGitRepo: true, sparse };
    });
    return { ...body, dirs };
  };

  app.post('/api/my-agents', async req => {
    const user = requireUser(req);
    const body = myAgentBody.parse(req.body);
    return { agent: store.saveMyAgent(user.id, await myAgentInput(user.id, body)) };
  });

  app.put('/api/my-agents/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.getMyAgent(user.id, id);
    const body = myAgentBody.parse(req.body);
    return { agent: store.saveMyAgent(user.id, { ...await myAgentInput(user.id, body), id }) };
  });

  app.delete('/api/my-agents/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { archived } = store.deleteMyAgent(user.id, id);
    return { ok: true, archived };
  });

  // Bring one of my AIs into a collaboration group. Each folder may be merged
  // into the group's own branch (default) or follow the main checkout.
  app.post('/api/groups/:id/my-agents', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const group = store.getGroup(id, user.id);
    if (group.mode !== 'collab') throw new HttpError(400, '单人群用工作区的目录；「我的 AI」只能拉进协作群');
    const body = z.object({
      agentId: z.string(),
      dirs: z.array(z.object({
        path: z.string(),
        mode: z.enum(['branch', 'follow']).optional(),
        base: z.string().trim().max(200).optional(),
        branch: z.string().trim().max(200).optional(),
        sparse: sparsePaths.optional(),   // this group only; default: what the AI's folder says
      })).optional(),
      effort: z.string().optional(),
      // The model the person picked, from their own computer's list. The Hub
      // records it as given; whether it can run is decided where it runs.
      model: z.object({
        id: z.string().min(1).max(200), model: z.string().max(200).default(''), runtime: z.string().min(1).max(200),
        provider: z.string().max(100).default(''), client: z.string().max(100).default(''),
        efforts: z.array(z.string().max(20)).max(20).default([]), defaultEffort: z.string().max(20).default(''),
      }).optional(),
    }).parse(req.body);
    const agent = store.getMyAgent(user.id, body.agentId);
    if (store.members(id).some(m => m.myAgentId === agent.id)) throw new HttpError(409, `${agent.name} 已经在这个群里了`);
    if (group.members.some(m => m.kind === 'agent' && m.name === agent.name)) throw new HttpError(409, `群里已经有叫 ${agent.name} 的成员`);
    const g8 = id.slice(0, 8);
    const fallbackBranch = group.featureBranch || `agentchat/${g8}/group`;
    const plan: MemberDirPlan[] = agent.dirs.map(d => {
      const want = body.dirs?.find(x => samePath(x.path, d.path));
      // A folder without git has no branches: it can only follow the main checkout.
      const mode = !d.isGitRepo ? 'follow' : want?.mode ?? 'branch';
      if (mode === 'follow') {
        const holder = store.followHolder(d.path, id, agent.nodeId);
        if (holder) throw new HttpError(409, `${d.path} 正被群「${holder.groupName}」直接修改。同一时间只能有一个群用主目录，请改用本群分支。`);
        // The main checkout is the person's own: it is never made sparse.
        return { ...d, mode, base: '', branch: '', sparse: [] };
      }
      return { ...d, mode, base: want?.base ?? '', branch: want?.branch || fallbackBranch, sparse: want?.sparse ?? d.sparse ?? [] };
    });
    // The role is looked up the way its turns will: the AI's own folders, then its owner's personal roles.
    const ownWs: Workspace = { id: `agent-${agent.id}`, name: group.name, createdAt: 0, dirs: agent.dirs.map(x => ({ path: x.path, isGitRepo: x.isGitRepo })) };
    // The page got the model from the AI's own computer. The Hub records what
    // it was given and does not check it; that computer says no when it runs.
    const d = library.resolve(agent.defId, ownWs, models, user.id, { lenientModel: true });
    if (!d) throw new HttpError(400, `找不到 ${agent.name} 的 AI 成员定义：${agent.defId}`);
    if (d.problems.length) throw new HttpError(400, `${d.name} 现在不能用：${d.problems.join('；')}`);
    const model = body.model as AgentModel | undefined ?? catalog.get(d.model ?? '');
    if (!model) throw new HttpError(400, `「${d.name}」的模型 ${d.model ?? '（没写）'} 不在请求里，这台 Hub 上也不认识。先在「我的 AI」里重新选一个模型`);
    const snapshot = {
      scope: d.scope, name: agent.name, description: d.description, access: d.access, avatar: agent.avatar || d.avatar,
      instructions: d.instructions, skills: d.skills, model: model.id, effort: d.effort, ...(d.scope === 'personal' ? { userId: user.id } : {}),
    };
    const msgs = store.addAgents(id, [{ model, effort: body.effort, def: { id: d.id, snapshot }, myAgentId: agent.id, dirs: plan }], actor);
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

  // An AI member definition (by id) as visible from a workspace, ready for store.addAgents.
  // userId: also look in that person's personal roles.
  const defPick = (defId: string, ws: Workspace | null, effort?: string, userId?: string, addedBy?: string) => {
    const d = library.resolve(defId, ws, models, userId);
    if (!d) throw new HttpError(400, `找不到 AI 成员定义：${defId}`);
    if (d.problems.length || !d.model) throw new HttpError(400, `${d.name} 现在不能用：${d.problems.join('；')}`);
    const model = catalog.get(d.model)!;
    return {
      model, effort,
      def: {
        id: d.id,
        snapshot: {
          scope: d.scope, name: d.name, description: d.description, access: d.access, avatar: d.avatar, instructions: d.instructions,
          skills: d.skills, model: model.id, effort: d.effort,
          ...(d.scope === 'personal' && userId ? { userId } : {}),
          ...(addedBy ? { addedBy } : {}),
        },
      },
    };
  };

  // ---- the owner of a collaboration group: optional, at most one ----
  // Anyone in the group may bring one in (a built-in role such as the captain,
  // or one of their personal roles) while there is none; its approvals then go
  // to them. They, or the app's creator, may take the role away again.
  app.post('/api/groups/:id/owner', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    if (store.getGroupMode(id) !== 'collab') throw new HttpError(400, '只有协作群可以这样设置群主');
    const body = z.object({ def: z.string().optional(), memberId: z.string().optional(), effort: z.string().optional() })
      .refine(b => !!b.def !== !!b.memberId, '选一个角色，或群里已有的一个 AI').parse(req.body);
    const current = store.owner(id);
    if (current) throw new HttpError(409, `群主已经是 ${current.name}，一个群只能有一个群主。先取消再设置`);
    const msgs: Message[] = [];
    let memberId = body.memberId;
    if (body.def) {
      const pick = defPick(body.def, null, body.effort, user.id, user.id);
      if (store.members(id).some(m => m.kind === 'agent' && m.name === pick.def.snapshot.name)) {
        throw new HttpError(409, `群里已经有叫 ${pick.def.snapshot.name} 的成员`);
      }
      const before = new Set(store.members(id).map(m => m.id));
      msgs.push(...store.addAgents(id, [pick], actor));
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

  // A single-person group works in a workspace (Hub creator only); any signed-in
  // member may start a collaboration group and becomes its group admin.
  app.post('/api/groups', async req => {
    const user = requireUser(req);
    const body = z.object({
      workspaceId: z.string().nullable().default(null), name: groupName, permission: tier.optional(),
      featureBranch: z.string().trim().max(200).optional(),
      // The group's owner from the start, e.g. the built-in captain; none = the first AI added later.
      owner: z.object({ def: z.string(), effort: z.string().optional() }).optional(),
      // Collaboration groups: start with the document skeleton, and the requirement if given.
      starterDocs: z.boolean().default(true),
      requirement: z.string().max(DOC_LIMITS.body).default(''),
    }).parse(req.body);
    if (body.workspaceId && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以在工作区里新建群聊；你可以新建协作群');
    }
    if (body.permission === 'bypass' && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    const ownerPick = body.owner ? defPick(body.owner.def, body.workspaceId ? store.getWorkspace(body.workspaceId) : null, body.owner.effort, user.id, user.id) : null;
    const id = store.createGroup({ workspaceId: body.workspaceId, name: body.name, permission: body.permission, featureBranch: body.featureBranch }, user);
    const msgs = store.listMessages(id, null, 1);
    if (!body.workspaceId && (body.starterDocs || body.requirement.trim())) {
      const docs = body.starterDocs ? starterDocs(body.requirement) : [{ path: REQUIREMENT_DOC, body: body.requirement }];
      for (const d of docs) store.writeDoc(id, d.path, d.body, body.starterDocs ? '骨架' : '建群时写的需求', user.name);
      msgs.push(store.systemNotice(id, `📄 ${user.name} 建好了资料：${docs.map(d => d.path).join('、')}。${body.requirement.trim() ? '需求已经写进 需求.md，' : ''}各方按这几份资料对齐，确认后再实现`, []));
    }
    if (ownerPick) {
      const me = store.memberForUser(id, user.id)!;
      msgs.push(...store.addAgents(id, [ownerPick], me));
      // A collaboration group names no owner by itself; this one was asked for.
      const picked = store.members(id).find(m => m.kind === 'agent');
      if (!store.owner(id) && picked) msgs.push(store.setOwner(id, picked.id, me, user.id));
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // Anyone in the group may rename it; owner agent and budget are the creator's call.
  app.patch('/api/groups/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const policy = z.enum(['allow', 'approve', 'deny']);
    const body = z.object({
      name: groupName.optional(),
      ownerId: z.string().optional(),
      budgetUsd: z.number().min(0).max(10_000).optional(),   // 0 = no limit
      turnBudgetUsd: z.number().min(0).max(10_000).optional(),
      permission: tier.optional(),
      ownerInvite: policy.optional(),
      ownerCreate: policy.optional(),
      listen: z.boolean().optional(),
      goal: z.string().trim().max(1000).optional(),   // any member may set it
      phase: z.number().int().min(0).max(COLLAB_PHASES.length).optional(),   // collaboration groups; any member, like the goal
    }).parse(req.body);
    const adminOnly = ['budgetUsd', 'turnBudgetUsd', 'permission', 'listen'] as const;
    const hubOwnerOnly = ['ownerId', 'ownerInvite', 'ownerCreate'] as const;
    if (hubOwnerOnly.some(k => body[k] !== undefined) && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以修改此项群设置');
    }
    if (adminOnly.some(k => body[k] !== undefined) && !isGroupAdmin(id, user)) {
      throw new HttpError(403, '只有群创建者或管理员可以修改预算和权限');
    }
    if (user.role !== 'owner' && body.permission === 'bypass') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    if (user.role !== 'owner' && body.budgetUsd === 0) {
      throw new HttpError(403, '只有创建者可以取消群预算上限');
    }
    const msgs = [];
    if (body.name !== undefined) msgs.push(store.renameGroup(id, body.name, actor));
    if (body.goal !== undefined) { const n = store.setGoal(id, body.goal, actor.name); if (n) msgs.push(n); }
    if (body.phase !== undefined) { const n = store.setPhase(id, body.phase, actor.name); if (n) msgs.push(n); }
    if (body.ownerId !== undefined) msgs.push(store.setOwner(id, body.ownerId, actor));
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
      // id: a model from the catalog; def: an AI member definition file (by id) in this group's workspace.
      agents: z.array(z.object({ id: z.string().optional(), def: z.string().optional(), effort: z.string().optional() })
        .refine(a => !!a.id !== !!a.def, '每个 AI 选模型或定义其中一个')).default([]),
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
    const groupWs = workspaceOf(store.getGroup(id, user.id));
    const picks = body.agents.map(a => {
      if (a.def) return defPick(a.def, groupWs, a.effort);
      const model = catalog.get(a.id!);
      if (!model) throw new HttpError(400, `未知模型：${a.id}`);
      const rt = catalogNow.runtimes.find(r => r.runtime === model.runtime);
      if (rt && !rt.available) throw new HttpError(400, `${a.id} 暂不可用：${rt.reason ?? ''}`);
      return { model, effort: a.effort };
    });
    const msgs = [...store.addHumans(id, users, actor), ...store.addAgents(id, picks, actor)];
    const group = store.getGroup(id, user.id);
    // New members may not have seen this workspace before.
    const workspace = group.workspaceId ? store.getWorkspace(group.workspaceId) : null;
    if (workspace) for (const u of users) hub.send(u.id, { type: 'workspace.upserted', workspace });
    hub.groupChanged(id, msgs);
    return { group };
  });

  app.patch('/api/groups/:id/members/:memberId', async req => {
    const user = requireOwner(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const { effort } = z.object({ effort: z.string() }).parse(req.body);
    const target = store.getMember(id, memberId);
    hub.groupChanged(id, [store.setEffort(id, memberId, effort, actor, catalog.get(target.def?.modelId ?? target.name))]);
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

  // Start an AI member's session over (creator): the next turn begins from the
  // recent chat and the task board. The group's history is the shared memory.
  app.post('/api/groups/:id/members/:memberId/reset', async req => {
    const user = requireOwner(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    if (store.getAgent(memberId).groupId !== id) throw new HttpError(404, 'AI 成员不存在');
    hub.groupChanged(id, [runner.resetSession(memberId, actor)]);
    return { group: store.getGroup(id, user.id) };
  });

  // Compact an AI member's session now (creator), with the runtime's own compaction.
  app.post('/api/groups/:id/members/:memberId/compact', async req => {
    const user = requireOwner(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    if (store.getAgent(memberId).groupId !== id) throw new HttpError(404, 'AI 成员不存在');
    await runner.compact(memberId, actor);
    return { group: store.getGroup(id, user.id) };
  });

  // Save a member the owner created into a definition file (creator).
  app.post('/api/groups/:id/members/:memberId/save', async req => {
    const user = requireOwner(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const b = z.object({ scope: z.enum(['project', 'workspace', 'global']), dir: z.string().nullable().optional(), fileId: z.string().regex(ID_RULE, '文件名只能用字母、数字、中文、- _ .'), overwrite: z.boolean().optional() }).parse(req.body);
    const agent = store.getAgent(memberId);
    if (agent.groupId !== id || !agent.snapshot || agent.snapshot.scope !== 'group') throw new HttpError(400, '只有群主创建、还没保存的成员需要保存');
    const group = store.getGroup(id, user.id);
    const ws = workspaceOf(group) ?? planWorkspace(group, memberId);
    if (!ws) throw new HttpError(400, '这个群还没有绑定目录，没法保存项目定义');
    const where = { scope: b.scope, workspaceId: ws.id, dir: b.dir ?? null };
    if (b.scope === 'project' && !ws.dirs.some(d => d.path === b.dir)) throw new HttpError(400, '项目目录不在这个工作区里');
    if (!b.overwrite && library.exists(where, ws, b.fileId)) throw new HttpError(409, `那里已经有 ${b.fileId}.md`);
    const s = agent.snapshot;
    library.write(where, ws, b.fileId, composeDef(null, { name: s.name, description: s.description, models: [s.model], effort: s.effort, skills: s.skills, access: s.access, avatar: s.avatar || agent.avatar }, s.instructions));
    store.linkDefinition(memberId, b.fileId, { ...s, scope: b.scope });
    hub.groupChanged(id, [store.systemNotice(id, `${actor.name} 把 ${s.name} 保存为${({ project: '项目', workspace: '工作区', global: '全局' })[b.scope]}定义 ${b.fileId}.md，之后按文件里的设定工作`)]);
    return { group: store.getGroup(id, user.id) };
  });

  app.get('/api/agent-models', async req => {
    requireUser(req);
    // Wait a little for a re-detection; the picker reloads the list each time it opens.
    await Promise.race([catalog.refreshIfStale(), new Promise(r => setTimeout(r, 8000))]);
    return catalog.snapshot();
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
    requireUser(req);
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

  // ---- shared documents ----
  // Every member reads and writes them. A person's write needs no consent: the
  // consent rule is for AIs. Taking a confirmed document away needs a creator.
  const docQuery = z.object({ path: z.string().min(1).max(400), rev: z.coerce.number().int().positive().optional() });
  app.get('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    const { path, rev } = docQuery.parse(req.query);
    const doc = rev ? store.docRev(id, path, rev) : store.getDoc(id, path);
    if (!doc) throw new HttpError(404, '没有这份资料或这个版本');
    return { doc, revs: store.docRevs(id, path) };
  });

  app.put('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path, body, note } = z.object({ path: z.string().min(1).max(400), body: z.string().max(DOC_LIMITS.body), note: z.string().max(300).default('') }).parse(req.body);
    const r = store.writeDoc(id, path, body, note, me.name);
    if (r.changed) runner.docChanged(id, r.doc, { name: me.name, agent: false }, r.created);
    return { doc: r.doc, group: store.getGroup(id, user.id) };
  });

  // A solo group becomes a collaboration group (creators only: it changes who may bring AIs in).
  app.post('/api/groups/:id/collab', async req => {
    const user = requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const body = z.object({ featureBranch: z.string().trim().max(200).default(''), starterDocs: z.boolean().default(true) }).parse(req.body ?? {});
    const group = store.getGroup(id, user.id);
    if (group.mode === 'collab') throw new HttpError(400, '这个群已经是协作群');
    if (group.members.some(m => m.state === 'busy')) throw new HttpError(409, '有 AI 正在工作，等它们这一轮结束再转');
    for (const d of store.getWorkspace(group.workspaceId!).dirs) {
      const holder = store.followHolder(d.path, id, null);
      if (holder) throw new HttpError(409, `${d.path} 正被群「${holder.groupName}」直接修改。先让那个群改用自己的分支，再转协作群。`);
    }
    const msgs = [store.convertToCollab(id, body.featureBranch, actor)];
    if (body.starterDocs && !store.listDocs(id).length) {
      const docs = starterDocs('');
      for (const d of docs) store.writeDoc(id, d.path, d.body, '骨架', user.name);
      msgs.push(store.systemNotice(id, `📄 ${user.name} 建好了资料：${docs.map(d => d.path).join('、')}。各方按这几份资料对齐，确认后再实现`, []));
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // A Feishu document, read on this computer with lark-cli, saved as a group document.
  app.get('/api/lark', async req => { requireUser(req); return { available: !!larkCli() }; });
  app.post('/api/groups/:id/doc/import', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { url, path } = z.object({
      url: z.string().trim().url().max(2000).refine(u => /^https:\/\//i.test(u), '只支持 https 链接'),
      path: z.string().trim().max(400).optional(),
    }).parse(req.body);
    let got: { title: string; body: string };
    try { got = await larkFetchDoc(url, homedir()); } catch (e) { throw new HttpError(502, (e as Error).message); }
    if (got.body.length > DOC_LIMITS.body) throw new HttpError(400, `这份飞书文档有 ${got.body.length} 字，超过了 ${DOC_LIMITS.body} 字的上限`);
    const fromTitle = got.title.replace(/[^\p{L}\p{N} _.\-]+/gu, ' ').trim().slice(0, 80);
    const target = path || (fromTitle ? `${fromTitle}.md` : REQUIREMENT_DOC);
    const r = store.writeDoc(id, target, got.body, `从飞书导入 ${url}`, me.name);
    if (r.changed) runner.docChanged(id, r.doc, { name: me.name, agent: false }, r.created);
    return { doc: r.doc, group: store.getGroup(id, user.id) };
  });

  app.post('/api/groups/:id/doc/confirm', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path, confirm } = z.object({ path: z.string().min(1).max(400), confirm: z.boolean() }).parse(req.body);
    const before = store.getDoc(id, path);
    if (!before) throw new HttpError(404, '没有这份资料');
    if (!confirm && before.confirmedBy && before.confirmedBy !== me.name && !isGroupAdmin(id, user)) {
      throw new HttpError(403, `这份资料是 ${before.confirmedBy} 确认的，只有他们或群管理员能取消`);
    }
    const doc = store.confirmDoc(id, path, confirm ? me.name : null);
    const n = store.systemNotice(id, confirm ? `📌 ${me.name} 确认了资料 ${doc.path}（v${doc.rev}）。之后 AI 要改它，得先问过人` : `${me.name} 取消了资料 ${doc.path} 的确认`, []);
    hub.groupChanged(id, [n]);
    return { doc, group: store.getGroup(id, user.id) };
  });

  app.delete('/api/groups/:id/doc', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const me = requireMember(id, user);
    const { path } = docQuery.parse(req.query);
    const doc = store.getDoc(id, path);
    if (!doc) throw new HttpError(404, '没有这份资料');
    if (doc.confirmedRev && !isGroupAdmin(id, user)) throw new HttpError(403, '已确认的资料只有群管理员能删除，可以先取消确认');
    store.deleteDoc(id, path);
    const n = store.systemNotice(id, `${me.name} 删除了资料 ${doc.path}`, []);
    hub.groupChanged(id, [n]);
    return { group: store.getGroup(id, user.id) };
  });

  // ---- worktrees: disk they take, and freeing it ----
  app.get('/api/groups/:id/worktrees/usage', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { usage: await runner.treeUsage(id) };
  });

  // The creator cleans anyone's; others only their own AIs'. Uncommitted
  // changes are committed onto the member's branch before its folder goes.
  app.post('/api/groups/:id/worktrees/clean', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const { memberIds } = z.object({ memberIds: z.array(z.string()).max(200).optional() }).parse(req.body ?? {});
    requireMember(id, user);
    const mine = (m: Member) => user.role === 'owner' || m.agentOwnerId === user.id;
    const agents = store.members(id).filter(m => m.kind === 'agent' && (!memberIds || memberIds.includes(m.id)));
    const allowed = agents.filter(mine).map(m => m.id);
    if (memberIds && allowed.length < agents.length) throw new HttpError(403, '只能清理你自己的 AI 的工作副本');
    if (!allowed.length) return { results: [] };
    const results = await runner.cleanTrees(id, allowed, user.name);
    hub.groupChanged(id);
    return { results };
  });

  // ---- the group's own branch, in each person's main checkout ----
  app.get('/api/groups/:id/branches', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { branches: await runner.groupBranches(id) };
  });

  // The main checkout is its owner's: only the person whose AI it is may switch
  // it or merge the group branch there.
  const branchName = z.string().trim().min(1).max(200).refine(safeBranch, '分支名不对');
  app.post('/api/groups/:id/branches/:op', async req => {
    const user = requireUser(req);
    const { id, op } = z.object({ id: z.string(), op: z.enum(['checkout', 'merge']) }).parse(req.params);
    const body = z.object({ memberId: z.string(), repo: z.string().min(1), to: branchName.optional(), into: branchName.optional() }).parse(req.body);
    const actor = requireMember(id, user);
    const m = store.members(id).find(x => x.id === body.memberId);
    if (!m) throw new HttpError(404, '没有这个成员');
    if (m.agentOwnerId !== user.id) throw new HttpError(403, `只有 ${m.name} 的主人能操作那台电脑上的主目录`);
    const info = (await runner.groupBranches(id)).find(b => b.memberId === m.id && samePath(b.repo, body.repo));
    if (!info) throw new HttpError(404, '这个目录不在本群分支上');
    const branchOp: BranchOp = op === 'checkout' ? { op, to: body.to ?? info.branch } : { op, into: body.into ?? info.into };
    if (branchOp.op === 'merge' && !branchOp.into) throw new HttpError(400, '没找到要合并到的分支，请选一个');
    const r = await runner.branchOp(id, m.id, info.repo, branchOp, user.name);
    if (r.ok && !/已经/.test(r.note)) {
      const where = `${repoName(info.repo)}`;
      const text = branchOp.op === 'checkout'
        ? `${actor.name} 把 ${where} 的主目录切到了 ${branchOp.to}`
        : `🔀 ${actor.name} 把本群分支 ${info.branch} 合并到了 ${where} 的 ${branchOp.into}${r.sha ? `（${r.sha.slice(0, 7)}）` : ''}`;
      hub.groupChanged(id, [store.systemNotice(id, text, [])]);
    }
    return { result: r, branches: await runner.groupBranches(id) };
  });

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

  // One file's changes in a merged turn (a "🔀" notice), for the diff view.
  // Only what the notice recorded: its repository (still one of the group's
  // dirs), its two commits, one of its files.
  app.get('/api/groups/:id/diff', async (req): Promise<FileDiff> => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const q = z.object({ message: z.coerce.number().int().positive(), file: z.string().min(1).max(4096) }).parse(req.query);
    requireMember(id, user);
    const merge = store.chatMessage(id, q.message)?.meta.merge;
    if (!merge) throw new HttpError(404, '这条消息没有合并记录');
    const file = merge.files.find(f => f.path === q.file);
    if (!file) throw new HttpError(404, '这次合并没有改这个文件');
    const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
    if (!sha.test(merge.base) || !sha.test(merge.tip)) throw new HttpError(400, '合并记录不完整');
    const g = store.getGroup(id, user.id);
    // Personal AIs keep their code private unless their owner enabled shareDiff.
    const author = g.members.find(m => m.id === merge.memberId);
    const myAgent = author?.myAgentId ? store.myAgentOf(author.myAgentId) : null;
    if (myAgent && myAgent.userId !== user.id && !myAgent.shareDiff) {
      throw new HttpError(403, `${author?.name ?? myAgent.name} 的主人没有开启「合并后把 diff 发到群里」，只有主人可以查看具体代码改动`);
    }
    // The repository must still be one this group's members work in (a
    // workspace dir, or one of a member's bound folders).
    const known = g.workspaceId
      ? store.getWorkspace(g.workspaceId).dirs.some(d => samePath(d.path, merge.repo))
      : g.members.some(m => m.kind === 'agent' && store.memberDirs(m.id).some(d => d.path === merge.repo || samePath(d.path, merge.repo)));
    if (!known) throw new HttpError(410, '这个目录已经不在本群成员的目录里了');
    if (file.binary) return { path: file.path, diff: '', binary: true, truncated: false };
    const d = await runner.fileDiff({ memberId: merge.memberId, repo: merge.repo, base: merge.base, tip: merge.tip, path: file.path, maxChars: DIFF_MAX_CHARS });
    if (!d) throw new HttpError(410, '找不到这次合并的提交，主目录的历史可能被改写过');
    return { path: file.path, ...d, binary: false };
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

  return { app, db, runner, catalog, share, nodes };
}
