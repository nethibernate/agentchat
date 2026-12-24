import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHash, randomUUID } from 'node:crypto';
import type { DB } from './db.ts';
import type { ColorMode, InviteInfo, JoinMode, JoinPolicy, User, UserInfo, Role, ThemeChoice } from '@agentchat/shared';

const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const INVITE_TTL_MS = 24 * 3600 * 1000;
const RESET_TTL_MS = 24 * 3600 * 1000;
const PASSCODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const normalizePasscode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const generatePasscode = () => {
  const raw = Array.from({ length: 6 }, () => PASSCODE_CHARS[randomInt(PASSCODE_CHARS.length)]).join('');
  return `${raw.slice(0, 3)}-${raw.slice(3)}`;
};

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const key = scryptSync(pw, salt, 32);
  return `${salt.toString('hex')}:${key.toString('hex')}`;
}

export function verifyPassword(pw: string, stored: string): boolean {
  const [saltHex, keyHex] = stored.split(':');
  if (!saltHex || !keyHex) return false;
  const key = scryptSync(pw, Buffer.from(saltHex, 'hex'), 32);
  const expected = Buffer.from(keyHex, 'hex');
  return key.length === expected.length && timingSafeEqual(key, expected);
}

// Session tokens are stored only as SHA-256 hashes.
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const cleanProfileDesc = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim().slice(0, 200);

type UserRow = { id: string; name: string; role: Role; description?: string | null; password_hash: string | null; disabled_at: number | null };
type LinkRow = { code: string; kind: 'join' | 'reset'; user_id: string | null; used_by: string | null; revoked: number; expires_at: number };

export class Auth {
  constructor(private db: DB) {}

  hasOwner(): boolean {
    return !!this.db.prepare(`SELECT 1 FROM users WHERE role = 'owner'`).get();
  }

  createUser(name: string, role: Role, password: string | null): User {
    const id = randomUUID();
    this.db.prepare('INSERT INTO users (id, name, role, password_hash, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, name, role, password ? hashPassword(password) : null, Date.now());
    return { id, name, role, description: '' };
  }

  // 'disabled' only once the password is right, so it reveals nothing to a guesser.
  login(name: string, password: string): User | 'disabled' | null {
    const row = this.db.prepare('SELECT id, name, role, description, password_hash, disabled_at FROM users WHERE name = ?').get(name) as UserRow | undefined;
    if (!row?.password_hash || !verifyPassword(password, row.password_hash)) return null;
    if (row.disabled_at) return 'disabled';
    return { id: row.id, name: row.name, role: row.role, description: String(row.description ?? '') };
  }

  createSession(userId: string): string {
    const token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(sha256(token), userId, Date.now() + SESSION_TTL_MS);
    return token;
  }

  userForToken(token: string | undefined): User | null {
    if (!token) return null;
    const row = this.db.prepare(
      `SELECT u.id, u.name, u.role, u.description FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ? AND u.disabled_at IS NULL`,
    ).get(sha256(token), Date.now()) as (User & { description?: string | null }) | undefined;
    return row ? { id: row.id, name: row.name, role: row.role, description: String(row.description ?? '') } : null;
  }

  deleteSession(token: string): void {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
  }

  // Sign the user out everywhere, except (optionally) the session making the request.
  deleteSessions(userId: string, keepToken?: string): number {
    return Number(this.db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?')
      .run(userId, keepToken ? sha256(keepToken) : '').changes);
  }

  changePassword(userId: string, oldPassword: string, newPassword: string, keepToken?: string): boolean {
    const row = this.db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId) as { password_hash: string | null } | undefined;
    if (!row?.password_hash || !verifyPassword(oldPassword, row.password_hash)) return false;
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(newPassword), userId);
    this.deleteSessions(userId, keepToken);
    return true;
  }

  // The creator switches a member's account off (or on again). Off ends every session.
  setDisabled(userId: string, disabled: boolean): void {
    this.db.prepare('UPDATE users SET disabled_at = ? WHERE id = ?').run(disabled ? Date.now() : null, userId);
    if (disabled) this.deleteSessions(userId);
  }

  touch(userId: string): void {
    this.db.prepare('UPDATE users SET last_seen_at = ? WHERE id = ?').run(Date.now(), userId);
  }

  // Account-level default role/specialty description (e.g. "游戏策划，负责需求与配置表").
  setDescription(userId: string, description: string): string {
    const cleaned = cleanProfileDesc(description);
    this.db.prepare('UPDATE users SET description = ? WHERE id = ?').run(cleaned, userId);
    return cleaned;
  }

  getUser(userId: string): (User & { disabled: boolean }) | null {
    const r = this.db.prepare('SELECT id, name, role, description, disabled_at FROM users WHERE id = ?').get(userId) as UserRow | undefined;
    return r ? { id: r.id, name: r.name, role: r.role, description: String(r.description ?? ''), disabled: !!r.disabled_at } : null;
  }

  // ---- links: invites to join, and password resets for existing members ----

  createInvite(createdBy: string): { code: string; expiresAt: number } {
    return this.createLink(createdBy, 'join', null, INVITE_TTL_MS);
  }

  createResetLink(createdBy: string, userId: string): { code: string; expiresAt: number } {
    // Only the newest reset link for a user works.
    this.db.prepare(`UPDATE invites SET revoked = 1 WHERE kind = 'reset' AND user_id = ? AND used_by IS NULL`).run(userId);
    return this.createLink(createdBy, 'reset', userId, RESET_TTL_MS);
  }

  private createLink(createdBy: string, kind: 'join' | 'reset', userId: string | null, ttl: number) {
    const code = randomBytes(12).toString('base64url');
    const now = Date.now();
    this.db.prepare('INSERT INTO invites (code, created_by, expires_at, kind, user_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(code, createdBy, now + ttl, kind, userId, now);
    return { code, expiresAt: now + ttl };
  }

  private liveLink(code: string): LinkRow | null {
    const r = this.db.prepare('SELECT code, kind, user_id, used_by, revoked, expires_at FROM invites WHERE code = ?').get(code) as LinkRow | undefined;
    return r && !r.used_by && !r.revoked && r.expires_at > Date.now() ? r : null;
  }

  // What a link is for, so the page can say so before asking for a password.
  linkInfo(code: string): { kind: 'join' | 'reset'; userName: string | null } | null {
    const r = this.liveLink(code);
    if (!r) return null;
    const user = r.user_id ? this.getUser(r.user_id) : null;
    if (r.kind === 'reset' && (!user || user.disabled)) return null;
    return { kind: r.kind, userName: user?.name ?? null };
  }

  // Consume a one-time invite and create a member account. Returns null if the
  // invite is unknown, used, revoked or expired. Throws on a duplicate name.
  redeemInvite(code: string, name: string, password: string): User | null {
    const inv = this.liveLink(code);
    if (!inv || inv.kind !== 'join') return null;
    const user = this.createUser(name, 'member', password);
    const res = this.db.prepare('UPDATE invites SET used_by = ? WHERE code = ? AND used_by IS NULL').run(user.id, code);
    if (res.changes !== 1) throw new Error('invite already used');
    return user;
  }

  // Set a new password through a reset link; every old session ends.
  redeemReset(code: string, password: string): User | null {
    const link = this.liveLink(code);
    if (!link || link.kind !== 'reset' || !link.user_id) return null;
    const user = this.getUser(link.user_id);
    if (!user || user.disabled) return null;
    const res = this.db.prepare('UPDATE invites SET used_by = ? WHERE code = ? AND used_by IS NULL').run(user.id, code);
    if (res.changes !== 1) return null;
    this.db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), user.id);
    this.deleteSessions(user.id);
    return { id: user.id, name: user.name, role: user.role, description: user.description };
  }

  listLinks(): InviteInfo[] {
    const rows = this.db.prepare(
      `SELECT i.code, i.kind, i.created_at, i.expires_at, u.name AS user_name FROM invites i LEFT JOIN users u ON u.id = i.user_id
       WHERE i.used_by IS NULL AND i.revoked = 0 AND i.expires_at > ? ORDER BY i.created_at DESC`,
    ).all(Date.now()) as { code: string; kind: 'join' | 'reset'; created_at: number | null; expires_at: number; user_name: string | null }[];
    return rows.map(r => ({ code: r.code, kind: r.kind, userName: r.user_name, createdAt: r.created_at ?? r.expires_at - INVITE_TTL_MS, expiresAt: r.expires_at }));
  }

  revokeLink(code: string): boolean {
    return this.db.prepare('UPDATE invites SET revoked = 1 WHERE code = ? AND used_by IS NULL AND revoked = 0').run(code).changes === 1;
  }

  listUsers(): User[] {
    return this.listUsersInfo([]).map(({ id, name, role, description }) => ({ id, name, role, description }));
  }

  listUsersInfo(online: string[]): UserInfo[] {
    const on = new Set(online);
    const rows = this.db.prepare('SELECT id, name, role, description, disabled_at, last_seen_at, created_at FROM users ORDER BY created_at').all() as
      (UserRow & { last_seen_at: number | null; created_at: number })[];
    return rows.map(r => ({
      id: r.id, name: r.name, role: r.role, description: String(r.description ?? ''), online: on.has(r.id),
      disabled: !!r.disabled_at, lastSeenAt: r.last_seen_at, createdAt: r.created_at,
    }));
  }

  // ---- join policy (how new members register) ----
  getJoinMode(): JoinMode {
    const v = this.getSetting('join_mode');
    return v === 'passcode' || v === 'invite' ? v : 'open';
  }

  getJoinPasscode(): string {
    const cur = this.getSetting('join_passcode');
    if (cur) return cur;
    const code = generatePasscode();
    this.setSetting('join_passcode', code);
    return code;
  }

  getJoinPolicy(): JoinPolicy {
    const mode = this.getJoinMode();
    return { mode, ...(mode === 'passcode' ? { passcode: this.getJoinPasscode() } : {}) };
  }

  setJoinPolicy(mode: JoinMode, opts?: { passcode?: string; regenerate?: boolean }): JoinPolicy {
    this.setSetting('join_mode', mode);
    if (mode === 'passcode') {
      if (opts?.regenerate) {
        this.setSetting('join_passcode', generatePasscode());
      } else if (opts?.passcode !== undefined) {
        const cleaned = opts.passcode.trim();
        this.setSetting('join_passcode', cleaned);
      } else {
        this.getJoinPasscode();
      }
    }
    return this.getJoinPolicy();
  }

  verifyJoinPasscode(input: string): boolean {
    const want = normalizePasscode(this.getJoinPasscode());
    const got = normalizePasscode(input);
    if (!want || !got) return false;
    const a = createHash('sha256').update(want).digest();
    const b = createHash('sha256').update(got).digest();
    return timingSafeEqual(a, b);
  }

  // ---- settings ----
  getSetting(key: string): string | null {
    return (this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // ---- the look each person picked ----
  getTheme(userId: string): ThemeChoice | null {
    const r = this.db.prepare('SELECT theme FROM users WHERE id = ?').get(userId) as { theme: string | null } | undefined;
    if (!r?.theme) return null;
    try { return JSON.parse(r.theme) as ThemeChoice; } catch { return null; }
  }

  setTheme(userId: string, theme: ThemeChoice | null): void {
    this.db.prepare('UPDATE users SET theme = ? WHERE id = ?').run(theme ? JSON.stringify(theme) : null, userId);
  }

  getColorMode(userId: string): ColorMode {
    const r = this.db.prepare('SELECT color_mode FROM users WHERE id = ?').get(userId) as { color_mode: string } | undefined;
    return r?.color_mode === 'light' || r?.color_mode === 'dark' ? r.color_mode : 'system';
  }

  setColorMode(userId: string, mode: ColorMode): void {
    this.db.prepare('UPDATE users SET color_mode = ? WHERE id = ?').run(mode, userId);
  }
}
