import { createHash, randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import type { DB } from './db.ts';
import { tx } from './db.ts';
import type {
  AppNotification, Approval, AuditDecision, AuditEntry, Decision, DirAccess, DirMode, FileAttachment, FolderColor, Group, GroupDoc, GroupDocInfo, GroupDocRev, GroupFileInfo, GroupFolder, GroupLimitDefaults, GroupState,
  Member, MemberDirPlan, Message, MessageMeta, NodeInfo, NotificationKind, PendingQuestion, PermissionTier, Question, RecentDir, Task, WorktreeInfo,
} from '@agentchat/shared';
import { attachmentSummary, AUTO_AVATARS, COLLAB_PHASES, DEFAULT_GROUP_BUDGET_USD, DEFAULT_TURN_BUDGET_USD, DOC_LIMITS, DOC_PATH, FILE_LIMITS, FOLDER_COLORS, MAX_AGENT_ROUNDS, MAX_ROUNDS_LIMIT, mentionsAll, parseExplicitMentionNames, phaseName, PERMISSION_TIERS, type Access, type AgentModel, type ContextUse, type DefScope, type OwnerPolicy } from '@agentchat/shared';
import type { WorktreeSave } from './agents/workspace.ts';

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

type Row = Record<string, unknown>;

// A document path, normalised: forward slashes, no leading or trailing "/".
export function docPath(raw: string): string {
  const p = raw.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/|\/$/g, '');
  if (!p || p.length > DOC_LIMITS.path || !DOC_PATH.test(p)) throw new HttpError(400, `资料路径不对：${raw.slice(0, 80)}（用字母、数字、中文、- _ . 和 /，例如 protocol/login.md）`);
  return p;
}

const toDocInfo = (r: Row): GroupDocInfo => ({
  path: String(r.path), rev: Number(r.rev), size: String(r.body ?? '').length, note: String(r.note ?? ''), by: String(r.author),
  updatedAt: Number(r.updated_at), confirmedRev: r.confirmed_rev == null ? null : Number(r.confirmed_rev),
  confirmedBy: (r.confirmed_by as string | null) ?? null, confirmedAt: r.confirmed_at == null ? null : Number(r.confirmed_at),
});

export interface GroupFileRecord extends GroupFileInfo {
  groupId: string;
  uploaderUserId: string;
  diskName: string;
}

const toGroupFileRecord = (r: Row): GroupFileRecord => ({
  id: String(r.id),
  groupId: String(r.group_id),
  messageId: r.message_id == null ? null : Number(r.message_id),
  uploaderUserId: String(r.uploader_user_id),
  uploadedBy: String(r.uploaded_by),
  name: String(r.name),
  mime: String(r.mime),
  size: Number(r.size),
  sha256: String(r.sha256),
  isImage: Number(r.is_image) === 1,
  diskName: String(r.disk_name),
  createdAt: Number(r.created_at),
});

const toGroupFileInfo = (r: GroupFileRecord): GroupFileInfo => ({
  id: r.id,
  messageId: r.messageId,
  uploadedByUserId: r.uploaderUserId,
  name: r.name,
  mime: r.mime,
  size: r.size,
  sha256: r.sha256,
  isImage: r.isImage,
  uploadedBy: r.uploadedBy,
  createdAt: r.createdAt,
});

const toFileAttachment = (r: GroupFileRecord): FileAttachment => ({
  id: r.id,
  name: r.name,
  mime: r.mime,
  size: r.size,
  sha256: r.sha256,
  isImage: r.isImage,
  uploadedBy: r.uploadedBy,
  createdAt: r.createdAt,
});

const toMessage = (r: Row): Message => ({
  id: Number(r.id),
  ...(r.seq != null ? { seq: Number(r.seq) } : {}),
  groupId: String(r.group_id),
  senderId: (r.sender_id as string | null) ?? null,
  kind: r.kind as Message['kind'],
  body: String(r.body),
  mentions: JSON.parse(String(r.mentions)) as string[],
  status: (r.status as Message['status']) ?? 'done',
  meta: JSON.parse(String(r.meta ?? '{}')) as MessageMeta,
  createdAt: Number(r.created_at),
});

const MEMBER_COLS = 'id, kind, user_id, node_id, added_by, ceiling, share_diff, group_budget_usd, name, model, runtime, effort, state, def_id, def_snapshot, context, duty, description, avatar';
const MEMBER_COLS_M = `${MEMBER_COLS.split(', ').map(c => 'm.' + c).join(', ')}, u.description AS user_description`;

// Approval requests are stored as messages but are not part of the chat: the
// message list, unread counts and what AI members read leave them out.
const CHAT = "json_extract(meta, '$.approval') IS NULL";

// What a member remembers of its definition file, so it keeps working (and
// shows what it is) when the file is missing or broken.
export interface DefSnapshot {
  scope: DefScope | 'group';   // group: created by the owner here, not saved to a file
  name: string;
  description: string;
  access: Access;
  avatar: string;
  instructions: string;
  skills: string[];
  model: string;       // catalog id
  modelPinned?: boolean; // true when the person explicitly chose a model on join (do not overwrite on role file edits)
  effort: string;
  dir?: string;        // scope 'project': source project dir so later turns refresh defs/skills even without bound dirs
  userId?: string;     // scope 'personal': whose role it is, so later turns read the same file
  addedBy?: string;    // user who brought this def-based member into the group
}

const snapshotOf = (r: Row): DefSnapshot | null => {
  if (!r.def_id || !r.def_snapshot) return null;
  try { return JSON.parse(String(r.def_snapshot)) as DefSnapshot; } catch { return null; }
};

const toMember = (r: Row): Member => {
  const snap = snapshotOf(r);
  const addedBy = (r.added_by as string | null) ?? snap?.addedBy ?? null;
  const nodeId = (r.node_id as string | null) ?? null;
  return {
    id: String(r.id),
    kind: r.kind as Member['kind'],
    userId: (r.user_id as string | null) ?? null,
    ...(addedBy ? { agentOwnerId: addedBy } : {}),
    nodeId,
    ...(r.kind === 'agent' ? {
      ceiling: (r.ceiling as PermissionTier | null) ?? null,
      shareDiff: r.share_diff == null ? !nodeId : Number(r.share_diff) === 1,
      groupBudgetUsd: Number(r.group_budget_usd ?? 0),
    } : {
      userDescription: String(r.user_description ?? ''),
    }),
    description: r.description == null ? null : String(r.description),
    name: String(r.name),
    model: (r.model as string | null) ?? null,
    runtime: (r.runtime as Member['runtime']) ?? null,
    effort: (r.effort as string | null) ?? null,
    state: (r.state as Member['state']) ?? 'idle',
    def: snap ? { id: String(r.def_id), scope: snap.scope, modelId: snap.model, description: snap.description, access: snap.access, avatar: snap.avatar, ...(addedBy ? { addedBy } : {}) } : null,
    context: r.context ? (JSON.parse(String(r.context)) as ContextUse) : null,
    duty: String(r.duty ?? ''),
    // The definition's own avatar wins; otherwise the face it was given on joining.
    avatar: r.kind === 'agent' ? snap?.avatar || String(r.avatar ?? '') : '',
  };
};

const nameHash = (s: string) => [...s].reduce((n, c) => (n * 31 + c.codePointAt(0)!) >>> 0, 7);

// Agent-internal fields the client never sees.
export interface AgentRow extends Member {
  groupId: string;
  sessionId: string | null;
  lastSeenId: number;
  defId: string | null;
  snapshot: DefSnapshot | null;
  effortSet: boolean;      // the group chose this effort; it overrides the definition's
  toolsRev: number;        // group tools revision its session started with (see TOOLS_REV)
}

// online is filled in by the node registry; the database knows only when it was last seen.
const nodeFromRow = (r: Row): NodeInfo => ({
  id: String(r.id), name: String(r.name), online: false,
  lastSeenAt: r.last_seen_at == null ? null : Number(r.last_seen_at), createdAt: Number(r.created_at),
  ceiling: (r.ceiling as PermissionTier) ?? 'default',
  shareDiff: Number(r.share_diff ?? 0) === 1,
  groupBudgetUsd: Number(r.group_budget_usd ?? 5),
});

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

const toNotification = (r: Row): AppNotification => ({
  id: Number(r.id), groupId: String(r.group_id), messageId: Number(r.message_id), kind: r.kind as NotificationKind,
  title: String(r.title), body: String(r.body), read: Number(r.read) === 1, createdAt: Number(r.created_at),
});

const toWorktree = (r: Row): WorktreeInfo => ({
  memberId: String(r.member_id), repo: String(r.repo), path: String(r.path), branch: String(r.branch),
  mergeTarget: String(r.merge_target ?? 'main'),
  state: r.state as WorktreeInfo['state'], note: String(r.note),
  lastMergeSha: (r.last_merge_sha as string | null) ?? null, lastMergeAt: r.last_merge_at == null ? null : Number(r.last_merge_at),
  lastMergeFiles: Number(r.last_merge_files),
});

// Normalise a stored directory path without relying on the Hub's OS rules
// (so a Linux/macOS Hub can compare Windows node paths accurately).
function normDirKey(p: string): string {
  const s = p.trim();
  if (/^[A-Za-z]:[\\/]/.test(s) || s.startsWith('\\\\')) {
    return s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  return s.replace(/\/+$/, '') || '/';
}

// A bound directory must be an absolute path to an existing directory.
export function checkDir(raw: string): { path: string; isGitRepo: boolean } {
  const p = raw.trim();
  if (!isAbsolute(p)) throw new HttpError(400, `不是绝对路径：${p}`);
  const abs = resolve(p);
  if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new HttpError(400, `目录不存在：${abs}`);
  return { path: abs, isGitRepo: existsSync(join(abs, '.git')) };
}

const cleanDesc = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();

// What store.addAgents takes: a bare model or a definition file, with optional
// custom display name, per-member folder plan, remote node, and guardrails.
export interface AgentPick {
  model: AgentModel;
  name?: string;
  description?: string | null;
  effort?: string;
  def?: { id: string; snapshot: DefSnapshot };
  nodeId?: string | null;
  addedBy?: string | null;
  dirs?: MemberDirPlan[];
  ceiling?: PermissionTier | null;
  shareDiff?: boolean;
  groupBudgetUsd?: number;
}

export class Store {
  constructor(private db: DB) {
    this.giveFaces();
  }

  // A library face for an AI member that has none: the first one, starting from a
  // place picked by its name, that no other AI in the group shows. Repeats only
  // when the group already uses every face.
  private pickAvatar(groupId: string, name: string, taken: Set<string>): string {
    const start = nameHash(name) % AUTO_AVATARS.length;
    for (let i = 0; i < AUTO_AVATARS.length; i++) {
      const id = AUTO_AVATARS[(start + i) % AUTO_AVATARS.length]!;
      if (!taken.has(id)) return id;
    }
    return AUTO_AVATARS[start]!;
  }

  // AI members from before faces existed (or whose definition names none) get one, once.
  private giveFaces(): void {
    const rows = this.db.prepare(`SELECT ${MEMBER_COLS}, group_id FROM members WHERE kind = 'agent' ORDER BY rowid`).all() as Row[];
    const byGroup = new Map<string, Row[]>();
    for (const r of rows) byGroup.set(String(r.group_id), [...(byGroup.get(String(r.group_id)) ?? []), r]);
    const set = this.db.prepare('UPDATE members SET avatar = ? WHERE id = ?');
    for (const [groupId, members] of byGroup) {
      const taken = new Set(members.map(r => toMember(r).avatar).filter(Boolean));
      for (const r of members) {
        if (toMember(r).avatar) continue;
        const id = this.pickAvatar(groupId, String(r.name), taken);
        taken.add(id);
        set.run(id, String(r.id));
      }
    }
  }

  // ---- per-user group folders (personal sidebar organization, independent per user) ----
  private toFolder(r: Row): GroupFolder {
    const rawColor = r.color ? String(r.color) : null;
    const color = rawColor && (FOLDER_COLORS as readonly string[]).includes(rawColor) ? (rawColor as FolderColor) : null;
    const icon = r.icon ? String(r.icon) : null;
    return {
      id: String(r.id),
      name: String(r.name),
      color,
      icon,
      sortOrder: Number(r.sort_order ?? 0),
      createdAt: Number(r.created_at),
    };
  }

  listFolders(userId: string): GroupFolder[] {
    return (this.db.prepare('SELECT id, name, color, icon, sort_order, created_at FROM group_folders WHERE user_id = ? ORDER BY sort_order, created_at').all(userId) as Row[])
      .map(r => this.toFolder(r));
  }

  getFolder(userId: string, id: string): GroupFolder {
    const r = this.db.prepare('SELECT id, name, color, icon, sort_order, created_at FROM group_folders WHERE id = ? AND user_id = ?').get(id, userId) as Row | undefined;
    if (!r) throw new HttpError(404, '分组不存在');
    return this.toFolder(r);
  }

  createFolder(userId: string, name: string, opts?: { color?: FolderColor | null; icon?: string | null }): GroupFolder {
    const id = randomUUID();
    const order = Number((this.db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM group_folders WHERE user_id = ?').get(userId) as Row).n);
    this.db.prepare('INSERT INTO group_folders (id, user_id, name, color, icon, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, userId, name.trim(), opts?.color ?? null, opts?.icon ?? null, order, Date.now());
    return this.getFolder(userId, id);
  }

  updateFolder(userId: string, id: string, patch: { name?: string; sortOrder?: number; color?: FolderColor | null; icon?: string | null }): GroupFolder {
    const cur = this.getFolder(userId, id);
    const nextColor = patch.color !== undefined ? patch.color : (cur.color ?? null);
    const nextIcon = patch.icon !== undefined ? patch.icon : (cur.icon ?? null);
    this.db.prepare('UPDATE group_folders SET name = ?, color = ?, icon = ?, sort_order = ? WHERE id = ? AND user_id = ?')
      .run(patch.name?.trim() ?? cur.name, nextColor, nextIcon, patch.sortOrder ?? cur.sortOrder, id, userId);
    return this.getFolder(userId, id);
  }

  deleteFolder(userId: string, id: string): void {
    this.getFolder(userId, id);
    this.db.prepare('DELETE FROM group_folders WHERE id = ? AND user_id = ?').run(id, userId);
  }

  folderFor(groupId: string, viewerId: string): string | null {
    if (!viewerId) return null;
    const r = this.db.prepare('SELECT folder_id FROM user_group_folders WHERE user_id = ? AND group_id = ?').get(viewerId, groupId) as Row | undefined;
    return r?.folder_id == null ? null : String(r.folder_id);
  }

  // ---- per-user, per-computer recent directories (for quick picker & project-level role scan) ----
  rememberDirs(userId: string, dirs: { path: string; isGitRepo: boolean }[], nodeId = ''): void {
    if (!userId || !dirs.length) return;
    const now = Date.now();
    const ins = this.db.prepare(
      `INSERT INTO recent_dirs (user_id, node_id, path, is_git_repo, last_used_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, node_id, path) DO UPDATE SET is_git_repo = excluded.is_git_repo, last_used_at = excluded.last_used_at`,
    );
    for (const d of dirs) ins.run(userId, nodeId ?? '', d.path, d.isGitRepo ? 1 : 0, now);
  }

  listRecentDirs(userId: string, nodeId = '', limit = 30): RecentDir[] {
    const seen = new Set<string>();
    const out: RecentDir[] = [];
    const rows = this.db.prepare(
      'SELECT path, is_git_repo, last_used_at FROM recent_dirs WHERE user_id = ? AND node_id = ? ORDER BY last_used_at DESC LIMIT ?',
    ).all(userId, nodeId ?? '', limit) as Row[];
    for (const r of rows) {
      const path = String(r.path);
      const k = normDirKey(path);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({ path, isGitRepo: Number(r.is_git_repo) === 1, lastUsedAt: Number(r.last_used_at) });
    }
    return out;
  }

  // Remove an AI member from a group. Clears group ownership if it was the owner.
  removeAgentMember(groupId: string, memberId: string, actor: Member): Message[] {
    const m = this.getMember(groupId, memberId);
    if (m.kind !== 'agent') throw new HttpError(400, '只能移出 AI 成员');
    return tx(this.db, () => {
      const wasOwner = this.owner(groupId)?.id === memberId;
      if (wasOwner) {
        this.db.prepare('UPDATE groups SET owner_member_id = NULL, owner_by = NULL WHERE id = ?').run(groupId);
      }
      this.db.prepare('DELETE FROM members WHERE group_id = ? AND id = ?').run(groupId, memberId);
      const notice = this.systemMessage(groupId, actor, `${actor.name} 把 ${m.name} 移出了群聊`);
      return [notice];
    });
  }

  // ---- people's computers (M12c) ----
  // A pairing code is shown once in the page and typed into the node's
  // command line; it is good for 10 minutes and one use.
  createPairing(userId: string, name: string, code: string): number {
    const expiresAt = Date.now() + 10 * 60_000;
    this.db.prepare('DELETE FROM node_pairings WHERE expires_at < ?').run(Date.now());
    this.db.prepare('INSERT INTO node_pairings (code_hash, user_id, name, expires_at) VALUES (?, ?, ?, ?)').run(sha256(code), userId, name, expiresAt);
    return expiresAt;
  }

  // Trade a pairing code for a node; the token is kept only as a hash.
  claimPairing(code: string, token: string): NodeInfo & { userId: string } {
    return tx(this.db, () => {
      const r = this.db.prepare('SELECT * FROM node_pairings WHERE code_hash = ?').get(sha256(code)) as Row | undefined;
      if (!r || Number(r.expires_at) < Date.now()) throw new HttpError(401, '配对码无效或已过期，请在网页「我的电脑」里重新生成');
      this.db.prepare('DELETE FROM node_pairings WHERE code_hash = ?').run(sha256(code));
      const id = randomUUID();
      this.db.prepare('INSERT INTO nodes (id, user_id, name, token_hash, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, String(r.user_id), String(r.name), sha256(token), Date.now());
      return { ...this.getNode(String(r.user_id), id), userId: String(r.user_id) };
    });
  }

  nodeForToken(token: string): (NodeInfo & { userId: string }) | null {
    const r = this.db.prepare('SELECT * FROM nodes WHERE token_hash = ? AND deleted_at IS NULL').get(sha256(token)) as Row | undefined;
    return r ? { ...nodeFromRow(r), userId: String(r.user_id) } : null;
  }

  listNodes(userId: string): NodeInfo[] {
    return (this.db.prepare('SELECT * FROM nodes WHERE user_id = ? AND deleted_at IS NULL ORDER BY created_at').all(userId) as Row[])
      .map(nodeFromRow).map(n => ({ ...n, online: this.nodeOnline(n.id) }));
  }

  getNode(userId: string, id: string): NodeInfo {
    const r = this.db.prepare('SELECT * FROM nodes WHERE id = ? AND user_id = ? AND deleted_at IS NULL').get(id, userId) as Row | undefined;
    if (!r) throw new HttpError(404, '没有这台电脑');
    return nodeFromRow(r);
  }

  // Name and owner of a node by id (a member's computer, whoever asks).
  // Includes soft-deleted nodes (`deleted: true`) so callers know it was removed.
  nodeById(id: string): (NodeInfo & { userId: string; deleted: boolean }) | null {
    const r = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id) as Row | undefined;
    return r ? { ...nodeFromRow(r), userId: String(r.user_id), deleted: r.deleted_at != null } : null;
  }

  touchNode(id: string): void {
    this.db.prepare('UPDATE nodes SET last_seen_at = ? WHERE id = ?').run(Date.now(), id);
  }

  updateNode(userId: string, id: string, patch: { name?: string; ceiling?: PermissionTier; shareDiff?: boolean; groupBudgetUsd?: number }): NodeInfo {
    const cur = this.getNode(userId, id);
    const nextName = patch.name !== undefined ? patch.name.trim() : cur.name;
    const nextCeiling = patch.ceiling ?? cur.ceiling;
    const nextShareDiff = patch.shareDiff !== undefined ? patch.shareDiff : cur.shareDiff;
    const nextBudget = patch.groupBudgetUsd !== undefined ? patch.groupBudgetUsd : cur.groupBudgetUsd;
    this.db.prepare('UPDATE nodes SET name = ?, ceiling = ?, share_diff = ?, group_budget_usd = ? WHERE id = ? AND user_id = ?')
      .run(nextName, nextCeiling, nextShareDiff ? 1 : 0, nextBudget, id, userId);
    return { ...this.getNode(userId, id), online: this.nodeOnline(id) };
  }

  // Soft-delete the node and invalidate its token so existing AIs keep their node_id
  // and remain disabled (never silently falling back to Hub LocalHost).
  deleteNode(userId: string, id: string): void {
    this.getNode(userId, id);
    this.db.prepare('UPDATE nodes SET deleted_at = ?, token_hash = ? WHERE id = ?')
      .run(Date.now(), `deleted:${id}`, id);
  }

  // Groups with an AI that runs on this computer.
  groupsOfNode(nodeId: string): string[] {
    return (this.db.prepare('SELECT DISTINCT group_id FROM members WHERE node_id = ?').all(nodeId) as Row[]).map(r => String(r.group_id));
  }

  nodeOfMember(memberId: string): string | null {
    const r = this.db.prepare('SELECT node_id FROM members WHERE id = ?').get(memberId) as Row | undefined;
    return (r?.node_id as string | null | undefined) ?? null;
  }

  updateMemberGuardrails(groupId: string, memberId: string, patch: { ceiling?: PermissionTier | null; shareDiff?: boolean; groupBudgetUsd?: number }): void {
    const m = this.getMember(groupId, memberId);
    if (m.kind !== 'agent') throw new HttpError(400, '只能修改 AI 成员的防护设置');
    const ceiling = patch.ceiling !== undefined ? patch.ceiling : (m.ceiling ?? null);
    const shareDiff = patch.shareDiff !== undefined ? patch.shareDiff : (m.shareDiff ?? !m.nodeId);
    const groupBudgetUsd = patch.groupBudgetUsd !== undefined ? patch.groupBudgetUsd : (m.groupBudgetUsd ?? 0);
    this.db.prepare('UPDATE members SET ceiling = ?, share_diff = ?, group_budget_usd = ? WHERE group_id = ? AND id = ?')
      .run(ceiling, shareDiff ? 1 : 0, groupBudgetUsd, groupId, memberId);
  }

  // ---- an instance's folders and write mode ----
  memberDirs(memberId: string): MemberDirPlan[] {
    return (this.db.prepare('SELECT * FROM member_dirs WHERE member_id = ? ORDER BY position').all(memberId) as Row[]).map(r => {
      const rawMode = String(r.mode ?? 'direct');
      const mode: DirMode = rawMode === 'worktree' || rawMode === 'branch' ? rawMode : 'direct';
      const access: DirAccess = r.access === 'read' ? 'read' : 'write';
      return {
        path: String(r.path), isGitRepo: Number(r.is_git_repo) === 1, mode, access,
        base: String(r.base ?? ''), branch: String(r.branch ?? ''), sparse: JSON.parse(String(r.sparse ?? '[]')) as string[],
      };
    });
  }

  saveMemberDirs(groupId: string, memberId: string, dirs: MemberDirPlan[], userId?: string): void {
    tx(this.db, () => this.writeMemberDirs(groupId, memberId, dirs));
    if (userId && dirs.length) this.rememberDirs(userId, dirs, this.nodeOfMember(memberId) ?? '');
  }

  // No transaction of its own: addAgents already runs inside one.
  private writeMemberDirs(groupId: string, memberId: string, dirs: MemberDirPlan[]): void {
    this.db.prepare('DELETE FROM member_dirs WHERE member_id = ?').run(memberId);
    const ins = this.db.prepare('INSERT INTO member_dirs (member_id, group_id, position, path, is_git_repo, mode, access, base, branch, sparse) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    dirs.forEach((d, i) => ins.run(memberId, groupId, i, d.path, d.isGitRepo ? 1 : 0, d.mode ?? 'direct', d.access ?? 'write', d.base ?? '', d.branch ?? '', JSON.stringify(d.sparse ?? [])));
  }

  // ---- groups ----
  members(groupId: string): Member[] {
    const nodeMeta = new Map((this.db.prepare(
      `SELECT m.id AS mid, n.name AS node_name, n.deleted_at AS node_deleted_at
       FROM members m
       LEFT JOIN nodes n ON n.id = m.node_id
       WHERE m.group_id = ? AND m.kind = 'agent' AND m.node_id IS NOT NULL`).all(groupId) as Row[])
      .map(r => [String(r.mid), r]));
    const dirsByMember = new Map<string, MemberDirPlan[]>();
    for (const r of this.db.prepare('SELECT * FROM member_dirs WHERE group_id = ? ORDER BY position').all(groupId) as Row[]) {
      const mid = String(r.member_id);
      const rawMode = String(r.mode ?? 'direct');
      const mode: DirMode = rawMode === 'worktree' || rawMode === 'branch' ? rawMode : 'direct';
      const access: DirAccess = r.access === 'read' ? 'read' : 'write';
      const list = dirsByMember.get(mid) ?? [];
      list.push({
        path: String(r.path), isGitRepo: Number(r.is_git_repo) === 1, mode, access,
        base: String(r.base ?? ''), branch: String(r.branch ?? ''), sparse: JSON.parse(String(r.sparse ?? '[]')) as string[],
      });
      dirsByMember.set(mid, list);
    }
    return (this.db.prepare(`SELECT ${MEMBER_COLS_M} FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY m.rowid`).all(groupId) as Row[])
      .map(toMember).map(m => {
        if (m.kind !== 'agent') return m;
        const o = nodeMeta.get(m.id);
        const effNodeId = m.nodeId ?? null;
        const removed = o?.node_deleted_at != null;
        const node = effNodeId && o?.node_name
          ? { name: removed ? `${String(o.node_name)}（已移除）` : String(o.node_name), online: !removed && this.nodeOnline(effNodeId) }
          : null;
        return { ...m, nodeId: effNodeId, node, dirs: dirsByMember.get(m.id) ?? [] };
      });
  }

  memberForUser(groupId: string, userId: string): Member | null {
    const r = this.db.prepare(`SELECT ${MEMBER_COLS_M} FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id = ? AND m.user_id = ?`)
      .get(groupId, userId) as Row | undefined;
    return r ? toMember(r) : null;
  }

  getMember(groupId: string, memberId: string): Member {
    const r = this.db.prepare(`SELECT ${MEMBER_COLS_M} FROM members m LEFT JOIN users u ON u.id = m.user_id WHERE m.group_id = ? AND m.id = ?`).get(groupId, memberId) as Row | undefined;
    if (!r) throw new HttpError(404, '成员不存在');
    return toMember(r);
  }

  groupIdsForUser(userId: string): string[] {
    return (this.db.prepare('SELECT group_id FROM members WHERE user_id = ?').all(userId) as Row[]).map(r => String(r.group_id));
  }

  // Viewer-independent snapshot of a group; Hub computes this once per
  // broadcast and only attaches each online viewer's own unread count.
  getGroupBase(id: string): Omit<Group, 'unread'> {
    const r = this.db.prepare('SELECT id, folder_id, name, goal, state, owner_member_id, owner_by, created_by, budget_usd, budget_custom, spent_usd, unlisted_spent_usd, turn_budget_usd, turn_budget_custom, agent_rounds, max_rounds, permission, owner_invite, owner_create, listen, collab_flow, feature_branch, phase, created_at FROM groups WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new HttpError(404, '群聊不存在');
    const last = this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND status != 'streaming' AND ${CHAT} ORDER BY COALESCE(updated_at, created_at) DESC, id DESC LIMIT 1`).get(id) as Row | undefined;
    const members = this.members(id);
    const defaults = this.getGroupLimits();
    const budgetCustom = Number(r.budget_custom ?? 0) === 1;
    const turnBudgetCustom = Number(r.turn_budget_custom ?? 0) === 1;
    const maxRoundsCustom = r.max_rounds != null;
    return {
      id: String(r.id), folderId: null,
      collabFlow: Number(r.collab_flow ?? 0) === 1, featureBranch: String(r.feature_branch ?? ''),
      name: String(r.name), goal: String(r.goal ?? ''), phase: Number(r.phase ?? 0), decisions: this.decisions(id),
      state: this.liveState(id, members, r.state as GroupState), createdAt: Number(r.created_at),
      ownerId: (r.owner_member_id as string | null) ?? null, ownerBy: (r.owner_by as string | null) ?? null,
      createdBy: (r.created_by as string | null) ?? null,
      members, tasks: this.listTasks(id), worktrees: this.listWorktrees(id), docs: this.listDocs(id), files: this.listGroupFiles(id),
      permission: (r.permission as PermissionTier) ?? 'default', rules: this.listRules(id),
      budgetUsd: budgetCustom ? Number(r.budget_usd) : defaults.budgetUsd,
      spentUsd: Number(r.spent_usd ?? 0) + Number(r.unlisted_spent_usd ?? 0),
      turnBudgetUsd: turnBudgetCustom ? Number(r.turn_budget_usd) : defaults.turnBudgetUsd,
      rounds: Number(r.agent_rounds),
      maxRounds: maxRoundsCustom ? Number(r.max_rounds) : defaults.maxRounds,
      customLimits: { budgetUsd: budgetCustom, turnBudgetUsd: turnBudgetCustom, maxRounds: maxRoundsCustom },
      ownerInvite: r.owner_invite as OwnerPolicy, ownerCreate: r.owner_create as OwnerPolicy, listen: Number(r.listen) === 1,
      approvals: this.pendingApprovalsIn(id).map(m => ({ ...m.meta.approval!, createdAt: m.createdAt, approvers: this.approversFor(id, m.meta.approval!.memberId) })),
      questions: this.pendingQuestionsIn(id), queued: this.queuedIn(id),
      lastMessage: last ? toMessage(last) : null,
    };
  }

  unreadFor(groupId: string, viewerId: string): number {
    if (!viewerId) return 0;
    const me = this.db.prepare('SELECT id, last_read_id FROM members WHERE group_id = ? AND user_id = ?').get(groupId, viewerId) as Row | undefined;
    if (!me) return 0;
    return Number((this.db.prepare(`SELECT COUNT(*) c FROM messages WHERE group_id = ? AND id > ? AND status != 'streaming' AND ${CHAT} AND (sender_id IS NULL OR sender_id != ?)`)
      .get(groupId, Number(me.last_read_id), String(me.id)) as Row).c);
  }

  // Unread count and personal folder assignment are relative to the viewing user.
  getGroup(id: string, viewerId: string): Group {
    return { ...this.getGroupBase(id), folderId: this.folderFor(id, viewerId), unread: this.unreadFor(id, viewerId) };
  }

  // AI members queued to run again (the runner keeps that, in memory).
  queuedIn: (groupId: string) => string[] = () => [];
  // Set by the node registry: whether that computer is connected now.
  nodeOnline: (nodeId: string) => boolean = () => false;

  // 1. an approval is pending → need-user   2. the owner marked it done → done
  // 3. an agent is working → running        4. an AI asked a person → need-user
  private liveState(groupId: string, members: Member[], stored: GroupState): GroupState {
    const pending = this.db.prepare(
      `SELECT 1 FROM messages WHERE group_id = ? AND json_extract(meta, '$.approval.state') = 'pending' LIMIT 1`,
    ).get(groupId);
    if (pending) return 'need-user';
    if (stored === 'done') return 'done';
    if (members.some(m => m.state === 'busy')) return 'running';
    if (this.waitingOnHuman(groupId, members)) return 'need-user';
    return 'idle';
  }

  // The first message since the last thing a person said in which an AI or the
  // system @-mentioned a person (approval cards are tracked separately).
  waitingOnHuman(groupId: string, members = this.members(groupId)): { messageId: number; at: number; humanIds: string[] } | null {
    const humans = new Set(members.filter(m => m.kind === 'human').map(m => m.id));
    const lastHuman = this.lastHumanMessageId(groupId);
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND id > ? AND status = 'done' AND mentions != '[]'
       AND json_extract(meta, '$.approval') IS NULL ORDER BY id LIMIT 200`,
    ).all(groupId, lastHuman) as Row[];
    for (const r of rows) {
      const m = toMessage(r);
      const humanIds = m.mentions.filter(id => humans.has(id));
      if (humanIds.length) return { messageId: m.id, at: Number(r.updated_at ?? r.created_at), humanIds };
    }
    return null;
  }

  allGroupIds(): string[] {
    return (this.db.prepare('SELECT id FROM groups').all() as Row[]).map(r => String(r.id));
  }

  setStoredState(groupId: string, state: GroupState): void {
    this.db.prepare('UPDATE groups SET state = ? WHERE id = ?').run(state, groupId);
  }

  storedState(groupId: string): GroupState {
    return (this.db.prepare('SELECT state FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.state as GroupState ?? 'idle';
  }

  groupSpent(groupId: string): number {
    const r = this.db.prepare('SELECT spent_usd, unlisted_spent_usd FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    return Number(r?.spent_usd ?? 0) + Number(r?.unlisted_spent_usd ?? 0);
  }

  // What one member's replies in its group have cost (a personal AI's cap counts this).
  memberSpent(memberId: string): number {
    const r = this.db.prepare('SELECT spent_usd FROM members WHERE id = ?').get(memberId) as Row | undefined;
    return Number(r?.spent_usd ?? 0);
  }

  // Spend that no message shows: listening triage, and owner replies that passed.
  addUnlistedSpend(groupId: string, usd: number): void {
    if (!(usd > 0)) return;
    this.db.prepare('UPDATE groups SET unlisted_spent_usd = unlisted_spent_usd + ? WHERE id = ?').run(usd, groupId);
  }

  isOwnerUser(userId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM users WHERE id = ? AND role = 'owner'`).get(userId);
  }

  groupCreatedBy(groupId: string): string | null {
    const r = this.db.prepare('SELECT created_by FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    return (r?.created_by as string | null) ?? null;
  }

  // The group's creator when active and in the group; otherwise active instance
  // owners in the group (legacy groups with no created_by, or creator left/disabled).
  creatorMembers(groupId: string): Member[] {
    const createdBy = this.groupCreatedBy(groupId);
    if (createdBy) {
      const creator = this.activeHumanForUser(groupId, createdBy);
      if (creator) return [creator];
    }
    return (this.db.prepare(
      `SELECT ${MEMBER_COLS_M} FROM members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ? AND u.disabled_at IS NULL AND u.role = 'owner'`,
    ).all(groupId) as Row[]).map(toMember);
  }

  private activeHumanForUser(groupId: string, userId: string): Member | null {
    const r = this.db.prepare(
      `SELECT ${MEMBER_COLS_M} FROM members m JOIN users u ON u.id = m.user_id
       WHERE m.group_id = ? AND m.user_id = ? AND u.disabled_at IS NULL`,
    ).get(groupId, userId) as Row | undefined;
    return r ? toMember(r) : null;
  }

  // The human responsible for a specific AI member (who added it, who owns its
  // computer, or who appointed it as group owner), falling back to group admins.
  agentOwnerMembers(groupId: string, memberId: string): Member[] {
    try {
      const agent = this.getAgent(memberId);
      const added = agent.agentOwnerId ?? agent.snapshot?.addedBy ?? null;
      const nodeOwner = agent.nodeId ? (this.nodeById(agent.nodeId)?.userId ?? null) : null;
      const by = this.owner(groupId)?.id === memberId ? this.ownerBy(groupId) : null;
      for (const uid of [added, nodeOwner, by]) {
        if (!uid) continue;
        const m = this.activeHumanForUser(groupId, uid);
        if (m) return [m];
      }
    } catch { /* member left the group */ }
    return this.creatorMembers(groupId);
  }

  // ---- owner & budget ----
  owner(groupId: string): Member | null {
    const id = (this.db.prepare('SELECT owner_member_id AS id FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.id;
    return id ? this.getMember(groupId, String(id)) : null;
  }

  // byUserId: the person answerable for the owner (its approvals go to them).
  setOwner(groupId: string, memberId: string, actor: Member, byUserId: string | null = actor.userId ?? null): Message {
    const m = this.getMember(groupId, memberId);
    if (m.kind !== 'agent') throw new HttpError(400, '群主必须是 AI 成员');
    this.db.prepare('UPDATE groups SET owner_member_id = ?, owner_by = ? WHERE id = ?').run(memberId, byUserId, groupId);
    return this.systemMessage(groupId, actor, `${actor.name} 将 ${m.name} 设为群主`);
  }

  // The group goes on without an owner; the member stays.
  clearOwner(groupId: string, actor: Member): Message {
    const owner = this.owner(groupId);
    if (!owner) throw new HttpError(400, '这个群没有群主');
    this.db.prepare('UPDATE groups SET owner_member_id = NULL, owner_by = NULL WHERE id = ?').run(groupId);
    return this.systemMessage(groupId, actor, `${actor.name} 取消了 ${owner.name} 的群主身份。现在只有被 @ 的 AI 会回复`);
  }

  // Who brought the owner in (null: set before this was recorded, or by the creator).
  ownerBy(groupId: string): string | null {
    const r = this.db.prepare('SELECT owner_by FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    return (r?.owner_by as string | null) ?? null;
  }

  // The people who decide an AI member's approvals: whoever it belongs to
  // (who added it, or for the group owner whoever brought it in),
  // otherwise the app's creators. Only people in the group count.
  approversFor(groupId: string, memberId: string): string[] {
    const inGroup = (uid: string) => !!this.memberForUser(groupId, uid);
    const agent = this.getAgent(memberId);
    const added = agent.agentOwnerId ?? agent.snapshot?.addedBy ?? undefined;
    const nodeOwner = agent.nodeId ? (this.nodeById(agent.nodeId)?.userId ?? undefined) : undefined;
    const by = this.owner(groupId)?.id === memberId ? this.ownerBy(groupId) : null;
    const person = [added, nodeOwner, by].find((u): u is string => !!u && inGroup(u));
    if (person) return [person];
    return (this.db.prepare(
      `SELECT u.id FROM members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? AND u.role = 'owner'`,
    ).all(groupId) as Row[]).map(r => String(r.id));
  }

  // What a member is responsible for here; shown in every roster. No notice: the member list shows it.
  setDuty(groupId: string, memberId: string, duty: string): void {
    this.getMember(groupId, memberId);
    this.db.prepare('UPDATE members SET duty = ? WHERE group_id = ? AND id = ?').run(duty, groupId, memberId);
  }

  // Per-group specialty description override for any member (AI or human).
  // null clears the override so a role-based AI follows its .md file or a human follows their account default.
  setMemberDescription(groupId: string, memberId: string, description: string | null): void {
    const m = this.getMember(groupId, memberId);
    const cleaned = description === null ? null : cleanDesc(description);
    const defaultDesc = m.kind === 'agent' ? (m.def ? cleanDesc(m.def.description) : '') : cleanDesc(m.userDescription ?? '');
    const hasDefault = m.kind === 'agent' ? !!m.def : !!defaultDesc;
    const stored = cleaned === null
      ? null
      : (hasDefault ? (cleaned === defaultDesc ? null : cleaned) : (cleaned || null));
    this.db.prepare('UPDATE members SET description = ? WHERE group_id = ? AND id = ?').run(stored, groupId, memberId);
  }

  // Rename a human member's display name inside this group (never touches their login username).
  renameHumanMember(groupId: string, memberId: string, newName: string, actor: Member): Message | null {
    const m = this.getMember(groupId, memberId);
    if (m.kind !== 'human') throw new HttpError(400, '只能修改人类成员的群内昵称');
    const next = newName.trim();
    if (next === m.name) return null;
    if (this.members(groupId).some(x => x.id !== memberId && x.name === next)) {
      throw new HttpError(409, `群里已经有叫 ${next} 的成员`);
    }
    return tx(this.db, () => {
      this.db.prepare('UPDATE members SET name = ? WHERE group_id = ? AND id = ?').run(next, groupId, memberId);
      // Keep confirmed doc attribution in sync so renaming never locks the confirmer out of unconfirming.
      this.db.prepare('UPDATE group_docs SET confirmed_by = ? WHERE group_id = ? AND confirmed_by = ?').run(next, groupId, m.name);
      const notice = actor.id === memberId
        ? `${m.name} 将自己在本群的名称改为「${next}」`
        : `${actor.name} 将 ${m.name} 在本群的名称改为「${next}」`;
      return this.systemMessage(groupId, actor, notice);
    });
  }

  // ---- global default limits (inherited by groups without explicit per-group overrides) ----
  getGroupLimits(): GroupLimitDefaults {
    const rows = this.db.prepare(
      `SELECT key, value FROM settings WHERE key IN ('default_budget_usd', 'default_turn_budget_usd', 'default_max_rounds')`,
    ).all() as Row[];
    const map = new Map(rows.map(r => [String(r.key), String(r.value)]));
    const num = (key: string, fallback: number, max: number, int = false): number => {
      const raw = map.get(key);
      if (raw === undefined || !raw.trim()) return fallback;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0 || n > max) return fallback;
      return int ? Math.round(n) : n;
    };
    return {
      budgetUsd: num('default_budget_usd', DEFAULT_GROUP_BUDGET_USD, 10_000),
      turnBudgetUsd: num('default_turn_budget_usd', DEFAULT_TURN_BUDGET_USD, 10_000),
      maxRounds: num('default_max_rounds', MAX_AGENT_ROUNDS, MAX_ROUNDS_LIMIT, true),
    };
  }

  setGroupLimits(patch: Partial<GroupLimitDefaults>): { limits: GroupLimitDefaults; affectedGroupIds: string[] } {
    const cur = this.getGroupLimits();
    const next: GroupLimitDefaults = {
      budgetUsd: patch.budgetUsd !== undefined ? patch.budgetUsd : cur.budgetUsd,
      turnBudgetUsd: patch.turnBudgetUsd !== undefined ? patch.turnBudgetUsd : cur.turnBudgetUsd,
      maxRounds: patch.maxRounds !== undefined ? patch.maxRounds : cur.maxRounds,
    };
    const upsertSetting = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    tx(this.db, () => {
      if (patch.budgetUsd !== undefined) {
        upsertSetting.run('default_budget_usd', String(next.budgetUsd));
        this.db.prepare('UPDATE groups SET budget_usd = ? WHERE budget_custom = 0').run(next.budgetUsd);
      }
      if (patch.turnBudgetUsd !== undefined) {
        upsertSetting.run('default_turn_budget_usd', String(next.turnBudgetUsd));
        this.db.prepare('UPDATE groups SET turn_budget_usd = ? WHERE turn_budget_custom = 0').run(next.turnBudgetUsd);
      }
      if (patch.maxRounds !== undefined) upsertSetting.run('default_max_rounds', String(next.maxRounds));
    });
    const conds: string[] = [];
    if (patch.budgetUsd !== undefined && next.budgetUsd !== cur.budgetUsd) conds.push('budget_custom = 0');
    if (patch.turnBudgetUsd !== undefined && next.turnBudgetUsd !== cur.turnBudgetUsd) conds.push('turn_budget_custom = 0');
    if (patch.maxRounds !== undefined && next.maxRounds !== cur.maxRounds) conds.push('max_rounds IS NULL');
    const affectedGroupIds = conds.length
      ? (this.db.prepare(`SELECT id FROM groups WHERE ${conds.join(' OR ')}`).all() as Row[]).map(r => String(r.id))
      : [];
    return { limits: next, affectedGroupIds };
  }

  getMaxRounds(groupId: string): number {
    const r = this.db.prepare('SELECT max_rounds FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    return r?.max_rounds != null ? Number(r.max_rounds) : this.getGroupLimits().maxRounds;
  }

  setBudget(groupId: string, usd: number | null, actor: Member): Message | null {
    const cur = this.db.prepare('SELECT budget_usd, budget_custom FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    if (!cur) return null;
    const wasCustom = Number(cur.budget_custom ?? 0) === 1;
    if (usd === null) {
      if (!wasCustom) return null;
      const eff = this.getGroupLimits().budgetUsd;
      this.db.prepare('UPDATE groups SET budget_usd = ?, budget_custom = 0 WHERE id = ?').run(eff, groupId);
      return this.systemMessage(groupId, actor, `${actor.name} 将本群预算恢复为跟随全局默认（${eff > 0 ? `$${eff}` : '不限'}）`);
    }
    if (wasCustom && Number(cur.budget_usd) === usd) return null;
    this.db.prepare('UPDATE groups SET budget_usd = ?, budget_custom = 1 WHERE id = ?').run(usd, groupId);
    return this.systemMessage(groupId, actor, usd > 0 ? `${actor.name} 将本群预算设为 $${usd}` : `${actor.name} 取消了本群的预算上限`);
  }

  // No notice: it changes nothing the AI members need to know about.
  setTurnBudget(groupId: string, usd: number | null): void {
    if (usd === null) {
      const eff = this.getGroupLimits().turnBudgetUsd;
      this.db.prepare('UPDATE groups SET turn_budget_usd = ?, turn_budget_custom = 0 WHERE id = ?').run(eff, groupId);
      return;
    }
    this.db.prepare('UPDATE groups SET turn_budget_usd = ?, turn_budget_custom = 1 WHERE id = ?').run(usd, groupId);
  }

  setMaxRounds(groupId: string, maxRounds: number | null, actor: Member): Message | null {
    const cur = this.db.prepare('SELECT max_rounds FROM groups WHERE id = ?').get(groupId) as Row | undefined;
    if (!cur) return null;
    if (maxRounds === null) {
      if (cur.max_rounds == null) return null;
      const eff = this.getGroupLimits().maxRounds;
      this.db.prepare('UPDATE groups SET max_rounds = NULL WHERE id = ?').run(groupId);
      return this.systemMessage(groupId, actor, `${actor.name} 将本群自主轮次上限恢复为跟随全局默认（${eff > 0 ? `${eff} 轮` : '不限'}）`);
    }
    if (cur.max_rounds != null && Number(cur.max_rounds) === maxRounds) return null;
    this.db.prepare('UPDATE groups SET max_rounds = ? WHERE id = ?').run(maxRounds, groupId);
    return this.systemMessage(groupId, actor, maxRounds > 0 ? `${actor.name} 将本群自主轮次上限设为 ${maxRounds} 轮` : `${actor.name} 取消了本群的自主轮次上限`);
  }

  // ---- permissions ----
  permission(groupId: string): PermissionTier {
    return ((this.db.prepare('SELECT permission FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.permission as PermissionTier) ?? 'default';
  }

  setPermission(groupId: string, tier: PermissionTier, actor: Member): Message {
    this.db.prepare('UPDATE groups SET permission = ? WHERE id = ?').run(tier, groupId);
    return this.systemMessage(groupId, actor, `${actor.name} 将本群权限设为「${PERMISSION_TIERS[tier].label}」`);
  }

  // What the owner may do on its own; reported in the chat like the permission tier.
  setOwnerPowers(groupId: string, p: { ownerInvite?: OwnerPolicy; ownerCreate?: OwnerPolicy; listen?: boolean }, actor: Member): Message[] {
    const label: Record<OwnerPolicy, string> = { allow: '允许', approve: '需要批准', deny: '不允许' };
    const out: Message[] = [];
    const g = this.getGroup(groupId, '');
    if (p.ownerInvite && p.ownerInvite !== g.ownerInvite) {
      this.db.prepare('UPDATE groups SET owner_invite = ? WHERE id = ?').run(p.ownerInvite, groupId);
      out.push(this.systemMessage(groupId, actor, `${actor.name} 将「群主拉入 AI 成员」设为${label[p.ownerInvite]}`));
    }
    if (p.ownerCreate && p.ownerCreate !== g.ownerCreate) {
      this.db.prepare('UPDATE groups SET owner_create = ? WHERE id = ?').run(p.ownerCreate, groupId);
      out.push(this.systemMessage(groupId, actor, `${actor.name} 将「群主创建 AI 成员」设为${label[p.ownerCreate]}`));
    }
    if (p.listen !== undefined && p.listen !== g.listen) {
      this.db.prepare('UPDATE groups SET listen = ? WHERE id = ?').run(p.listen ? 1 : 0, groupId);
      out.push(this.systemMessage(groupId, actor, `${actor.name} ${p.listen ? '打开' : '关闭'}了群主旁听`));
    }
    return out;
  }

  setContext(memberId: string, c: ContextUse | null): void {
    this.db.prepare('UPDATE members SET context = ? WHERE id = ?').run(c ? JSON.stringify(c) : null, memberId);
  }

  // A member created by the owner was saved to a file: from now on it follows the file.
  linkDefinition(memberId: string, defId: string, snapshot: DefSnapshot): void {
    this.db.prepare('UPDATE members SET def_id = ?, def_snapshot = ?, description = NULL WHERE id = ?').run(defId, JSON.stringify(snapshot), memberId);
  }

  listRules(groupId: string): string[] {
    return (this.db.prepare('SELECT rule FROM group_rules WHERE group_id = ? ORDER BY created_at').all(groupId) as Row[]).map(r => String(r.rule));
  }

  addRule(groupId: string, rule: string, actor: Member): Message | null {
    const res = this.db.prepare('INSERT OR IGNORE INTO group_rules (group_id, rule, created_by, created_at) VALUES (?, ?, ?, ?)')
      .run(groupId, rule, actor.name, Date.now());
    return res.changes ? this.systemMessage(groupId, actor, `${actor.name} 设置本群始终允许「${rule}」`) : null;
  }

  removeRule(groupId: string, rule: string, actor: Member): Message | null {
    const res = this.db.prepare('DELETE FROM group_rules WHERE group_id = ? AND rule = ?').run(groupId, rule);
    return res.changes ? this.systemMessage(groupId, actor, `${actor.name} 取消了本群对「${rule}」的始终允许`) : null;
  }

  audit(groupId: string, e: Omit<AuditEntry, 'id' | 'createdAt'>): number {
    const r = this.db.prepare(
      `INSERT INTO audit (group_id, member_id, tool, detail, level, reason, decision, decided_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    ).get(groupId, e.memberId, e.tool, e.detail.slice(0, 2000), e.level, e.reason, e.decision, e.decidedBy, Date.now()) as Row;
    return Number(r.id);
  }

  settleAudit(id: number, decision: AuditDecision, decidedBy: string | null): void {
    this.db.prepare('UPDATE audit SET decision = ?, decided_by = ? WHERE id = ?').run(decision, decidedBy, id);
  }

  listAudit(groupId: string, limit = 100): AuditEntry[] {
    return (this.db.prepare('SELECT * FROM audit WHERE group_id = ? ORDER BY id DESC LIMIT ?').all(groupId, limit) as Row[]).map(r => ({
      id: Number(r.id), memberId: (r.member_id as string | null) ?? null, tool: String(r.tool), detail: String(r.detail),
      level: String(r.level), reason: String(r.reason), decision: r.decision as AuditDecision,
      decidedBy: (r.decided_by as string | null) ?? null, createdAt: Number(r.created_at),
    }));
  }

  // Every approval in a group, oldest first (pending and decided), for the approvals panel.
  listApprovals(groupId: string, limit = 200): Approval[] {
    return (this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND json_extract(meta, '$.approval') IS NOT NULL ORDER BY id DESC LIMIT ?`).all(groupId, limit) as Row[])
      .map(toMessage).reverse().map(m => ({ ...m.meta.approval!, createdAt: m.createdAt }));
  }

  pendingApprovalsIn(groupId: string): Message[] {
    return (this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND json_extract(meta, '$.approval.state') = 'pending'`).all(groupId) as Row[]).map(toMessage);
  }

  // ---- notifications ----
  // One notification per person @-mentioned in a finished message (never for
  // the person who wrote it). Safe to call repeatedly for the same message.
  notifyFromMessage(msg: Message): { userId: string; notification: AppNotification }[] {
    if (msg.status !== 'done' || !msg.mentions.length) return [];
    const members = this.members(msg.groupId);
    const sender = members.find(m => m.id === msg.senderId);
    const group = this.db.prepare('SELECT name FROM groups WHERE id = ?').get(msg.groupId) as Row | undefined;
    const gname = String(group?.name ?? '');
    const a = msg.meta.approval;
    const kind: NotificationKind = a ? 'approval' : msg.body.startsWith('✅') ? 'done' : msg.body.startsWith('⏸') ? 'paused'
      : /^[⚠⏳]/u.test(msg.body) ? 'alert' : msg.body.startsWith('⏰') ? 'reminder' : 'mention';
    const agentName = a ? members.find(m => m.id === a.memberId)?.name ?? 'AI' : '';
    const title = {
      approval: a?.kind === 'member' ? `👑 ${gname}：群主 ${agentName} 想${a.tool}` : `🛡 ${gname}：${agentName} 请求执行 ${a?.tool ?? ''}`,
      done: `✅ ${gname} 已完成，请验收`,
      paused: `⏸ ${gname} 已暂停`,
      alert: `⚠ ${gname} 需要你处理`,
      reminder: `⏰ ${gname} 还在等你回复`,
      mention: `${gname} · ${sender?.name ?? '系统'} @了你`,
    }[kind];
    const att = !a && msg.meta.attachments?.length ? attachmentSummary(msg.meta.attachments) : '';
    const rawBody = a
      ? `${a.reason ? a.reason + '：' : ''}${a.detail}`
      : [msg.body, att].filter(Boolean).join(' ');
    const body = rawBody.replace(/\s+/g, ' ').trim().slice(0, 200);
    const out: { userId: string; notification: AppNotification }[] = [];
    for (const m of members) {
      if (m.kind !== 'human' || !m.userId || !msg.mentions.includes(m.id) || m.userId === sender?.userId) continue;
      const r = this.db.prepare(
        `INSERT OR IGNORE INTO notifications (user_id, group_id, message_id, kind, title, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      ).get(m.userId, msg.groupId, msg.id, kind, title, body, Date.now()) as Row | undefined;
      if (r) out.push({ userId: m.userId, notification: toNotification(r) });
    }
    return out;
  }

  listNotifications(userId: string, limit = 50): { notifications: AppNotification[]; unread: number } {
    const rows = this.db.prepare('SELECT * FROM notifications WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, limit) as Row[];
    return { notifications: rows.map(toNotification), unread: this.unreadNotifications(userId) };
  }

  unreadNotifications(userId: string): number {
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0').get(userId) as Row).n);
  }

  // Mark notifications read; returns the affected ids per user.
  markNotificationsRead(where: { userId?: string; ids?: number[]; groupId?: string; upToMessageId?: number; messageId?: number }): Map<string, number[]> {
    const cond: string[] = ['read = 0'];
    const args: (string | number)[] = [];
    if (where.userId) { cond.push('user_id = ?'); args.push(where.userId); }
    if (where.ids) {
      if (!where.ids.length) return new Map();
      cond.push(`id IN (${where.ids.map(() => '?').join(',')})`); args.push(...where.ids);
    }
    if (where.groupId) { cond.push('group_id = ?'); args.push(where.groupId); }
    if (where.upToMessageId !== undefined) { cond.push('message_id <= ?'); args.push(where.upToMessageId); }
    if (where.messageId !== undefined) { cond.push('message_id = ?'); args.push(where.messageId); }
    const rows = this.db.prepare(`UPDATE notifications SET read = 1 WHERE ${cond.join(' AND ')} RETURNING id, user_id`).all(...args) as Row[];
    const byUser = new Map<string, number[]>();
    for (const r of rows) byUser.set(String(r.user_id), [...(byUser.get(String(r.user_id)) ?? []), Number(r.id)]);
    return byUser;
  }

  // ---- worktrees ----
  listWorktrees(groupId: string): WorktreeInfo[] {
    return (this.db.prepare('SELECT * FROM worktrees WHERE group_id = ? ORDER BY rowid').all(groupId) as Row[]).map(toWorktree);
  }

  getWorktree(memberId: string, repo: string): (WorktreeInfo & { conflictFiles: string[] }) | null {
    const r = this.db.prepare('SELECT * FROM worktrees WHERE member_id = ? AND repo = ?').get(memberId, repo) as Row | undefined;
    return r ? { ...toWorktree(r), conflictFiles: JSON.parse(String(r.conflict_files)) as string[] } : null;
  }

  deleteWorktree(memberId: string, repo: string): void {
    this.db.prepare('DELETE FROM worktrees WHERE member_id = ? AND repo = ?').run(memberId, repo);
  }

  // Insert or update; fields not given keep their stored value.
  saveWorktree(w: WorktreeSave): void {
    const cur = this.getWorktree(w.memberId, w.repo);
    const v = {
      state: w.state ?? cur?.state ?? 'clean', note: w.note ?? cur?.note ?? '',
      mergeTarget: w.mergeTarget ?? cur?.mergeTarget ?? 'main',
      conflictFiles: w.conflictFiles ?? cur?.conflictFiles ?? [],
      lastMergeSha: w.lastMergeSha !== undefined ? w.lastMergeSha : cur?.lastMergeSha ?? null,
      lastMergeAt: w.lastMergeAt !== undefined ? w.lastMergeAt : cur?.lastMergeAt ?? null,
      lastMergeFiles: w.lastMergeFiles ?? cur?.lastMergeFiles ?? 0,
    };
    this.db.prepare(
      `INSERT INTO worktrees (member_id, group_id, repo, path, branch, merge_target, state, note, conflict_files, last_merge_sha, last_merge_at, last_merge_files)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (member_id, repo) DO UPDATE SET path = excluded.path, branch = excluded.branch, merge_target = excluded.merge_target,
         state = excluded.state, note = excluded.note, conflict_files = excluded.conflict_files, last_merge_sha = excluded.last_merge_sha,
         last_merge_at = excluded.last_merge_at, last_merge_files = excluded.last_merge_files`,
    ).run(w.memberId, w.groupId, w.repo, w.path, w.branch, v.mergeTarget, v.state, v.note, JSON.stringify(v.conflictFiles),
      v.lastMergeSha, v.lastMergeAt, v.lastMergeFiles);
  }

  // ---- tasks ----
  listTasks(groupId: string): Task[] {
    return (this.db.prepare('SELECT * FROM tasks WHERE group_id = ? ORDER BY seq').all(groupId) as Row[]).map(r => ({
      id: Number(r.seq), title: String(r.title), assigneeId: (r.assignee_id as string | null) ?? null,
      mode: r.mode as Task['mode'], status: r.status as Task['status'], note: String(r.note),
      detail: String(r.detail ?? ''), files: JSON.parse(String(r.files ?? '[]')) as string[], phase: Number(r.phase ?? 0), updatedAt: Number(r.updated_at),
    }));
  }

  getTask(groupId: string, seq: number): Task {
    const t = this.listTasks(groupId).find(x => x.id === seq);
    if (!t) throw new HttpError(404, `任务 #${seq} 不存在`);
    return t;
  }

  // A task without a phase of its own belongs to the phase the group is in.
  createTasks(groupId: string, tasks: { title: string; assigneeId: string | null; mode: Task['mode']; detail?: string; files?: string[]; phase?: number }[]): Task[] {
    return tx(this.db, () => {
      let seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM tasks WHERE group_id = ?').get(groupId) as Row).n);
      const now = Date.now();
      const current = this.getPhase(groupId);
      const ins = this.db.prepare(
        'INSERT INTO tasks (group_id, seq, title, assignee_id, mode, detail, files, phase, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const created = tasks.map(t => { seq++; ins.run(groupId, seq, t.title, t.assigneeId, t.mode, t.detail ?? '', JSON.stringify(t.files ?? []), t.phase ?? current, now, now); return seq; });
      return this.listTasks(groupId).filter(t => created.includes(t.id));
    });
  }

  updateTask(groupId: string, seq: number, patch: Partial<Pick<Task, 'status' | 'assigneeId' | 'note' | 'title' | 'detail' | 'files'>>): Task {
    const t = this.getTask(groupId, seq);
    const next = { ...t, ...patch };
    this.db.prepare('UPDATE tasks SET title = ?, assignee_id = ?, status = ?, note = ?, detail = ?, files = ?, updated_at = ? WHERE group_id = ? AND seq = ?')
      .run(next.title, next.assigneeId, next.status, next.note, next.detail, JSON.stringify(next.files), Date.now(), groupId, seq);
    return this.getTask(groupId, seq);
  }

  // Groups the user belongs to, newest activity first.
  listGroups(viewerId: string): Group[] {
    const ids = this.db.prepare(
      `SELECT g.id FROM groups g JOIN members m ON m.group_id = g.id AND m.user_id = ?
       ORDER BY COALESCE((SELECT MAX(COALESCE(updated_at, created_at)) FROM messages WHERE group_id = g.id), g.created_at) DESC`,
    ).all(viewerId) as Row[];
    return ids.map(r => this.getGroup(String(r.id), viewerId));
  }

  createGroup(input: { folderId?: string | null; name: string; permission?: PermissionTier; featureBranch?: string; collabFlow?: boolean },
    creator: { id: string; name: string; displayName?: string; description?: string | null; userDescription?: string }): string {
    const folderId = input.folderId ?? null;
    if (folderId) this.getFolder(creator.id, folderId);
    const id = randomUUID();
    const defaults = this.getGroupLimits();
    tx(this.db, () => {
      this.db.prepare('INSERT INTO groups (id, folder_id, name, permission, collab_flow, feature_branch, budget_usd, turn_budget_usd, budget_custom, turn_budget_custom, max_rounds, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)')
        .run(id, null, input.name, input.permission ?? 'default', input.collabFlow ? 1 : 0, input.featureBranch?.trim() ?? '', defaults.budgetUsd, defaults.turnBudgetUsd, creator.id, Date.now());
      if (folderId) {
        this.db.prepare('INSERT INTO user_group_folders (user_id, group_id, folder_id) VALUES (?, ?, ?)').run(creator.id, id, folderId);
      }
      const m = this.insertHuman(id, { id: creator.id, name: creator.displayName?.trim() || creator.name, description: creator.description, userDescription: creator.userDescription });
      this.systemMessage(id, m, `${m.name} 创建了群聊`);
    });
    return id;
  }

  setGroupFolder(userId: string, groupId: string, folderId: string | null): void {
    if (folderId) {
      this.getFolder(userId, folderId);
      this.db.prepare(
        `INSERT INTO user_group_folders (user_id, group_id, folder_id) VALUES (?, ?, ?)
         ON CONFLICT (user_id, group_id) DO UPDATE SET folder_id = excluded.folder_id`,
      ).run(userId, groupId, folderId);
    } else {
      this.db.prepare('DELETE FROM user_group_folders WHERE user_id = ? AND group_id = ?').run(userId, groupId);
    }
  }

  setCollabFlow(groupId: string, enabled: boolean, actor: Member): Message {
    this.db.prepare('UPDATE groups SET collab_flow = ? WHERE id = ?').run(enabled ? 1 : 0, groupId);
    return this.systemMessage(groupId, actor, enabled ? `${actor.name} 开启了四阶段协作流程` : `${actor.name} 关闭了四阶段协作流程`);
  }

  setFeatureBranch(groupId: string, branch: string, actor: Member): Message {
    this.db.prepare('UPDATE groups SET feature_branch = ? WHERE id = ?').run(branch.trim(), groupId);
    return this.systemMessage(groupId, actor, branch.trim() ? `${actor.name} 把本群的功能分支设为 ${branch.trim()}` : `${actor.name} 清空了本群的功能分支名`);
  }

  renameGroup(id: string, name: string, actor: Member): Message {
    const res = this.db.prepare('UPDATE groups SET name = ? WHERE id = ?').run(name, id);
    if (res.changes === 0) throw new HttpError(404, '群聊不存在');
    return this.systemMessage(id, actor, `${actor.name} 将群名修改为「${name}」`);
  }

  // A system notice caused by `actor`: it is never unread for the actor.
  private systemMessage(groupId: string, actor: Member, body: string): Message {
    const msg = this.insertMessage(groupId, null, 'system', body, []);
    this.markRead(groupId, actor.id, msg.id);
    return msg;
  }

  // New members start "caught up": history from before they joined is not unread.
  private insertHuman(groupId: string, user: { id: string; name: string; description?: string | null; userDescription?: string }): Member {
    const id = randomUUID();
    const last = this.db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM messages WHERE group_id = ?').get(groupId) as Row;
    const cleaned = user.description === undefined || user.description === null ? null : cleanDesc(user.description);
    const acctDesc = cleanDesc(user.userDescription ?? '');
    const storedDesc = cleaned === null
      ? null
      : (acctDesc ? (cleaned === acctDesc ? null : cleaned) : (cleaned || null));
    this.db.prepare('INSERT INTO members (id, group_id, kind, user_id, name, description, last_read_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, groupId, 'human', user.id, user.name, storedDesc, Number(last.m));
    return this.getMember(groupId, id);
  }

  addHumans(groupId: string, users: { id: string; name: string; description?: string | null; userDescription?: string }[], actor: Member): Message[] {
    return tx(this.db, () => users.filter(u => !this.memberForUser(groupId, u.id)).map(u => {
      this.insertHuman(groupId, u);
      return this.systemMessage(groupId, actor, `${actor.name} 邀请 ${u.name} 加入了群聊`);
    }));
  }

  // ---- agents ----
  // A new agent starts with last_seen_id = 0, so its first turn sees the history.
  // `picks` are already resolved against the model catalog.
  // A pick is a bare model (member named after it) or a definition file
  // (member named as the file says).
  // quiet: the caller posts its own notice (the owner pulling someone in).
  // A pick may also be an instance of a personal AI: it keeps the agent it
  // came from and the folder plan fixed at that moment.
  addAgents(groupId: string, picks: AgentPick[], actor: Member, quiet = false): Message[] {
    const existing = new Set(this.members(groupId).map(m => m.name));
    const fresh: AgentPick[] = [];
    for (const p of picks) {
      const nm = p.name?.trim() || p.def?.snapshot.name || p.model.id;
      if (existing.has(nm)) continue;
      existing.add(nm);
      fresh.push(p);
    }
    return tx(this.db, () => fresh.map(p => {
      const model = p.model;
      const name = p.name?.trim() || p.def?.snapshot.name || model.id;
      const effort = model.efforts.length ? p.effort || p.def?.snapshot.effort || model.defaultEffort : '';
      if (model.efforts.length && !model.efforts.includes(effort)) throw new HttpError(400, `${model.id} 不支持 effort ${effort}`);
      // A face of its own unless its definition names one; read inside the loop so several new members differ.
      const avatar = p.def?.snapshot.avatar ? '' : this.pickAvatar(groupId, name, new Set(this.members(groupId).map(m => m.avatar).filter(Boolean)));
      const id = randomUUID();
      const addedBy = p.addedBy ?? p.def?.snapshot.addedBy ?? (actor.userId ?? null);
      const nodeId = p.nodeId ?? null;
      const snapshot = p.def ? { ...p.def.snapshot, name } : null;
      const ceiling = p.ceiling ?? null;
      const shareDiff = p.shareDiff === undefined ? (nodeId ? 0 : 1) : (p.shareDiff ? 1 : 0);
      const groupBudgetUsd = p.groupBudgetUsd ?? 0;
      const cleanedDesc = p.description === undefined || p.description === null ? null : cleanDesc(p.description);
      const description = cleanedDesc === null
        ? null
        : (p.def ? cleanedDesc : (cleanedDesc || null));
      this.db.prepare('INSERT INTO members (id, group_id, kind, name, model, runtime, effort, def_id, def_snapshot, effort_set, avatar, node_id, added_by, ceiling, share_diff, group_budget_usd, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, groupId, 'agent', name, model.model, model.runtime, effort, p.def?.id ?? null,
          snapshot ? JSON.stringify(snapshot) : null, p.def && p.effort ? 1 : 0, avatar, nodeId, addedBy, ceiling, shareDiff, groupBudgetUsd, description);
      if (p.dirs?.length) {
        this.writeMemberDirs(groupId, id, p.dirs);
        if (addedBy) this.rememberDirs(addedBy, p.dirs, nodeId ?? '');
      }
      const how = p.def ? `（${model.id}${effort ? ' · ' + effort : ''}）` : '';
      return quiet ? [] : [this.systemMessage(groupId, actor, `${actor.name} 邀请 ${name}${how} 加入了群聊`)];
    }).flat());
  }

  // The definition file was read again for a turn: remember it, and run what it says.
  updateAgentDef(memberId: string, snapshot: DefSnapshot, model: AgentModel, effort: string): void {
    this.db.prepare(`UPDATE members SET def_snapshot = ?, model = ?, runtime = ?, effort = CASE WHEN effort_set = 1 THEN effort ELSE ? END WHERE id = ?`)
      .run(JSON.stringify(snapshot), model.model, model.runtime, effort, memberId);
  }

  setEffort(groupId: string, memberId: string, effort: string, actor: Member, model?: AgentModel): Message {
    const m = this.getMember(groupId, memberId);
    if (m.kind !== 'agent') model = undefined;
    if (!model) throw new HttpError(400, '只有 AI 成员可以设置 effort');
    if (!model.efforts.includes(effort)) throw new HttpError(400, `${m.name} 不支持 effort ${effort}`);
    this.db.prepare('UPDATE members SET effort = ?, effort_set = 1 WHERE id = ?').run(effort, memberId);
    return this.systemMessage(groupId, actor, `${actor.name} 将 ${m.name} 的 effort 调整为 ${effort}`);
  }

  getAgent(memberId: string): AgentRow {
    const r = this.db.prepare(`SELECT ${MEMBER_COLS}, group_id, session_id, last_seen_id, effort_set, tools_rev FROM members WHERE id = ? AND kind = 'agent'`)
      .get(memberId) as Row | undefined;
    if (!r) throw new HttpError(404, 'AI 成员不存在');
    return {
      ...toMember(r), groupId: String(r.group_id), sessionId: (r.session_id as string | null) ?? null, lastSeenId: Number(r.last_seen_id),
      defId: (r.def_id as string | null) ?? null, snapshot: snapshotOf(r), effortSet: Number(r.effort_set) === 1, toolsRev: Number(r.tools_rev ?? 0),
    };
  }

  // A new session began with this revision of the group tools.
  setToolsRev(memberId: string, rev: number): void {
    this.db.prepare('UPDATE members SET tools_rev = ? WHERE id = ?').run(rev, memberId);
  }

  setAgentState(memberId: string, state: Member['state']): void {
    this.db.prepare('UPDATE members SET state = ? WHERE id = ?').run(state, memberId);
  }

  setAgentSession(memberId: string, sessionId: string | null): void {
    this.db.prepare('UPDATE members SET session_id = ? WHERE id = ?').run(sessionId, memberId);
  }

  setLastSeen(memberId: string, seq: number): void {
    this.db.prepare('UPDATE members SET last_seen_id = MAX(last_seen_id, ?) WHERE id = ?').run(seq, memberId);
  }

  // Move an agent's read position back (or reset to 0 on session reset).
  resetLastSeen(memberId: string, seq: number): void {
    this.db.prepare('UPDATE members SET last_seen_id = ? WHERE id = ?').run(seq, memberId);
  }

  private nextSeq(groupId: string): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS s FROM messages WHERE group_id = ?').get(groupId) as Row;
    return Number(r.s);
  }

  messageSeq(id: number): number {
    const r = this.db.prepare('SELECT seq FROM messages WHERE id = ?').get(id) as Row | undefined;
    return r?.seq == null ? 0 : Number(r.seq);
  }

  lastHumanMessageId(groupId: string): number {
    return Number((this.db.prepare(
      `SELECT COALESCE(MAX(m.id), 0) AS id FROM messages m JOIN members s ON s.id = m.sender_id
       WHERE m.group_id = ? AND s.kind = 'human'`,
    ).get(groupId) as Row).id);
  }

  // Finished chat messages after `afterSeq` (approval cards are not chat).
  countChatAfterSeq(groupId: string, afterSeq: number): number {
    return Number((this.db.prepare(`SELECT COUNT(*) c FROM messages WHERE group_id = ? AND seq > ? AND status != 'streaming' AND ${CHAT}`)
      .get(groupId, afterSeq) as Row).c);
  }

  // Finished chat messages after completion sequence `afterSeq` (newest `limit`), oldest first.
  messagesAfterSeq(groupId: string, afterSeq: number, limit: number): { messages: Message[]; maxSeq: number } {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND seq > ? AND status != 'streaming' AND ${CHAT} ORDER BY seq DESC LIMIT ?`,
    ).all(groupId, afterSeq, limit) as Row[];
    const maxSeq = rows.length ? Number(rows[0]!.seq) : afterSeq;
    return { messages: rows.map(toMessage).reverse(), maxSeq };
  }

  // One finished chat message of this group, or null (another group's id, an approval card).
  chatMessage(groupId: string, id: number): Message | null {
    const r = this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND id = ? AND status != 'streaming' AND ${CHAT}`).get(groupId, id) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  messagesAfter(groupId: string, afterId: number, limit: number): Message[] {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND id > ? AND status != 'streaming' AND ${CHAT} ORDER BY id DESC LIMIT ?`,
    ).all(groupId, afterId, limit) as Row[];
    return rows.map(toMessage).reverse();
  }

  // Finished messages before `beforeId` (newest `limit`), oldest first.
  messagesBefore(groupId: string, beforeId: number, limit: number): Message[] {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND id < ? AND status != 'streaming' AND ${CHAT} ORDER BY id DESC LIMIT ?`,
    ).all(groupId, beforeId, limit) as Row[];
    return rows.map(toMessage).reverse();
  }

  getRounds(groupId: string): number {
    return Number((this.db.prepare('SELECT agent_rounds AS n FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.n ?? 0);
  }

  setRounds(groupId: string, n: number): void {
    this.db.prepare('UPDATE groups SET agent_rounds = ? WHERE id = ?').run(n, groupId);
  }

  // An agent's reply starts empty and streaming; the runner fills it in.
  startAgentMessage(groupId: string, memberId: string): Message {
    const r = this.db.prepare(
      `INSERT INTO messages (group_id, sender_id, kind, body, mentions, status, meta, created_at)
       VALUES (?, ?, 'text', '', '[]', 'streaming', '{}', ?) RETURNING *`,
    ).get(groupId, memberId, Date.now()) as Row;
    return toMessage(r);
  }

  // Remove a group and everything in it (members, messages, tasks, rules,
  // audit, notifications, worktree records: all cascade). Returns the users
  // who were in it.
  deleteGroup(groupId: string): string[] {
    const users = (this.db.prepare('SELECT user_id FROM members WHERE group_id = ? AND user_id IS NOT NULL').all(groupId) as Row[]).map(r => String(r.user_id));
    this.db.prepare('DELETE FROM groups WHERE id = ?').run(groupId);
    return users;
  }

  // Only for a reply that turned out to be nothing (the owner passed while listening in).
  deleteMessage(id: number): void {
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }

  // Persist the final state of a message. Mentions are parsed from the final body.
  // Assigns the completion sequence (seq) once, when the message leaves streaming,
  // and updates incremental group/member spend counters atomically.
  finishMessage(msg: Message): Message {
    return tx(this.db, () => {
      const mentions = msg.status === 'done' ? this.parseMentions(msg.groupId, msg.body).filter(id => id !== msg.senderId) : [];
      const prev = this.db.prepare(`SELECT status, COALESCE(json_extract(meta, '$.costUsd'), 0) AS c, sender_id FROM messages WHERE id = ?`).get(msg.id) as Row | undefined;
      // Streaming snapshots never credit spend counters; treat their prior cost as 0.
      const prevCost = prev?.status === 'streaming' ? 0 : Number(prev?.c ?? 0);
      const delta = Number(msg.meta.costUsd ?? 0) - prevCost;
      const seq = this.nextSeq(msg.groupId);
      const r = this.db.prepare('UPDATE messages SET body = ?, status = ?, meta = ?, mentions = ?, updated_at = ?, seq = COALESCE(seq, ?) WHERE id = ? RETURNING *')
        .get(msg.body, msg.status, JSON.stringify(msg.meta), JSON.stringify(mentions), Date.now(), seq, msg.id) as Row;
      if (delta !== 0) {
        this.db.prepare('UPDATE groups SET spent_usd = spent_usd + ? WHERE id = ?').run(delta, msg.groupId);
        const senderId = msg.senderId ?? (prev?.sender_id as string | null) ?? null;
        if (senderId) this.db.prepare('UPDATE members SET spent_usd = spent_usd + ? WHERE id = ?').run(delta, senderId);
      }
      return toMessage(r);
    });
  }

  // A reply still streaming: keep what it has so far, so a restart does not lose it.
  // Strip costUsd so partial snapshots never confuse incremental spend accounting.
  saveStreaming(msg: Message): void {
    const { costUsd: _c, ...meta } = msg.meta;
    this.db.prepare(`UPDATE messages SET body = ?, meta = ? WHERE id = ? AND status = 'streaming'`).run(msg.body, JSON.stringify(meta), msg.id);
  }

  // A notice from the system. `mentions` (member ids) notify those people and,
  // for humans, put the group in "needs you".
  systemNotice(groupId: string, body: string, mentions: string[] = [], meta: MessageMeta = {}): Message {
    return this.insertMessage(groupId, null, 'system', body, mentions, meta);
  }

  // ---- approvals ----
  // The approval card @-mentions the app owner so they get notified.
  createApproval(groupId: string, a: Omit<Approval, 'id' | 'state'>): Message {
    const agent = this.getMember(groupId, a.memberId);
    const approvers = new Set(this.approversFor(groupId, a.memberId));
    const owners = this.members(groupId).filter(m => m.kind === 'human' && m.userId && approvers.has(m.userId)).map(m => m.id);
    const approval: Approval = { ...a, id: randomUUID(), state: 'pending' };
    const r = this.db.prepare(
      `INSERT INTO messages (group_id, sender_id, kind, body, mentions, status, meta, created_at)
       VALUES (?, NULL, 'system', ?, ?, 'done', ?, ?) RETURNING *`,
    ).get(groupId, a.kind === 'member' ? `群主 ${agent.name} 想${a.tool}，等你批准` : `${agent.name} 请求执行：${a.tool}`, JSON.stringify(owners), JSON.stringify({ approval }), Date.now()) as Row;
    return toMessage(r);
  }

  approvalMessage(approvalId: string): Message | null {
    const r = this.db.prepare(`SELECT * FROM messages WHERE json_extract(meta, '$.approval.id') = ?`).get(approvalId) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  // Only a pending approval can change state; returns null if it already moved on.
  decideApproval(approvalId: string, state: 'allowed' | 'denied' | 'expired', decidedBy?: string, always = false): Message | null {
    const msg = this.approvalMessage(approvalId);
    if (!msg?.meta.approval || msg.meta.approval.state !== 'pending') return null;
    const meta = { ...msg.meta, approval: { ...msg.meta.approval, state, ...(decidedBy ? { decidedBy } : {}), ...(always ? { always } : {}) } };
    const r = this.db.prepare('UPDATE messages SET meta = ?, updated_at = ? WHERE id = ? RETURNING *').get(JSON.stringify(meta), Date.now(), msg.id) as Row;
    return toMessage(r);
  }

  // ---- questions (ask_human) ----

  getMessage(id: number): Message | null {
    const r = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  pendingQuestionsIn(groupId: string): PendingQuestion[] {
    return (this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND json_extract(meta, '$.question.state') = 'pending' ORDER BY id`).all(groupId) as Row[])
      .map(r => { const m = toMessage(r); return { ...m.meta.question!, messageId: m.id }; });
  }

  // Only a pending question can be answered (two people answering at once: the first wins).
  settleQuestion(messageId: number, state: 'answered' | 'skipped', answer?: Question['answer']): Message | null {
    const msg = this.getMessage(messageId);
    const q = msg?.meta.question;
    if (!msg || !q) return null;
    const meta = { ...msg.meta, question: { ...q, state, ...(answer ? { answer } : {}) } };
    const r = this.db.prepare(`UPDATE messages SET meta = ?, updated_at = ? WHERE id = ? AND json_extract(meta, '$.question.state') = 'pending' RETURNING *`)
      .get(JSON.stringify(meta), Date.now(), messageId) as Row | undefined;
    return r ? toMessage(r) : null;
  }

  // ---- goal and decisions ----

  setGoal(groupId: string, goal: string, by: string): Message | null {
    const prev = String((this.db.prepare('SELECT goal FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.goal ?? '');
    if (prev === goal) return null;
    this.db.prepare('UPDATE groups SET goal = ? WHERE id = ?').run(goal, groupId);
    return this.systemNotice(groupId, goal ? `🎯 ${by} 把群目标改为：${goal}` : `🎯 ${by} 清空了群目标`);
  }

  getPhase(groupId: string): number {
    return Number((this.db.prepare('SELECT phase FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.phase ?? 0);
  }

  isCollabFlow(groupId: string): boolean {
    return Number((this.db.prepare('SELECT collab_flow FROM groups WHERE id = ?').get(groupId) as Row | undefined)?.collab_flow ?? 0) === 1;
  }

  // Groups with the 4-phase collaboration flow enabled: move the group to a phase.
  setPhase(groupId: string, phase: number, by: string): Message | null {
    if (!Number.isInteger(phase) || phase < 0 || phase > COLLAB_PHASES.length) throw new HttpError(400, `阶段是 1 到 ${COLLAB_PHASES.length}`);
    if (!this.isCollabFlow(groupId)) throw new HttpError(400, '本群尚未开启四阶段协作流程');
    if (this.getPhase(groupId) === phase) return null;
    this.db.prepare('UPDATE groups SET phase = ? WHERE id = ?').run(phase, groupId);
    return this.systemNotice(groupId, phase ? `🚩 ${by} 把本群推进到阶段 ${phaseName(phase)}` : `🚩 ${by} 清除了本群的阶段`);
  }

  recordDecision(groupId: string, text: string, by: string): Message {
    return this.systemNotice(groupId, `📌 已定：${text}（${by}）`, [], { decision: { text, by } });
  }

  // ---- shared documents (M12e) ----

  listDocs(groupId: string): GroupDocInfo[] {
    return (this.db.prepare('SELECT * FROM group_docs WHERE group_id = ? ORDER BY path').all(groupId) as Row[]).map(toDocInfo);
  }

  getDoc(groupId: string, raw: string): GroupDoc | null {
    const r = this.db.prepare('SELECT * FROM group_docs WHERE group_id = ? AND path = ?').get(groupId, docPath(raw)) as Row | undefined;
    return r ? { ...toDocInfo(r), body: String(r.body) } : null;
  }

  // Every document's current text: what an AI's computer mirrors each turn.
  allDocs(groupId: string): GroupDoc[] {
    return (this.db.prepare('SELECT * FROM group_docs WHERE group_id = ? ORDER BY path').all(groupId) as Row[])
      .map(r => ({ ...toDocInfo(r), body: String(r.body) }));
  }

  // One earlier revision's text (the current one when rev is the latest).
  docRev(groupId: string, raw: string, rev: number): GroupDoc | null {
    const doc = this.getDoc(groupId, raw);
    if (!doc || rev === doc.rev) return doc;
    const r = this.db.prepare('SELECT v.* FROM group_doc_revs v JOIN group_docs d ON d.id = v.doc_id WHERE d.group_id = ? AND d.path = ? AND v.rev = ?')
      .get(groupId, doc.path, rev) as Row | undefined;
    return r ? { ...doc, rev, body: String(r.body), note: String(r.note), by: String(r.author), size: String(r.body).length, updatedAt: Number(r.created_at) } : null;
  }

  docRevs(groupId: string, raw: string): GroupDocRev[] {
    return (this.db.prepare(`SELECT v.rev, v.note, v.author, length(v.body) size, v.created_at FROM group_doc_revs v JOIN group_docs d ON d.id = v.doc_id
      WHERE d.group_id = ? AND d.path = ? ORDER BY v.rev DESC`).all(groupId, docPath(raw)) as Row[])
      .map(r => ({ rev: Number(r.rev), note: String(r.note), by: String(r.author), size: Number(r.size), createdAt: Number(r.created_at) }));
  }

  // A new revision (or the first). Same text as now: nothing changes. The
  // confirmation stays on the revision people confirmed: a change after it
  // shows as "confirmed v2, now v3" until someone confirms again.
  writeDoc(groupId: string, raw: string, body: string, note: string, by: string): { doc: GroupDoc; changed: boolean; created: boolean } {
    const path = docPath(raw);
    if (body.length > DOC_LIMITS.body) throw new HttpError(400, `资料太长：最多 ${DOC_LIMITS.body} 字`);
    return tx(this.db, () => {
      const prev = this.getDoc(groupId, path);
      if (prev && prev.body === body) return { doc: prev, changed: false, created: false };
      const others = Number((this.db.prepare('SELECT COALESCE(SUM(length(body)), 0) n, COUNT(*) c FROM group_docs WHERE group_id = ? AND path != ?').get(groupId, path) as Row).n);
      if (others + body.length > DOC_LIMITS.perGroup) throw new HttpError(400, `本群资料总量最多 ${DOC_LIMITS.perGroup} 字，删掉一些旧资料再写`);
      if (!prev && this.listDocs(groupId).length >= DOC_LIMITS.docs) throw new HttpError(400, `本群最多 ${DOC_LIMITS.docs} 份资料`);
      const now = Date.now();
      const rev = (prev?.rev ?? 0) + 1;
      const clean = note.trim().replace(/\s+/g, ' ').slice(0, 300);
      if (prev) {
        this.db.prepare('UPDATE group_docs SET rev = ?, body = ?, note = ?, author = ?, updated_at = ? WHERE group_id = ? AND path = ?')
          .run(rev, body, clean, by, now, groupId, path);
      } else {
        this.db.prepare('INSERT INTO group_docs (group_id, path, rev, body, note, author, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(groupId, path, rev, body, clean, by, now);
      }
      const id = Number((this.db.prepare('SELECT id FROM group_docs WHERE group_id = ? AND path = ?').get(groupId, path) as Row).id);
      this.db.prepare('INSERT INTO group_doc_revs (doc_id, rev, body, note, author, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, rev, body, clean, by, now);
      return { doc: this.getDoc(groupId, path)!, changed: true, created: !prev };
    });
  }

  // People confirm the current revision (or take the confirmation back).
  confirmDoc(groupId: string, raw: string, by: string | null): GroupDoc {
    const doc = this.getDoc(groupId, raw);
    if (!doc) throw new HttpError(404, '没有这份资料');
    this.db.prepare('UPDATE group_docs SET confirmed_rev = ?, confirmed_by = ?, confirmed_at = ? WHERE group_id = ? AND path = ?')
      .run(by ? doc.rev : null, by, by ? Date.now() : null, groupId, doc.path);
    return this.getDoc(groupId, doc.path)!;
  }

  deleteDoc(groupId: string, raw: string): boolean {
    return Number(this.db.prepare('DELETE FROM group_docs WHERE group_id = ? AND path = ?').run(groupId, docPath(raw)).changes) > 0;
  }

  // An AI read this revision (read_doc, or the mirror it was given).
  markDocRead(groupId: string, raw: string, memberId: string, rev: number): void {
    this.db.prepare(`INSERT INTO group_doc_reads (doc_id, member_id, rev) SELECT id, ?, ? FROM group_docs WHERE group_id = ? AND path = ?
      ON CONFLICT (doc_id, member_id) DO UPDATE SET rev = excluded.rev`).run(memberId, rev, groupId, docPath(raw));
  }

  // The AI members that read an earlier revision than the current one.
  staleReaders(groupId: string, raw: string): string[] {
    return (this.db.prepare(`SELECT r.member_id FROM group_doc_reads r JOIN group_docs d ON d.id = r.doc_id
      WHERE d.group_id = ? AND d.path = ? AND r.rev < d.rev`).all(groupId, docPath(raw)) as Row[]).map(r => String(r.member_id));
  }

  // The ask_human questions `askerId` asked that people answered after `since`,
  // newest first: the proof an AI needs before it changes or confirms a document.
  answeredSince(groupId: string, askerId: string, since: number): Question[] {
    const rows = this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND sender_id = ? AND json_extract(meta, '$.question.state') = 'answered'
      AND json_extract(meta, '$.question.answer.at') > ? ORDER BY id DESC LIMIT 20`).all(groupId, askerId, since) as Row[];
    return rows.map(toMessage).map(m => m.meta.question!);
  }

  // The most recent decisions, oldest first.
  decisions(groupId: string, limit = 30): Decision[] {
    const rows = this.db.prepare(`SELECT * FROM messages WHERE group_id = ? AND json_extract(meta, '$.decision') IS NOT NULL ORDER BY id DESC LIMIT ?`).all(groupId, limit) as Row[];
    return rows.map(toMessage).reverse().map(m => ({ messageId: m.id, text: m.meta.decision!.text, by: m.meta.decision!.by, at: m.createdAt }));
  }

  // After a restart nothing is running any more: settle what was in flight.
  recoverAfterRestart(): void {
    tx(this.db, () => {
      this.db.prepare(`UPDATE members SET state = 'idle' WHERE state != 'idle'`).run();
      const streaming = this.db.prepare(`SELECT * FROM messages WHERE status = 'streaming'`).all() as Row[];
      for (const r of streaming) {
        const m = toMessage(r);
        // Steps that were still running when the server stopped did not finish.
        const tools = m.meta.tools?.map(t => (t.status === 'running' ? { ...t, status: 'error' as const } : t));
        this.finishMessage({ ...m, status: 'error', meta: { ...m.meta, ...(tools ? { tools } : {}), error: '服务重启，这一轮已中断' } });
      }
      const pending = this.db.prepare(`SELECT json_extract(meta, '$.approval.id') AS id FROM messages WHERE json_extract(meta, '$.approval.state') = 'pending'`).all() as Row[];
      for (const p of pending) this.decideApproval(String(p.id), 'expired');
    });
  }

  // ---- chat file attachments ----

  createGroupFile(input: {
    id: string; groupId: string; uploaderUserId: string; uploadedBy: string;
    name: string; mime: string; size: number; sha256: string; isImage: boolean; diskName: string;
  }): GroupFileInfo {
    const now = Date.now();
    this.db.prepare(
      `INSERT INTO group_files (id, group_id, message_id, uploader_user_id, uploaded_by, name, mime, size, sha256, is_image, disk_name, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(input.id, input.groupId, input.uploaderUserId, input.uploadedBy, input.name, input.mime, input.size, input.sha256, input.isImage ? 1 : 0, input.diskName, now);
    return toGroupFileInfo(this.getGroupFile(input.groupId, input.id)!);
  }

  getGroupFile(groupId: string, fileId: string): GroupFileRecord | null {
    const r = this.db.prepare('SELECT * FROM group_files WHERE group_id = ? AND id = ?').get(groupId, fileId) as Row | undefined;
    return r ? toGroupFileRecord(r) : null;
  }

  // Committed files attached to messages in this group, newest first.
  listGroupFileRecords(groupId: string, limit = 500): GroupFileRecord[] {
    return (this.db.prepare(
      'SELECT * FROM group_files WHERE group_id = ? AND message_id IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT ?',
    ).all(groupId, limit) as Row[]).map(toGroupFileRecord);
  }

  listGroupFiles(groupId: string, limit = 500): GroupFileInfo[] {
    return this.listGroupFileRecords(groupId, limit).map(toGroupFileInfo);
  }

  deleteGroupFile(groupId: string, fileId: string): GroupFileRecord | null {
    const rec = this.getGroupFile(groupId, fileId);
    if (!rec) return null;
    this.db.prepare('DELETE FROM group_files WHERE group_id = ? AND id = ?').run(groupId, fileId);
    return rec;
  }

  // Delete unattached upload drafts (`message_id IS NULL`) created before `beforeCreatedAt`.
  pruneOrphanGroupFiles(beforeCreatedAt: number): { id: string; groupId: string }[] {
    return tx(this.db, () => {
      const rows = this.db.prepare(
        'SELECT id, group_id FROM group_files WHERE message_id IS NULL AND created_at < ?',
      ).all(beforeCreatedAt) as Row[];
      if (rows.length) {
        this.db.prepare('DELETE FROM group_files WHERE message_id IS NULL AND created_at < ?').run(beforeCreatedAt);
      }
      return rows.map(r => ({ id: String(r.id), groupId: String(r.group_id) }));
    });
  }

  // Whether a paired node currently hosts at least one AI member in `groupId`.
  nodeHostsGroup(nodeId: string, groupId: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM members WHERE group_id = ? AND node_id = ? AND kind = 'agent' LIMIT 1`).get(groupId, nodeId);
  }

  // ---- messages ----
  private insertMessage(groupId: string, senderId: string | null, kind: Message['kind'], body: string, mentions: string[], meta: MessageMeta = {}): Message {
    const seq = this.nextSeq(groupId);
    const r = this.db.prepare(
      'INSERT INTO messages (group_id, sender_id, kind, body, mentions, meta, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *',
    ).get(groupId, senderId, kind, body, JSON.stringify(mentions), JSON.stringify(meta), Date.now(), seq) as Row;
    return toMessage(r);
  }

  // Resolve @name tokens against this group's members. Longest names first so
  // "@claude-opus" never shadows "@claude-opus-5.5".
  // `expandAll`: @all / @所有人 stands for every member of the group.
  parseMentions(groupId: string, body: string, expandAll = true): string[] {
    const members = this.members(groupId);
    if (expandAll && mentionsAll(body)) return members.map(m => m.id);
    const hit = parseExplicitMentionNames(members.map(m => m.name), body);
    return members.filter(m => hit.has(m.name)).map(m => m.id);
  }

  postMessage(groupId: string, sender: Member, body: string, attachmentIds: string[] = []): Message {
    return tx(this.db, () => {
      const uniqueIds = [...new Set(attachmentIds)];
      if (uniqueIds.length > FILE_LIMITS.maxPerMessage) {
        throw new HttpError(400, `单条消息最多附带 ${FILE_LIMITS.maxPerMessage} 个文件`);
      }
      const attachments: FileAttachment[] = [];
      for (const fid of uniqueIds) {
        const rec = this.getGroupFile(groupId, fid);
        if (!rec || rec.messageId !== null) {
          throw new HttpError(400, '附件不存在或已被发送，请重新上传');
        }
        if (sender.userId && rec.uploaderUserId !== sender.userId) {
          throw new HttpError(403, '不能引用他人尚未发送的附件');
        }
        attachments.push(toFileAttachment(rec));
      }
      const meta: MessageMeta = attachments.length ? { attachments } : {};
      const msg = this.insertMessage(groupId, sender.id, 'text', body, this.parseMentions(groupId, body), meta);
      if (attachments.length) {
        const link = this.db.prepare('UPDATE group_files SET message_id = ? WHERE group_id = ? AND id = ? AND message_id IS NULL');
        for (const a of attachments) {
          const r = link.run(msg.id, groupId, a.id);
          if (r.changes === 0) throw new HttpError(400, '附件状态已变更，请重新发送');
        }
      }
      this.markRead(groupId, sender.id, msg.id);
      return msg;
    });
  }

  listMessages(groupId: string, beforeId: number | null, limit: number): Message[] {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND id < ? AND ${CHAT} ORDER BY id DESC LIMIT ?`,
    ).all(groupId, beforeId ?? Number.MAX_SAFE_INTEGER, limit) as Row[];
    return rows.map(toMessage).reverse();
  }

  // Incremental catch-up for a reconnecting client: messages with id > afterId,
  // oldest first. `truncated` means more than `limit` messages arrived and the
  // client should do a fresh tail load instead of patching.
  listMessagesAfter(groupId: string, afterId: number, limit: number): { messages: Message[]; truncated: boolean } {
    const rows = this.db.prepare(
      `SELECT * FROM messages WHERE group_id = ? AND id > ? AND ${CHAT} ORDER BY id ASC LIMIT ?`,
    ).all(groupId, afterId, limit + 1) as Row[];
    const truncated = rows.length > limit;
    return { messages: (truncated ? rows.slice(0, limit) : rows).map(toMessage), truncated };
  }

  // Substring search across finished chat messages and committed attachment
  // filenames in a group (case-insensitive for ASCII, exact for CJK/symbols, newest first).
  searchMessages(groupId: string, query: string, limit = 50): Message[] {
    const q = query.trim();
    if (!q) return [];
    const rows = this.db.prepare(
      `SELECT * FROM messages
       WHERE group_id = ? AND status != 'streaming' AND ${CHAT}
         AND (
           INSTR(LOWER(body), LOWER(?)) > 0
           OR EXISTS (
             SELECT 1 FROM group_files gf
             WHERE gf.group_id = messages.group_id
               AND gf.message_id = messages.id
               AND INSTR(LOWER(gf.name), LOWER(?)) > 0
           )
         )
       ORDER BY id DESC LIMIT ?`,
    ).all(groupId, q, q, limit) as Row[];
    return rows.map(toMessage);
  }

  markRead(groupId: string, memberId: string, messageId: number): void {
    this.db.prepare('UPDATE members SET last_read_id = MAX(last_read_id, ?) WHERE id = ? AND group_id = ?').run(messageId, memberId, groupId);
  }
}
