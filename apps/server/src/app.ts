import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z, ZodError } from 'zod';
import { COLLAB_PHASES, DOC_LIMITS, FILE_LIMITS, FOLDER_COLORS, isReservedName, MAX_ROUNDS_LIMIT, memberDescription, NAME_RULE, type AgentModel, type Member, type MemberDirPlan, type Message, type PermissionTier, type User } from '@agentchat/shared';
import { safeBranch, samePath } from './git/worktree.ts';
import { openDb } from './db.ts';
import { Auth } from './auth.ts';
import { checkDir, HttpError, Store } from './store.ts';
import { Hub } from './hub.ts';
import type { AgentAdapter } from './agents/adapter.ts';
import { ClaudeCodeAdapter } from './agents/claude-code.ts';
import { AgentRunner } from './agents/runner.ts';
import { ModelCatalog } from './agents/catalog.ts';
import { createLocalOps, tagEditSchema } from './agents/local-ops.ts';
import { applyTagEdit, buildLocalTriage, FileModelPrefs, listenModelStateOf, nodeHomeDir, triageModelsFor, type ModelPrefsStore } from './agents/node-config.ts';
import { CodexAdapter } from './agents/codex.ts';
import { AcpAdapter, ACP_AGENTS } from './agents/acp.ts';
import { ApiAdapter } from './agents/api.ts';
import { GroupToolServer } from './agents/mcp-http.ts';
import { LanShare } from './share.ts';
import { Throttle } from './throttle.ts';
import { catalogLookup, composeDef, DefinitionLibrary, ID_RULE, type LibraryOpts, type ModelLookup } from './agents/library.ts';
import type { TagOverrides } from './agents/model-meta.ts';
import type { Triage } from './agents/triage.ts';
import { registerAuthRoutes } from './auth-routes.ts';
import { registerDefRoutes } from './defs-routes.ts';
import { registerDocRoutes } from './doc-routes.ts';
import { registerFileRoutes, removeGroupFileStorage } from './file-routes.ts';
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
  // Per-machine local preferences (~/.agentchat/model-tags.json & listen-model.json)
  // shared across local Hub and remote-Hub node daemon. Isolated in SQLite for
  // `:memory:` tests unless an explicit globalDefsDir is provided.
  const useFilePrefs = opts.dbFile !== ':memory:' || !!opts.globalDefsDir;
  const prefsDir = opts.globalDefsDir ?? nodeHomeDir();
  const prefs: ModelPrefsStore = useFilePrefs
    ? new FileModelPrefs(prefsDir, {
        getTags: () => auth.getSetting('model_tags'),
        getListen: () => auth.getSetting('listen_model'),
      })
    : {
        getTagOverrides: () => { try { return JSON.parse(auth.getSetting('model_tags') ?? '{}') as TagOverrides; } catch { return {}; } },
        setTagOverrides: next => auth.setSetting('model_tags', JSON.stringify(next)),
        getListenModel: () => auth.getSetting('listen_model') ?? '',
        setListenModel: value => auth.setSetting('listen_model', value),
      };
  const apiConfigFiles = useFilePrefs
    ? [join(prefsDir, 'api-models.json'), join(dataDir, 'api-models.json')]
    : [join(dataDir, 'api-models.json')];
  const catalog = new ModelCatalog({
    detect: opts.detectRuntimes ?? !opts.adapters,
    apiConfigFiles,
    extra: opts.extraModels,
    overrides: () => prefs.getTagOverrides(),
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
  const listenModelState = () => listenModelStateOf(catalog, adapters, prefs.getListenModel());
  const localOps = createLocalOps({
    catalog,
    adapters,
    prefs,
    dataDir,
    themes,
    probe: opts.detectRuntimes ?? !opts.adapters,
    extraClaudeDirs: () => [...new Set(store.allGroupIds().flatMap(gid => groupProjectDirs(gid)))].slice(0, 50),
  });
  const userDataDir = process.env.AGENTCHAT_USER_DATA ? resolve(process.env.AGENTCHAT_USER_DATA) : null;
  const protectedPaths = [
    ...(opts.dbFile === ':memory:' ? [] : ['', '-wal', '-shm', '-journal'].map(s => resolve(opts.dbFile) + s)),
    join(dataDir, 'api-sessions'),
    join(dataDir, 'group-files-store'),
    join(dataDir, 'updates'),
    join(dataDir, 'updater.json'),
    join(dataDir, 'nodes'),
    join(dataDir, 'spaces.json'),
    ...(userDataDir ? [
      join(userDataDir, 'updates'),
      join(userDataDir, 'updater.json'),
      join(userDataDir, 'nodes'),
      join(userDataDir, 'spaces.json'),
    ] : []),
  ];
  // AIs run on this computer, or on their owner's (a paired node).
  const nodes = new NodeRegistry(store, dataDir);
  // Listening triage runs on whichever node hosts the group's owner AI:
  //   - owner on a remote node → forwarded via `triage.run` RPC (uses that node's model & login)
  //   - owner on this Hub     → runs locally with this machine's listen-model preference
  const triage = (owner: Member): Triage | null => {
    const ownerNodeId = store.nodeOfMember(owner.id);
    if (ownerNodeId) {
      if (opts.triage !== undefined) return opts.triage;
      return (input, signal) => nodes.runTriage(ownerNodeId, input, signal);
    }
    if (opts.triage !== undefined || opts.adapters) return opts.triage ?? null;
    return buildLocalTriage(catalog, adapters, prefs.getListenModel());
  };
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
  nodes.onModelsChange = nodeId => {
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
      reply.header('cache-control', 'no-cache');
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
  // Merge & deduplicate local project dirs for resolving `[项目]` defs on Hub:
  // explicit card dirs → peer/group dirs → owner's recent_dirs (matches GET /api/defs).
  const localProjectDirs = (user: User, nodeId: string | null, ...lists: string[][]): string[] => {
    if (nodeId || user.role !== 'owner') return [];
    const out: string[] = [];
    const push = (p: string) => {
      if (p && existsSync(p) && !out.some(x => samePath(x, p))) out.push(p);
    };
    for (const list of lists) for (const p of list) push(p);
    for (const r of store.listRecentDirs(user.id)) push(r.path);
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
      throw new HttpError(403, '只有创建者可以给本机 AI 绑定服务器目录；请先在「我的电脑」配对你的电脑节点');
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
  registerAuthRoutes(app, {
    auth, hub, share, throttle, cookieName: COOKIE, serverId, localIp: local, checkThrottle, setSession, requireUser, requireOwner,
    onUserProfileChanged: userId => {
      for (const gid of store.groupIdsForUser(userId)) hub.groupChanged(gid);
    },
  });

  // ---- AI member definitions ----
  registerDefRoutes(app, { store, library, models, nodes, requireUser });

  // ---- themes ----
  registerThemeRoutes(app, { auth, themes, requireUser, requireOwner });

  // ---- per-user personal group folders (independent sidebar organization) ----
  const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  const folderColor = z.enum(FOLDER_COLORS).nullable().optional();
  const folderIcon = z.string().trim().max(16)
    .refine(s => !/[\x00-\x1f\x7f]/.test(s), '图标不能包含控制字符')
    .refine(s => [...graphemeSegmenter.segment(s)].length <= 2, '图标最多 2 个字符或 Emoji')
    .transform(s => s || null)
    .nullable().optional();

  app.get('/api/folders', async req => ({ folders: store.listFolders(requireUser(req).id) }));

  app.post('/api/folders', async req => {
    const user = requireUser(req);
    const { name: folderName, color, icon } = z.object({ name: groupName, color: folderColor, icon: folderIcon }).parse(req.body);
    const folder = store.createFolder(user.id, folderName, { color: color ?? null, icon: icon ?? null });
    hub.send(user.id, { type: 'folder.upserted', folder });
    return { folder };
  });

  app.patch('/api/folders/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const patch = z.object({
      name: groupName.optional(),
      sortOrder: z.number().int().min(0).max(10_000).optional(),
      color: folderColor,
      icon: folderIcon,
    }).parse(req.body);
    const folder = store.updateFolder(user.id, id, patch);
    hub.send(user.id, { type: 'folder.upserted', folder });
    return { folder };
  });

  app.delete('/api/folders/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    store.deleteFolder(user.id, id);
    hub.send(user.id, { type: 'folder.deleted', folderId: id });
    return { ok: true };
  });

  // ---- recent directories (scoped per computer node, '' = local Hub) ----
  app.get('/api/recent-dirs', async req => {
    const user = requireUser(req);
    const { nodeId } = z.object({ nodeId: z.string().optional() }).parse(req.query);
    if (nodeId) store.getNode(user.id, nodeId);
    return { dirs: store.listRecentDirs(user.id, nodeId ?? '') };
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
      const fileErrs = d.fileProblems ?? [];
      if (fileErrs.length) throw new HttpError(400, `${d.name} 的定义文件有问题：${fileErrs.join('；')}`);
      if (!pickOpts.nodeId && !catalog.get(pickOpts.modelId)) await catalog.refreshIfStale();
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
            ...(d.scope === 'project' && d.dir ? { dir: d.dir } : {}),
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
          ...(d.scope === 'project' && d.dir ? { dir: d.dir } : {}),
          ...(d.scope === 'personal' ? { userId: user.id } : {}),
          addedBy: user.id,
        },
      },
    };
  };

  // Resolve which computer runs an AI brought in by `user`:
  //   - Explicit nodeId → verify ownership and that the node is online (404/409).
  //   - Omitted by non-owner → auto-bind to their online paired node (409 if all paired nodes offline).
  //     When `requireNodeForMember` is true, non-owners with 0 paired nodes are rejected (403)
  //     so regular members cannot spawn general-purpose Hub-hosted AIs.
  const resolveTargetNodeId = (user: User, explicit: string | null | undefined, requireNodeForMember = false): string | null => {
    if (explicit) {
      store.getNode(user.id, explicit);
      if (!nodes.get(explicit)) throw new HttpError(409, '所选电脑节点当前不在线，请先启动你的桌面客户端后再试');
      return explicit;
    }
    if (user.role !== 'owner') {
      const list = store.listNodes(user.id);
      if (list.length > 0) {
        const online = nodes.onlineForUser(user.id);
        if (!online) throw new HttpError(409, `「${list[0]!.name}」当前不在线，请先启动你的桌面客户端后再试`);
        return online.nodeId;
      }
      if (requireNodeForMember) {
        throw new HttpError(403, '只有创建者可以添加服务器本机 AI；请先在「我的电脑」配对你的电脑后再拉 AI 进群');
      }
    }
    return null;
  };

  // Effective guardrails for a newly added AI member: inherits the computer
  // node's defaults when running on a node, overridable per join.
  // On a remote node, ceiling is never null (unbounded), so null falls back to node default.
  const resolveGuardrails = (
    nodeId: string | null,
    over: { ceiling?: PermissionTier | null; shareDiff?: boolean; groupBudgetUsd?: number },
  ) => {
    const node = nodeId ? store.nodeById(nodeId) : null;
    return {
      ceiling: over.ceiling != null ? over.ceiling : (node ? node.ceiling : null),
      shareDiff: over.shareDiff !== undefined ? over.shareDiff : (node ? node.shareDiff : true),
      groupBudgetUsd: over.groupBudgetUsd !== undefined ? over.groupBudgetUsd : (node ? node.groupBudgetUsd : 0),
    };
  };

  const humanInputItem = z.object({
    userId: z.string().min(1),
    name: name.optional(),
    description: z.string().trim().max(200).nullable().optional(),
  });

  const agentInputItem = z.object({
    id: z.string().optional(),
    def: z.string().optional(),
    name: name.optional(),
    description: z.string().trim().max(500).optional(),
    modelId: z.string().optional(),
    effort: z.string().optional(),
    dirs: z.array(dirInputItem).max(20).optional(),
    nodeId: z.string().nullable().optional(),
    ceiling: tier.nullable().optional(),
    shareDiff: z.boolean().optional(),
    groupBudgetUsd: z.number().min(0).max(10_000).optional(),
  }).refine(a => !!a.id !== !!a.def, '每个 AI 选模型或定义其中一个');

  // Resolve a bare model id against either a remote node's catalog or the Hub's catalog.
  const resolveBareModel = async (modelId: string, nodeId: string | null): Promise<AgentModel> => {
    if (nodeId) {
      const nodeCat = await nodes.ensureModels(nodeId);
      const model = nodeCat?.models.find(m => m.id === modelId);
      if (!model) throw new HttpError(400, `这台电脑上没有模型：${modelId}`);
      const rt = nodeCat?.runtimes.find(r => r.runtime === model.runtime);
      if (rt && !rt.available) throw new HttpError(400, `${modelId} 暂不可用：${rt.reason ?? ''}`);
      return model;
    }
    if (!catalog.get(modelId)) await catalog.refreshIfStale();
    const model = catalog.get(modelId);
    if (!model) throw new HttpError(400, `未知模型：${modelId}`);
    const rt = catalog.snapshot().runtimes.find(r => r.runtime === model.runtime);
    if (rt && !rt.available) throw new HttpError(400, `${modelId} 暂不可用：${rt.reason ?? ''}`);
    return model;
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
      name: name.optional(),
      description: z.string().trim().max(500).optional(),
      modelId: z.string().optional(),
      effort: z.string().optional(),
      dirs: z.array(dirInputItem).max(20).optional(),
      nodeId: z.string().nullable().optional(),
      ceiling: tier.nullable().optional(),
      shareDiff: z.boolean().optional(),
      groupBudgetUsd: z.number().min(0).max(10_000).optional(),
    }).refine(b => !!b.def !== !!b.memberId, '选一个角色，或群里已有的一个 AI').parse(req.body);
    const current = store.owner(id);
    if (current) throw new HttpError(409, `群主已经是 ${current.name}，一个群只能有一个群主。先取消再设置`);
    const msgs: Message[] = [];
    let memberId = body.memberId;
    if (body.def) {
      const nodeId = resolveTargetNodeId(user, body.nodeId, false);
      const fallbackBranch = group.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
      const dirs = await resolveMemberDirs(user, nodeId, body.dirs ?? [], fallbackBranch);
      const projDirs = localProjectDirs(user, nodeId, dirs.map(d => d.path), groupProjectDirs(id));
      const pick = await defPick(body.def, projDirs, user, { effort: body.effort, modelId: body.modelId, nodeId });
      const displayName = body.name ?? pick.def.snapshot.name;
      if (store.members(id).some(m => m.name === displayName)) {
        throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
      }
      const guard = resolveGuardrails(nodeId, body);
      const before = new Set(store.members(id).map(m => m.id));
      msgs.push(...store.addAgents(id, [{ ...pick, name: displayName, ...(body.description !== undefined ? { description: body.description } : {}), nodeId, addedBy: user.id, dirs, ...guard }], actor));
      memberId = store.members(id).find(m => !before.has(m.id) && m.kind === 'agent')!.id;
    } else {
      const m = store.getMember(id, memberId!);
      // An AI someone else brought in becomes the owner only with its owner's say.
      if (m.agentOwnerId && m.agentOwnerId !== user.id) throw new HttpError(403, `${m.name} 属于别人，只有它的主人可以把它设为群主`);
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
      // Optional initial owner AI (e.g. captain or any role), with optional working dirs, model override, and guardrails.
      owner: z.object({
        def: z.string(),
        name: name.optional(),
        description: z.string().trim().max(500).optional(),
        modelId: z.string().optional(),
        effort: z.string().optional(),
        dirs: z.array(dirInputItem).max(20).optional(),
        nodeId: z.string().nullable().optional(),
        ceiling: tier.nullable().optional(),
        shareDiff: z.boolean().optional(),
        groupBudgetUsd: z.number().min(0).max(10_000).optional(),
      }).optional(),
      // Optional initial AI(s) (runs on Hub for owner, or on caller's online node).
      agents: z.array(agentInputItem).max(20).optional(),
      // Optional index into `agents` designating the initial group owner (supports both roles and bare models).
      ownerIndex: z.number().int().min(0).optional(),
      // Optional initial human colleagues to invite at creation time (`humans` supports per-group nickname & description).
      userIds: z.array(z.string()).max(50).optional(),
      humans: z.array(humanInputItem).max(50).optional(),
      creatorName: name.optional(),
      creatorDescription: z.string().trim().max(200).nullable().optional(),
      starterDocs: z.boolean().default(false),
      requirement: z.string().max(DOC_LIMITS.body).default(''),
    }).parse(req.body);
    if (body.owner && body.ownerIndex !== undefined) {
      throw new HttpError(400, '不能同时指定 owner 和 ownerIndex');
    }
    if (body.ownerIndex !== undefined && (!body.agents || body.ownerIndex >= body.agents.length)) {
      throw new HttpError(400, '群主序号超出待加入 AI 列表范围');
    }
    if (body.folderId) {
      store.getFolder(user.id, body.folderId);
    }
    if (body.permission === 'bypass' && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    if (body.featureBranch && !safeBranch(body.featureBranch)) {
      throw new HttpError(400, `分支名不对：${body.featureBranch}`);
    }

    const creatorDisplayName = body.creatorName ?? user.name;
    const plannedNames = new Set<string>([creatorDisplayName]);
    const seenUserIds = new Set<string>([user.id]);
    const invitedUsers: { id: string; name: string; description?: string | null; userDescription?: string }[] = [];
    const humanSpecs: { userId: string; name?: string; description?: string | null }[] = [
      ...(body.humans ?? []),
      ...(body.userIds ?? []).map(userId => ({ userId })),
    ];
    for (const h of humanSpecs) {
      if (seenUserIds.has(h.userId)) continue;
      seenUserIds.add(h.userId);
      const u = auth.getUser(h.userId);
      if (!u) throw new HttpError(400, '用户不存在');
      if (u.disabled) throw new HttpError(400, `${u.name} 的账号已停用`);
      const displayName = h.name ?? u.name;
      if (plannedNames.has(displayName)) throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
      plannedNames.add(displayName);
      invitedUsers.push({ id: u.id, name: displayName, ...(h.description !== undefined ? { description: h.description } : {}), userDescription: u.description ?? '' });
    }

    const validateEffort = (model: AgentModel, effort?: string, defEffort?: string) => {
      if (!model.efforts.length) return;
      const eff = effort || defEffort || model.defaultEffort;
      if (!model.efforts.includes(eff)) throw new HttpError(400, `${model.id} 不支持 effort ${eff}`);
    };

    const tempBranch = body.featureBranch?.trim() || 'agentchat/group';
    const ownerNodeId = body.owner ? resolveTargetNodeId(user, body.owner.nodeId, false) : null;
    const ownerDirs = body.owner ? await resolveMemberDirs(user, ownerNodeId, body.owner.dirs ?? [], tempBranch) : [];
    const ownerGuard = body.owner ? resolveGuardrails(ownerNodeId, body.owner) : null;

    const resolvedAgents: { a: z.infer<typeof agentInputItem>; nodeId: string | null; dirs: MemberDirPlan[]; guard: ReturnType<typeof resolveGuardrails> }[] = [];
    for (const a of body.agents ?? []) {
      const nodeId = resolveTargetNodeId(user, a.nodeId, true);
      const dirs = await resolveMemberDirs(user, nodeId, a.dirs ?? [], tempBranch);
      const guard = resolveGuardrails(nodeId, a);
      resolvedAgents.push({ a, nodeId, dirs, guard });
    }
    const batchLocalDirs = [
      ...(ownerNodeId ? [] : ownerDirs.map(d => d.path)),
      ...resolvedAgents.flatMap(r => (r.nodeId ? [] : r.dirs.map(d => d.path))),
    ];

    const ownerPick = body.owner
      ? await defPick(
          body.owner.def,
          localProjectDirs(user, ownerNodeId, ownerDirs.map(d => d.path), batchLocalDirs),
          user,
          { effort: body.owner.effort, modelId: body.owner.modelId, nodeId: ownerNodeId },
        )
      : null;

    if (ownerPick) {
      validateEffort(ownerPick.model, ownerPick.effort, ownerPick.def.snapshot.effort);
      const ownerDisplayName = body.owner?.name ?? ownerPick.def.snapshot.name;
      if (plannedNames.has(ownerDisplayName)) throw new HttpError(409, `群里已经有叫 ${ownerDisplayName} 的成员`);
      plannedNames.add(ownerDisplayName);
    }

    const agentPlans: { pick: { model: AgentModel; name: string; description?: string; effort?: string; def?: { id: string; snapshot: Awaited<ReturnType<typeof defPick>>['def']['snapshot'] } }; nodeId: string | null; dirs: MemberDirPlan[]; guard: ReturnType<typeof resolveGuardrails> }[] = [];
    for (const { a, nodeId, dirs, guard } of resolvedAgents) {
      if (a.def) {
        const projDirs = localProjectDirs(user, nodeId, dirs.map(d => d.path), batchLocalDirs);
        const picked = await defPick(a.def, projDirs, user, { effort: a.effort, modelId: a.modelId, nodeId });
        validateEffort(picked.model, picked.effort, picked.def.snapshot.effort);
        const displayName = a.name ?? picked.def.snapshot.name;
        if (plannedNames.has(displayName)) throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
        plannedNames.add(displayName);
        agentPlans.push({ pick: { ...picked, name: displayName, ...(a.description !== undefined ? { description: a.description } : {}) }, nodeId, dirs, guard });
      } else {
        const model = await resolveBareModel(a.id!, nodeId);
        validateEffort(model, a.effort);
        const displayName = a.name ?? model.id;
        if (plannedNames.has(displayName)) throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
        plannedNames.add(displayName);
        agentPlans.push({ pick: { model, name: displayName, ...(a.description !== undefined ? { description: a.description } : {}), effort: a.effort }, nodeId, dirs, guard });
      }
    }

    const id = store.createGroup({
      folderId: body.folderId, name: body.name, permission: body.permission, collabFlow: body.collabFlow, featureBranch: body.featureBranch,
    }, {
      id: user.id, name: user.name, displayName: creatorDisplayName,
      ...(body.creatorDescription !== undefined ? { description: body.creatorDescription } : {}),
      userDescription: user.description ?? '',
    });
    const realFallbackBranch = body.featureBranch?.trim() || `agentchat/${id.slice(0, 8)}/group`;
    const fixBranch = (ds: MemberDirPlan[]) => ds.map(d => (d.mode === 'branch' && !body.featureBranch?.trim() && d.branch === tempBranch ? { ...d, branch: realFallbackBranch } : d));

    const msgs = store.listMessages(id, null, 1);
    const me = store.memberForUser(id, user.id)!;
    if (body.starterDocs || body.requirement.trim()) {
      const docs = body.starterDocs ? starterDocs(body.requirement) : [{ path: REQUIREMENT_DOC, body: body.requirement }];
      for (const d of docs) store.writeDoc(id, d.path, d.body, body.starterDocs ? '骨架' : '建群时写的需求', me.name);
      msgs.push(store.systemNotice(id, `📄 ${me.name} 建好了资料：${docs.map(d => d.path).join('、')}。${body.requirement.trim() ? '需求已经写进 需求.md，' : ''}各方按资料对齐推进`, []));
    }
    if (invitedUsers.length) {
      msgs.push(...store.addHumans(id, invitedUsers, me));
    }
    if (ownerPick && ownerGuard) {
      msgs.push(...store.addAgents(id, [{ ...ownerPick, ...(body.owner?.name ? { name: body.owner.name } : {}), ...(body.owner?.description !== undefined ? { description: body.owner.description } : {}), nodeId: ownerNodeId, addedBy: user.id, dirs: fixBranch(ownerDirs), ...ownerGuard }], me));
      const picked = store.members(id).find(m => m.kind === 'agent');
      if (picked) msgs.push(store.setOwner(id, picked.id, me, user.id));
    }
    if (agentPlans.length) {
      const beforeAgents = new Set(store.members(id).map(m => m.id));
      msgs.push(...store.addAgents(id, agentPlans.map(p => ({ ...p.pick, nodeId: p.nodeId, addedBy: user.id, dirs: fixBranch(p.dirs), ...p.guard })), me));
      if (body.ownerIndex !== undefined) {
        const ownerName = agentPlans[body.ownerIndex]!.pick.name;
        const picked = store.members(id).find(m => !beforeAgents.has(m.id) && m.kind === 'agent' && m.name === ownerName);
        if (picked) msgs.push(store.setOwner(id, picked.id, me, user.id));
      }
    }
    hub.groupChanged(id, msgs);
    return { group: store.getGroup(id, user.id) };
  });

  // Global default group limits (group budget, per-turn cap, autonomous rounds).
  // Any signed-in user may view them; only the Hub creator may change them.
  app.get('/api/settings/group-limits', async req => {
    requireUser(req);
    return { limits: store.getGroupLimits() };
  });

  app.patch('/api/settings/group-limits', async req => {
    requireOwner(req);
    const body = z.object({
      budgetUsd: z.number().min(0).max(10_000).optional(),
      turnBudgetUsd: z.number().min(0).max(10_000).optional(),
      maxRounds: z.number().int().min(0).max(MAX_ROUNDS_LIMIT).optional(),
    }).refine(b => Object.values(b).some(v => v !== undefined), '至少修改一项').parse(req.body);
    const { limits, affectedGroupIds } = store.setGroupLimits(body);
    hub.broadcast({ type: 'group-limits.updated', limits });
    for (const gid of affectedGroupIds) {
      runner.budgetChanged(gid);
      runner.roundsChanged(gid);
      hub.groupChanged(gid);
    }
    return { limits };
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
      budgetUsd: z.number().min(0).max(10_000).nullable().optional(),   // 0 = no limit, null = follow global default
      turnBudgetUsd: z.number().min(0).max(10_000).nullable().optional(),
      maxRounds: z.number().int().min(0).max(MAX_ROUNDS_LIMIT).nullable().optional(), // 0 = no limit, null = follow global default
      permission: tier.optional(),
      ownerInvite: policy.optional(),
      ownerCreate: policy.optional(),
      listen: z.boolean().optional(),
      goal: z.string().trim().max(1000).optional(),   // any member may set it
      phase: z.number().int().min(0).max(COLLAB_PHASES.length).optional(),
    }).parse(req.body);
    const adminOnly = ['budgetUsd', 'turnBudgetUsd', 'maxRounds', 'permission', 'listen', 'collabFlow', 'featureBranch'] as const;
    const hubOwnerOnly = ['ownerId', 'ownerInvite', 'ownerCreate'] as const;
    if (hubOwnerOnly.some(k => body[k] !== undefined) && user.role !== 'owner') {
      throw new HttpError(403, '只有创建者可以修改此项群设置');
    }
    if (adminOnly.some(k => body[k] !== undefined) && !isGroupAdmin(id, user)) {
      throw new HttpError(403, '只有群创建者或管理员可以修改群设置、预算和权限');
    }
    if (user.role !== 'owner' && body.permission === 'bypass') {
      throw new HttpError(403, '只有创建者可以开启「全部放行」');
    }
    const globalDefaults = (body.budgetUsd === null || body.maxRounds === null) ? store.getGroupLimits() : null;
    const effBudget = body.budgetUsd === null ? globalDefaults!.budgetUsd : body.budgetUsd;
    const effRounds = body.maxRounds === null ? globalDefaults!.maxRounds : body.maxRounds;
    if (user.role !== 'owner' && effBudget === 0) {
      throw new HttpError(403, '只有创建者可以取消群预算上限');
    }
    if (user.role !== 'owner' && effRounds === 0) {
      throw new HttpError(403, '只有创建者可以取消自主轮次上限');
    }
    if (body.featureBranch && !safeBranch(body.featureBranch)) {
      throw new HttpError(400, `分支名不对：${body.featureBranch}`);
    }
    const msgs = [];
    const sharedChanged = Object.keys(body).some(k => k !== 'folderId' && body[k as keyof typeof body] !== undefined);
    if (body.name !== undefined) msgs.push(store.renameGroup(id, body.name, actor));
    if (body.folderId !== undefined) {
      store.setGroupFolder(user.id, id, body.folderId);
    }
    if (body.collabFlow !== undefined && body.collabFlow !== store.getGroup(id, user.id).collabFlow) {
      msgs.push(store.setCollabFlow(id, body.collabFlow, actor));
    }
    if (body.featureBranch !== undefined) msgs.push(store.setFeatureBranch(id, body.featureBranch, actor));
    if (body.goal !== undefined) { const n = store.setGoal(id, body.goal, actor.name); if (n) msgs.push(n); }
    if (body.phase !== undefined) { const n = store.setPhase(id, body.phase, actor.name); if (n) msgs.push(n); }
    if (body.ownerId !== undefined) {
      const target = store.getMember(id, body.ownerId);
      if (target.agentOwnerId && target.agentOwnerId !== user.id) throw new HttpError(403, `${target.name} 属于别人，只有它的主人可以把它设为群主`);
      msgs.push(store.setOwner(id, body.ownerId, actor));
    }
    if (body.budgetUsd !== undefined) { const n = store.setBudget(id, body.budgetUsd, actor); if (n) msgs.push(n); runner.budgetChanged(id); }
    if (body.turnBudgetUsd !== undefined) store.setTurnBudget(id, body.turnBudgetUsd);
    if (body.maxRounds !== undefined) { const n = store.setMaxRounds(id, body.maxRounds, actor); if (n) msgs.push(n); runner.roundsChanged(id); }
    msgs.push(...store.setOwnerPowers(id, body, actor));
    if (body.permission !== undefined && body.permission !== store.permission(id)) {
      msgs.push(store.setPermission(id, body.permission, actor));
      hub.groupChanged(id, msgs.splice(0));
      runner.permissionChanged(id, body.permission, actor.name);
    }
    if (sharedChanged) hub.groupChanged(id, msgs);
    else if (body.folderId !== undefined) hub.send(user.id, { type: 'group.upserted', group: store.getGroup(id, user.id) });
    return { group: store.getGroup(id, user.id) };
  });

  // Unified "add members" endpoint:
  //   - Any group member can pull their own AIs in (Hub owner locally or on a node;
  //     regular members on their paired online node — never onto Hub host).
  //   - Inviting human colleagues (`userIds`) requires group admin.
  app.post('/api/groups/:id/members', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const body = z.object({
      userIds: z.array(z.string()).default([]),
      humans: z.array(humanInputItem).max(50).default([]),
      agents: z.array(agentInputItem).default([]),
    }).refine(b => b.userIds.length + b.humans.length + b.agents.length > 0, '至少选择一个成员').parse(req.body);
    if ((body.userIds.length + body.humans.length) > 0 && !isGroupAdmin(id, user)) {
      throw new HttpError(403, '只有群创建者或管理员可以邀请同事进群');
    }
    const gCur = store.getGroup(id, user.id);
    const seenInviteIds = new Set<string>();
    const existingNames = new Set(gCur.members.map(m => m.name));
    const users: { id: string; name: string; description?: string | null; userDescription?: string }[] = [];
    const humanSpecs: { userId: string; name?: string; description?: string | null }[] = [
      ...body.humans,
      ...body.userIds.map(userId => ({ userId })),
    ];
    for (const h of humanSpecs) {
      if (seenInviteIds.has(h.userId)) continue;
      seenInviteIds.add(h.userId);
      const u = auth.getUser(h.userId);
      if (!u) throw new HttpError(400, '用户不存在');
      if (u.disabled) throw new HttpError(400, `${u.name} 的账号已停用`);
      if (gCur.members.some(m => m.userId === u.id)) continue;
      const displayName = h.name ?? u.name;
      if (existingNames.has(displayName)) {
        throw new HttpError(409, `群里已经有叫 ${displayName} 的成员，请先移出或改名后再邀请`);
      }
      existingNames.add(displayName);
      users.push({ id: u.id, name: displayName, ...(h.description !== undefined ? { description: h.description } : {}), userDescription: u.description ?? '' });
    }
    const fallbackBranch = gCur.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
    const baseProjDirs = groupProjectDirs(id);
    const resolvedAgents: { a: z.infer<typeof agentInputItem>; nodeId: string | null; dirs: MemberDirPlan[]; guard: ReturnType<typeof resolveGuardrails> }[] = [];
    for (const a of body.agents) {
      const nodeId = resolveTargetNodeId(user, a.nodeId, true);
      const dirs = await resolveMemberDirs(user, nodeId, a.dirs ?? [], fallbackBranch);
      const guard = resolveGuardrails(nodeId, a);
      resolvedAgents.push({ a, nodeId, dirs, guard });
    }
    const batchLocalDirs = resolvedAgents.flatMap(r => (r.nodeId ? [] : r.dirs.map(d => d.path)));
    const picks = [];
    for (const { a, nodeId, dirs, guard } of resolvedAgents) {
      if (a.def) {
        const projDirs = localProjectDirs(user, nodeId, dirs.map(d => d.path), batchLocalDirs, baseProjDirs);
        const picked = await defPick(a.def, projDirs, user, { effort: a.effort, modelId: a.modelId, nodeId });
        const displayName = a.name ?? picked.def.snapshot.name;
        if (existingNames.has(displayName)) throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
        existingNames.add(displayName);
        picks.push({ ...picked, name: displayName, ...(a.description !== undefined ? { description: a.description } : {}), nodeId, addedBy: user.id, dirs, ...guard });
      } else {
        const model = await resolveBareModel(a.id!, nodeId);
        const displayName = a.name ?? model.id;
        if (existingNames.has(displayName)) throw new HttpError(409, `群里已经有叫 ${displayName} 的成员`);
        existingNames.add(displayName);
        picks.push({ model, name: displayName, ...(a.description !== undefined ? { description: a.description } : {}), effort: a.effort, nodeId, addedBy: user.id, dirs, ...guard });
      }
    }
    const before = new Set(store.members(id).map(m => m.id));
    const msgs = [...store.addHumans(id, users, actor), ...store.addAgents(id, picks, actor)];
    const memberIds = store.members(id).filter(m => !before.has(m.id) && m.kind === 'agent').map(m => m.id);
    const group = store.getGroup(id, user.id);
    hub.groupChanged(id, msgs);
    return { group, memberIds };
  });

  app.patch('/api/groups/:id/members/:memberId', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const body = z.object({
      name: name.optional(),
      description: z.string().trim().max(500).nullable().optional(),
      effort: z.string().optional(),
      dirs: z.array(dirInputItem).max(20).optional(),
      ceiling: tier.nullable().optional(),
      shareDiff: z.boolean().optional(),
      groupBudgetUsd: z.number().min(0).max(10_000).optional(),
    }).refine(b => Object.values(b).some(v => v !== undefined), '至少修改一项').parse(req.body);
    const target = store.getMember(id, memberId);
    if (target.kind === 'human') {
      const hasAiField = body.effort !== undefined || body.dirs !== undefined
        || body.ceiling !== undefined || body.shareDiff !== undefined || body.groupBudgetUsd !== undefined;
      if (hasAiField) throw new HttpError(400, '人类成员只能修改群内昵称和本群说明');
      if (body.description !== undefined && body.description !== null && body.description.length > 200) {
        throw new HttpError(400, '成员说明不能超过 200 字');
      }
      const canEditHuman = target.userId === user.id || isGroupAdmin(id, user);
      if (!canEditHuman) throw new HttpError(403, '只有本人、群创建者或管理员可以修改成员的群内昵称和说明');
      if (body.name !== undefined && body.name !== target.name && store.members(id).some(m => m.id !== memberId && m.name === body.name)) {
        throw new HttpError(409, `群里已经有叫 ${body.name} 的成员`);
      }
      const msgs: Message[] = [];
      if (body.name !== undefined) {
        const notice = store.renameHumanMember(id, memberId, body.name, actor);
        if (notice) msgs.push(notice);
      }
      if (body.description !== undefined) {
        store.setMemberDescription(id, memberId, body.description);
      }
      hub.groupChanged(id, msgs);
      return { group: store.getGroup(id, user.id) };
    }
    if (body.name !== undefined) throw new HttpError(400, 'AI 成员进群后暂不支持修改名称');
    const mNodeId = store.nodeOfMember(memberId);
    const canEditMember = user.role === 'owner' || target.agentOwnerId === user.id;
    if (!canEditMember) throw new HttpError(403, '只有这个 AI 的主人或创建者可以修改它的设置');
    // Actual execution host determines who controls dirs & guardrails:
    // remote-node AI belongs to its node owner; Hub-hosted AI belongs to Hub owner.
    const isAiOwner = mNodeId ? target.agentOwnerId === user.id : user.role === 'owner';

    // Validate & resolve ALL requested mutations before any DB write so failed 4xx
    // requests never leave partially-mutated, unbroadcast state in SQLite.
    let effortModelMeta: AgentModel | undefined;
    if (body.effort !== undefined) {
      const modelKey = target.def?.modelId ?? target.name;
      const nodeCat = mNodeId ? await nodes.ensureModels(mNodeId) : undefined;
      const findModel = (list: AgentModel[] | undefined) =>
        list?.find(m => m.id === modelKey) ?? (target.model ? list?.find(m => m.id === target.model || m.model === target.model) : undefined);
      effortModelMeta = findModel(nodeCat?.models) ?? catalog.get(modelKey) ?? findModel(catalog.snapshot().models);
      if (!effortModelMeta) throw new HttpError(400, '只有 AI 成员可以设置 effort');
      if (!effortModelMeta.efforts.includes(body.effort)) throw new HttpError(400, `${target.name} 不支持 effort ${body.effort}`);
    }
    const wantsGuardrails = body.ceiling !== undefined || body.shareDiff !== undefined || body.groupBudgetUsd !== undefined;
    if (wantsGuardrails) {
      if (!isAiOwner) throw new HttpError(403, '只有这个 AI 的主人可以修改它的防护设置');
      if (mNodeId && body.ceiling === null) throw new HttpError(400, '远程电脑上的 AI 必须设置权限上限');
    }
    let resolvedPlan: MemberDirPlan[] | undefined;
    if (body.dirs !== undefined) {
      if (!isAiOwner) throw new HttpError(403, '只有这个 AI 的主人可以修改它的工作目录');
      if (runner.isRunning(memberId) || target.state === 'busy') {
        throw new HttpError(409, `${target.name} 正在工作，等它这一轮结束或先停止它再修改目录`);
      }
      const group = store.getGroup(id, user.id);
      const fallbackBranch = group.featureBranch || `agentchat/${id.slice(0, 8)}/group`;
      resolvedPlan = await resolveMemberDirs(user, mNodeId, body.dirs, fallbackBranch);
      if (runner.isRunning(memberId) || store.getMember(id, memberId).state === 'busy') {
        throw new HttpError(409, `${target.name} 正在工作，等它这一轮结束或先停止它再修改目录`);
      }
    }

    const msgs: Message[] = [];
    if (body.description !== undefined) {
      store.setMemberDescription(id, memberId, body.description);
    }
    if (body.effort !== undefined) {
      msgs.push(store.setEffort(id, memberId, body.effort, actor, effortModelMeta));
    }
    if (resolvedPlan !== undefined) {
      store.saveMemberDirs(id, memberId, resolvedPlan, user.id);
      const fmt = (d: MemberDirPlan) => `${d.path}${d.access === 'read' ? '（只读参考）' : d.mode === 'worktree' ? '（worktree）' : d.mode === 'branch' ? `（分支 ${d.branch}）` : ''}`;
      msgs.push(store.systemNotice(id, `${actor.name} 更新了 ${target.name} 的工作目录${resolvedPlan.length ? '：' + resolvedPlan.map(fmt).join('、') : '（已清空）'}`));
    }
    if (wantsGuardrails) {
      store.updateMemberGuardrails(id, memberId, {
        ...(body.ceiling !== undefined ? { ceiling: body.ceiling } : {}),
        ...(body.shareDiff !== undefined ? { shareDiff: body.shareDiff } : {}),
        ...(body.groupBudgetUsd !== undefined ? { groupBudgetUsd: body.groupBudgetUsd } : {}),
      });
      if (body.groupBudgetUsd !== undefined) runner.budgetChanged(id);
      if (body.ceiling !== undefined) runner.permissionChanged(id, store.permission(id), actor.name);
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

  // Save a member the owner created into a definition file:
  //   - Hub-local member → Hub owner saves to project or global
  //   - Remote-node member → its computer's owner saves straight to their own node (personal)
  app.post('/api/groups/:id/members/:memberId/save', async req => {
    const user = requireUser(req);
    const { id, memberId } = z.object({ id: z.string(), memberId: z.string() }).parse(req.params);
    const actor = requireMember(id, user);
    const b = z.object({
      scope: z.enum(['project', 'global', 'personal']),
      dir: z.string().nullable().optional(),
      fileId: z.string().regex(ID_RULE, '文件名只能用字母、数字、中文、- _ .'),
      group: z.string().trim().max(32, '分组名最多 32 个字符').optional(),
      overwrite: z.boolean().optional(),
    }).parse(req.body);
    const agent = store.getAgent(memberId);
    if (agent.groupId !== id || !agent.snapshot || agent.snapshot.scope !== 'group') throw new HttpError(400, '只有群主创建、还没保存的成员需要保存');
    const s = agent.snapshot;
    const savedDesc = memberDescription(agent);
    const content = composeDef(null, {
      name: s.name, ...(b.group ? { group: b.group } : {}), description: savedDesc, models: [s.model], effort: s.effort,
      skills: s.skills, access: s.access, avatar: s.avatar || agent.avatar,
    }, s.instructions);
    const agentNodeId = store.nodeOfMember(memberId);
    if (agentNodeId) {
      const nodeRow = store.nodeById(agentNodeId);
      const isMine = agent.agentOwnerId === user.id || nodeRow?.userId === user.id;
      if (!isMine) throw new HttpError(403, '只有该 AI 所属电脑的主人可以保存它的角色定义');
      if (b.scope !== 'personal') throw new HttpError(400, '远程电脑上的 AI 成员只能保存到你自己的电脑节点（个人目录）');
      const conn = nodes.get(agentNodeId);
      if (!conn) throw new HttpError(409, '该电脑节点当前离线，请上线后再保存');
      try {
        await nodes.writeNodeDef(conn, b.fileId, content, !b.overwrite);
      } catch (e) {
        const msg = (e as Error).message || '保存到节点失败';
        throw new HttpError(msg.includes('已经有') ? 409 : 400, msg);
      }
      store.linkDefinition(memberId, b.fileId, { ...s, description: savedDesc, scope: 'personal', userId: user.id });
      hub.groupChanged(id, [store.systemNotice(id, `${actor.name} 把 ${s.name} 保存到本机节点定义 ${b.fileId}.md，之后按文件里的设定工作`)]);
      return { group: store.getGroup(id, user.id) };
    }
    if (user.role !== 'owner') throw new HttpError(403, '只有创建者可以保存服务器本机 AI 成员');
    if (b.scope === 'personal') throw new HttpError(400, '本机服务 AI 成员请保存到项目或全局目录');
    const dirs = [...store.memberDirs(memberId).map(d => d.path), ...groupProjectDirs(id)];
    if (b.scope === 'project' && (!b.dir || !existsSync(b.dir))) throw new HttpError(400, '需要选择一个有效的项目目录');
    const projDirs = b.dir ? [b.dir, ...dirs] : dirs;
    const where = { scope: b.scope, dir: b.dir ?? null };
    if (!b.overwrite && library.exists(where, projDirs, b.fileId)) throw new HttpError(409, `那里已经有 ${b.fileId}.md`);
    library.write(where, projDirs, b.fileId, content);
    store.linkDefinition(memberId, b.fileId, { ...s, description: savedDesc, scope: b.scope, ...(b.scope === 'project' && b.dir ? { dir: b.dir } : {}) });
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

  // Local machine tool & AI runtime diagnostics (creator only via HTTP; desktop
  // clients on any node inspect their own computer directly over Electron IPC).
  app.get('/api/env', async req => {
    requireOwner(req);
    const q = z.object({ refresh: z.string().optional() }).parse(req.query);
    const refresh = q.refresh === '1' || q.refresh === 'true';
    return localOps.checkEnv(refresh);
  });

  // Change a model's tags, or whether the owner may create members on it (creator).
  app.put('/api/agent-models/:id/tags', async req => {
    requireOwner(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    if (!catalog.get(id)) throw new HttpError(404, '没有这个模型');
    const body = tagEditSchema.parse(req.body);
    applyTagEdit(prefs, id, body);
    catalog.notifyChanged();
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
    if (value && value !== 'none' && !triageModelsFor(catalog, adapters).some(m => m.id === value)) throw new HttpError(400, '这个模型不能用来做旁听判断');
    prefs.setListenModel(value);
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
    const actor = requireMember(card.groupId, user);
    // An AI's requests are its owner's to decide, nobody else's.
    if (!store.approversFor(card.groupId, card.meta.approval!.memberId).includes(user.id)) {
      throw new HttpError(403, '这个请求只能由这个 AI 的主人处理');
    }
    // "Always allow" adds a rule for every AI in the group: the creator's call.
    if (always && user.role !== 'owner') throw new HttpError(403, '只有创建者可以设置整个群的始终允许');
    if (edits && !card.meta.approval?.spec) throw new HttpError(400, '这个审批没有可以修改的设定');
    const msg = runner.decide(approvalId, allow, actor.name, !!always, actor, edits);
    if (!msg) throw new HttpError(409, '这个审批已经处理过或已失效');
    return { message: msg };
  });

  // ---- questions from AIs (ask_human) ----
  // Only the targeted human member(s) in `q.toIds` may answer or skip the question
  // (unless every target has left the group, in which case any member may clear it).
  // The answer is posted as their message @-ing the AI that asked, waking it.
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
    const usersById = new Map(auth.listUsersInfo([]).map(u => [u.id, u]));
    const activeTargets = store.members(msg.groupId).filter(
      m => q.toIds.includes(m.id) && (!m.userId || !usersById.get(m.userId)?.disabled),
    );
    if (activeTargets.length > 0 && !q.toIds.includes(me.id)) {
      throw new HttpError(403, `这个问题是问 ${activeTargets.map(m => m.name).join('、')} 的，只能由对方回答`);
    }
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

  // ---- chat file attachments (lossless relay + node binary download) ----
  registerFileRoutes(app, {
    dataDir, store, hub, requireUser, requireMember, isGroupAdmin,
    userOf: id => auth.listUsersInfo([]).find(u => u.id === id),
  });

  // ---- messages ----
  // Delete a group (Hub creator or collab group admin): its chat, tasks, AI sessions and worktrees.
  app.delete('/api/groups/:id', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireGroupAdmin(id, user);
    const users = (store.members(id).filter(m => m.userId).map(m => m.userId!));
    const { keptBranches } = await runner.deleteGroup(id);
    removeGroupFileStorage(dataDir, id);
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
    const { body, attachmentIds } = z.object({
      body: z.string().trim().max(20000).default(''),
      attachmentIds: z.array(z.string().min(1).max(64)).max(FILE_LIMITS.maxPerMessage).default([]),
    }).refine(v => v.body.length > 0 || v.attachmentIds.length > 0, '请输入消息或选择要发送的文件').parse(req.body);
    const message = store.postMessage(id, sender, body, attachmentIds);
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

  return { app, db, runner, catalog, share, nodes, serverId, localOps };
}
