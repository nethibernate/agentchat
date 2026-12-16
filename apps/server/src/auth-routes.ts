import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isReservedName, NAME_RULE, type User } from '@agentchat/shared';
import type { Auth } from './auth.ts';
import type { Hub } from './hub.ts';
import type { LanShare } from './share.ts';
import { HttpError } from './store.ts';
import type { Throttle } from './throttle.ts';

// Authentication, invites, password reset links, account management, and LAN sharing routes.

const name = z.string().trim().regex(NAME_RULE, '名称 1–32 个字符，不能包含空格或 @').refine(n => !isReservedName(n), '「all」和「所有人」用于 @所有人，不能作为名字');
const password = z.string().min(8, '密码至少 8 位').max(200);

export interface AuthRouteCtx {
  auth: Auth;
  hub: Hub;
  share: LanShare;
  throttle: Throttle;
  cookieName: string;
  localIp: (ip: string) => boolean;
  checkThrottle: (keys: string[]) => void;
  setSession: (reply: FastifyReply, user: User) => void;
  requireUser: (req: FastifyRequest) => User;
  requireOwner: (req: FastifyRequest) => User;
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AuthRouteCtx) {
  const { auth, hub, share, throttle, cookieName, localIp, checkThrottle, setSession, requireUser, requireOwner } = ctx;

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

  // ---- LAN sharing (creator) ----
  app.get('/api/share', async req => { requireOwner(req); return share.state(); });

  app.put('/api/share', async req => {
    requireOwner(req);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    return share.set(enabled);
  });
}
