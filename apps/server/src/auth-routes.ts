import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isReservedName, NAME_RULE, type SetupInfo, type User } from '@agentchat/shared';
import { normalizePasscode, type Auth } from './auth.ts';
import type { Hub } from './hub.ts';
import type { LanShare } from './share.ts';
import { HttpError } from './store.ts';
import { Throttle } from './throttle.ts';

// Successful self-registrations per non-local IP per 10 minutes: allows normal
// LAN team onboarding while stopping automated account spam / scrypt DoS.
export const REG_OK_THROTTLE = { max: 8, windowMs: 10 * 60 * 1000 };

// Authentication, invites, password reset links, account management, and LAN sharing routes.

const name = z.string().trim().regex(NAME_RULE, '名称 1–32 个字符，不能包含空格或 @').refine(n => !isReservedName(n), '「all」和「所有人」用于 @所有人，不能作为名字');
const password = z.string().min(8, '密码至少 8 位').max(200);

export interface AuthRouteCtx {
  auth: Auth;
  hub: Hub;
  share: LanShare;
  throttle: Throttle;
  cookieName: string;
  serverId: string;
  localIp: (ip: string) => boolean;
  checkThrottle: (keys: string[]) => void;
  setSession: (reply: FastifyReply, user: User) => void;
  requireUser: (req: FastifyRequest) => User;
  requireOwner: (req: FastifyRequest) => User;
  onUserProfileChanged?: (userId: string) => void;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AuthRouteCtx) {
  const { auth, hub, share, throttle, cookieName, serverId, localIp, checkThrottle, setSession, requireUser, requireOwner, onUserProfileChanged } = ctx;
  const regOkThrottle = new Throttle(REG_OK_THROTTLE);

  // ---- auth ----
  // Fail closed when behind a local reverse proxy (Nginx/Caddy): even if req.ip
  // is 127.0.0.1, forwarding headers indicate a remote client unless explicitly allowed.
  const hasProxyHeader = (req: FastifyRequest) =>
    !!(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['forwarded']);
  const isDirectLocal = (req: FastifyRequest) => localIp(req.ip) && !hasProxyHeader(req);
  const allowSetupFrom = (req: FastifyRequest) =>
    process.env.AGENTCHAT_ALLOW_REMOTE_SETUP === '1' || isDirectLocal(req);

  app.get('/api/setup', async (req): Promise<SetupInfo> => ({
    needsSetup: !auth.hasOwner(),
    allowSetup: allowSetupFrom(req),
    joinMode: auth.getJoinMode(),
    serverId,
  }));

  app.post('/api/setup', async (req, reply) => {
    if (!allowSetupFrom(req)) {
      throw new HttpError(403, '只能在服务器本机完成首次初始化；独立无界面部署请设置环境变量 AGENTCHAT_ALLOW_REMOTE_SETUP=1');
    }
    if (auth.hasOwner()) throw new HttpError(409, '已经完成初始化');
    const body = z.object({ name, password }).parse(req.body);
    const user = auth.createUser(body.name, 'owner', body.password);
    setSession(reply, user);
    return { user };
  });

  // Self-service account creation (member role) governed by the server's joinMode.
  // Supports open registration, shared team passcode, or one-time invite code/link.
  app.post('/api/register', async (req, reply) => {
    if (!auth.hasOwner()) {
      throw new HttpError(409, '服务器尚未完成初始化，请先在服务器本机创建管理员账号');
    }
    const body = z.object({
      name,
      password,
      passcode: z.string().max(64).optional(),
      inviteCode: z.string().max(500).optional(),
    }).parse(req.body);
    const key = `register:${req.ip}`;
    checkThrottle([key]);
    const okKey = `register-ok:${req.ip}`;
    const directLocal = isDirectLocal(req);
    if (!directLocal) {
      const wait = regOkThrottle.blockedFor(okKey);
      if (wait > 0) throw new HttpError(429, `注册次数太多，请 ${Math.ceil(wait / 60000)} 分钟后再试`);
    }
    const rawInvite = body.inviteCode?.trim() ?? '';
    const extractedInvite = rawInvite
      ? (rawInvite.match(/\/join\/([\w-]+)/)?.[1] ?? rawInvite)
      : '';
    let user: User;
    if (extractedInvite) {
      const redeemed = auth.redeemInvite(extractedInvite, body.name, body.password);
      if (!redeemed) {
        throttle.fail(key);
        throw new HttpError(410, '邀请码或邀请链接无效、已使用或已过期');
      }
      user = redeemed;
    } else {
      const mode = auth.getJoinMode();
      if (mode === 'invite') {
        throw new HttpError(403, '这个服务器开启了「仅限邀请」，需要向创建者获取邀请链接或邀请码');
      }
      if (mode === 'passcode') {
        if (!body.passcode || !auth.verifyJoinPasscode(body.passcode)) {
          throttle.fail(key);
          throw new HttpError(403, '团队口令不对，请向创建者确认');
        }
      }
      user = auth.createUser(body.name, 'member', body.password);
    }
    throttle.clear(key);
    if (!directLocal) regOkThrottle.fail(okKey);
    setSession(reply, user);
    hub.broadcast({ type: 'users.changed' });
    return { user };
  });

  app.get('/api/join-policy', async req => {
    requireOwner(req);
    return auth.getJoinPolicy();
  });

  app.put('/api/join-policy', async req => {
    requireOwner(req);
    const body = z.object({
      mode: z.enum(['open', 'passcode', 'invite']),
      passcode: z.string().trim().max(40).optional(),
      regenerate: z.boolean().optional(),
    }).parse(req.body);
    if (body.mode === 'passcode' && body.passcode !== undefined) {
      const norm = normalizePasscode(body.passcode);
      if (norm.length < 4 || norm.length > 32) {
        throw new HttpError(400, '团队口令需要包含 4–32 个字母或数字');
      }
    }
    return auth.setJoinPolicy(body.mode, { passcode: body.passcode, regenerate: body.regenerate });
  });

  app.post('/api/login', async (req, reply) => {
    const body = z.object({ name: z.string(), password: z.string() }).parse(req.body);
    const uname = body.name.trim();
    const keys = [`login:${req.ip}`, ...(localIp(req.ip) ? [] : [`login-name:${uname.toLowerCase()}`])];
    checkThrottle(keys);
    const user = auth.login(uname, body.password);
    if (!user) { keys.forEach(k => throttle.fail(k)); throw new HttpError(401, '用户名或密码错误'); }
    if (user === 'disabled') throw new HttpError(403, '这个账号已被创建者停用');
    keys.forEach(k => throttle.clear(k));
    setSession(reply, user);
    return { user };
  });

  app.post('/api/logout', async (req, reply) => {
    const token = req.cookies[cookieName];
    if (token) auth.deleteSession(token);
    reply.clearCookie(cookieName, { path: '/' });
    return { ok: true };
  });

  app.get('/api/me', async req => {
    const user = requireUser(req);
    return { user: { ...user, theme: auth.getTheme(user.id), colorMode: auth.getColorMode(user.id) } };
  });

  // Update the signed-in user's account-level default role/specialty description.
  app.patch('/api/me/profile', async req => {
    const user = requireUser(req);
    const body = z.object({ description: z.string().trim().max(200) }).parse(req.body);
    const description = auth.setDescription(user.id, body.description);
    hub.broadcast({ type: 'users.changed' });
    onUserProfileChanged?.(user.id);
    return { user: { ...user, description, theme: auth.getTheme(user.id), colorMode: auth.getColorMode(user.id) } };
  });

  app.post('/api/me/password', async req => {
    const user = requireUser(req);
    const body = z.object({ oldPassword: z.string(), newPassword: password }).parse(req.body);
    checkThrottle([`login:${req.ip}`]);
    if (!auth.changePassword(user.id, body.oldPassword, body.newPassword, req.cookies[cookieName])) {
      throttle.fail(`login:${req.ip}`);
      throw new HttpError(400, '当前密码不对');
    }
    hub.kick(user.id, req.cookies[cookieName]);
    return { ok: true };
  });

  // Sign out on every other browser / computer.
  app.post('/api/me/logout-others', async req => {
    const user = requireUser(req);
    const ended = auth.deleteSessions(user.id, req.cookies[cookieName]);
    hub.kick(user.id, req.cookies[cookieName]);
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
    const body = z.object({
      disabled: z.boolean().optional(),
      description: z.string().trim().max(200).optional(),
    }).refine(b => b.disabled !== undefined || b.description !== undefined, '至少修改一项').parse(req.body);
    const target = auth.getUser(id);
    if (!target) throw new HttpError(404, '用户不存在');
    if (body.disabled !== undefined && (target.role === 'owner' || id === owner.id)) {
      throw new HttpError(400, '不能停用创建者');
    }
    if (body.disabled !== undefined) {
      auth.setDisabled(id, body.disabled);
      if (body.disabled) hub.kick(id);
    }
    if (body.description !== undefined) {
      auth.setDescription(id, body.description);
      onUserProfileChanged?.(id);
    }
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

  // ---- LAN sharing (creator) ----
  app.get('/api/share', async req => { requireOwner(req); return share.state(); });

  app.put('/api/share', async req => {
    requireOwner(req);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    return share.set(enabled);
  });
}
