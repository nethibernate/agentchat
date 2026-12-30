import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  password_hash TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS invites (
  code TEXT PRIMARY KEY,
  created_by TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  used_by TEXT REFERENCES users(id)
);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workspace_dirs (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  is_git_repo INTEGER NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, path)
);
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'idle',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  last_read_id INTEGER NOT NULL DEFAULT 0,
  UNIQUE (group_id, name)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  sender_id TEXT REFERENCES members(id) ON DELETE SET NULL,
  kind TEXT NOT NULL CHECK (kind IN ('text', 'system')),
  body TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_group ON messages(group_id, id);
`;

export type DB = DatabaseSync;

// Each entry upgrades the schema by one version (PRAGMA user_version).
// Only append; never edit a migration that has shipped.
const MIGRATIONS: string[] = [
  // v1 → v2 (M2): agent members, streaming messages, loop counter.
  `
  ALTER TABLE members ADD COLUMN model TEXT;
  ALTER TABLE members ADD COLUMN effort TEXT;
  ALTER TABLE members ADD COLUMN session_id TEXT;
  ALTER TABLE members ADD COLUMN state TEXT NOT NULL DEFAULT 'idle';
  ALTER TABLE members ADD COLUMN last_seen_id INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN status TEXT NOT NULL DEFAULT 'done';
  ALTER TABLE messages ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE groups ADD COLUMN agent_rounds INTEGER NOT NULL DEFAULT 0;
  `,
  // v2 → v3: when a message last changed (finished streaming, approval decided),
  // so previews and group order follow real activity, not insertion order.
  `
  ALTER TABLE messages ADD COLUMN updated_at INTEGER;
  UPDATE messages SET updated_at = created_at;
  `,
  // v3 → v4 (M3): group owner, budget, task board. Existing groups make
  // their first agent the owner.
  `
  ALTER TABLE groups ADD COLUMN owner_member_id TEXT;
  ALTER TABLE groups ADD COLUMN budget_usd REAL NOT NULL DEFAULT 20;
  CREATE TABLE tasks (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    title TEXT NOT NULL,
    assignee_id TEXT REFERENCES members(id) ON DELETE SET NULL,
    mode TEXT NOT NULL DEFAULT 'write' CHECK (mode IN ('read', 'write')),
    status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo', 'doing', 'blocked', 'done')),
    note TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, seq)
  );
  UPDATE groups SET owner_member_id = (
    SELECT id FROM members WHERE members.group_id = groups.id AND kind = 'agent' ORDER BY rowid LIMIT 1
  );
  `,
  // v4 → v5 (M4): one git worktree per agent member and repository.
  `
  CREATE TABLE worktrees (
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    repo TEXT NOT NULL,
    path TEXT NOT NULL,
    branch TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'clean',
    note TEXT NOT NULL DEFAULT '',
    conflict_files TEXT NOT NULL DEFAULT '[]',
    last_merge_sha TEXT,
    last_merge_at INTEGER,
    last_merge_files INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (member_id, repo)
  );
  `,
  // v5 → v6 (M5): permission tier, "always allow" rules, audit log, notifications.
  `
  ALTER TABLE groups ADD COLUMN permission TEXT NOT NULL DEFAULT 'default';
  CREATE TABLE group_rules (
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    rule TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, rule)
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    member_id TEXT,
    tool TEXT NOT NULL,
    detail TEXT NOT NULL,
    level TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    decision TEXT NOT NULL,
    decided_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_audit_group ON audit(group_id, id);
  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    message_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    read INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, message_id)
  );
  CREATE INDEX idx_notifications_user ON notifications(user_id, id);
  `,
  // v6 → v7 (M6): which runtime runs each agent member.
  `
  ALTER TABLE members ADD COLUMN runtime TEXT;
  UPDATE members SET runtime = 'claude-code' WHERE kind = 'agent';
  `,
  // v7 → v8 (M7): app settings (LAN sharing), disabled users, last seen,
  // password-reset links (an invite of kind 'reset' for an existing user), revoking invites.
  `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  ALTER TABLE users ADD COLUMN disabled_at INTEGER;
  ALTER TABLE users ADD COLUMN last_seen_at INTEGER;
  ALTER TABLE invites ADD COLUMN kind TEXT NOT NULL DEFAULT 'join';
  ALTER TABLE invites ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
  ALTER TABLE invites ADD COLUMN created_at INTEGER;
  ALTER TABLE invites ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0;
  `,
  // v8 → v9 (M8): agents added from an AI member definition file. def_snapshot
  // keeps the last definition read, used when the file goes missing.
  // effort_set: the group chose an effort, overriding the file's.
  `
  ALTER TABLE members ADD COLUMN def_id TEXT;
  ALTER TABLE members ADD COLUMN def_snapshot TEXT;
  ALTER TABLE members ADD COLUMN effort_set INTEGER NOT NULL DEFAULT 0;
  `,
  // v9 → v10 (M9): what the owner may do on its own, owner listening, and how
  // full each AI member's context was after its last turn.
  `
  ALTER TABLE groups ADD COLUMN owner_invite TEXT NOT NULL DEFAULT 'allow';
  ALTER TABLE groups ADD COLUMN owner_create TEXT NOT NULL DEFAULT 'approve';
  ALTER TABLE groups ADD COLUMN listen INTEGER NOT NULL DEFAULT 1;
  ALTER TABLE members ADD COLUMN context TEXT;
  `,
  // v10 → v11 (M9): spend with no message to carry it (listening triage, owner passes).
  `
  ALTER TABLE groups ADD COLUMN unlisted_spent_usd REAL NOT NULL DEFAULT 0;
  `,
  // v11 → v12: how much one AI turn may spend (0 = only the group budget limits it).
  `
  ALTER TABLE groups ADD COLUMN turn_budget_usd REAL NOT NULL DEFAULT 5;
  `,
  // v12 → v13: which set of group tools a member's session started with
  // (Codex fixes its tool list when a thread starts).
  `
  ALTER TABLE members ADD COLUMN tools_rev INTEGER NOT NULL DEFAULT 0;
  `,
  // v13 → v14: the group's goal; what a task is about and which files it owns.
  `
  ALTER TABLE groups ADD COLUMN goal TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN detail TEXT NOT NULL DEFAULT '';
  ALTER TABLE tasks ADD COLUMN files TEXT NOT NULL DEFAULT '[]';
  `,
  // v14 → v15: what each member is responsible for in its group (the owner writes it).
  `
  ALTER TABLE members ADD COLUMN duty TEXT NOT NULL DEFAULT '';
  `,
  // v15 → v16: the look each person picked (JSON {id, options}; NULL = the default theme).
  `
  ALTER TABLE users ADD COLUMN theme TEXT;
  `,
  // v16 → v17: the library face an AI member was given when it joined (when its definition names none).
  `
  ALTER TABLE members ADD COLUMN avatar TEXT NOT NULL DEFAULT '';
  `,
  // v17 → v18: light, dark or follow the computer, for every theme.
  `
  ALTER TABLE users ADD COLUMN color_mode TEXT NOT NULL DEFAULT 'system';
  `,
  // v18 → v19 (M12b): collaboration groups have no workspace, so groups is
  // rebuilt with a nullable workspace_id (SQLite cannot drop NOT NULL in
  // place) plus the group's branch. Personal AIs and each instance's folder
  // plan; worktrees record where their work goes (main checkout or a branch).
  `
  CREATE TABLE groups_new (
    id TEXT PRIMARY KEY,
    workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle',
    created_at INTEGER NOT NULL,
    agent_rounds INTEGER NOT NULL DEFAULT 0,
    owner_member_id TEXT,
    budget_usd REAL NOT NULL DEFAULT 20,
    permission TEXT NOT NULL DEFAULT 'default',
    owner_invite TEXT NOT NULL DEFAULT 'allow',
    owner_create TEXT NOT NULL DEFAULT 'approve',
    listen INTEGER NOT NULL DEFAULT 1,
    unlisted_spent_usd REAL NOT NULL DEFAULT 0,
    turn_budget_usd REAL NOT NULL DEFAULT 5,
    goal TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'solo',
    feature_branch TEXT NOT NULL DEFAULT ''
  );
  INSERT INTO groups_new (id, workspace_id, name, state, created_at, agent_rounds, owner_member_id, budget_usd,
      permission, owner_invite, owner_create, listen, unlisted_spent_usd, turn_budget_usd, goal)
    SELECT id, workspace_id, name, state, created_at, agent_rounds, owner_member_id, budget_usd,
      permission, owner_invite, owner_create, listen, unlisted_spent_usd, turn_budget_usd, goal FROM groups;
  DROP TABLE groups;
  ALTER TABLE groups_new RENAME TO groups;
  CREATE TABLE my_agents (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    def_id TEXT NOT NULL,
    dirs TEXT NOT NULL DEFAULT '[]',
    ceiling TEXT NOT NULL DEFAULT 'default',
    share_diff INTEGER NOT NULL DEFAULT 0,
    group_budget_usd REAL NOT NULL DEFAULT 5,
    avatar TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    UNIQUE (user_id, name)
  );
  CREATE TABLE member_dirs (
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    path TEXT NOT NULL,
    is_git_repo INTEGER NOT NULL,
    mode TEXT NOT NULL DEFAULT 'follow',
    base TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (member_id, position)
  );
  ALTER TABLE members ADD COLUMN my_agent_id TEXT REFERENCES my_agents(id) ON DELETE SET NULL;
  ALTER TABLE worktrees ADD COLUMN merge_target TEXT NOT NULL DEFAULT 'main';
  `,
  // v19 → v20: who brought the group owner in; its approvals go to them.
  `ALTER TABLE groups ADD COLUMN owner_by TEXT REFERENCES users(id) ON DELETE SET NULL;`,
  // v20 → v21 (M12c): people's computers. A personal AI may run on one; the
  // token is stored only as a hash, and a pairing code is good for one use.
  `
  CREATE TABLE nodes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    last_seen_at INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE node_pairings (
    code_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  ALTER TABLE my_agents ADD COLUMN node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL;
  `,
  // v21 → v22 (M12e): a group's shared documents. Every write keeps a revision;
  // doc_reads records which revision each AI last read, so a change to a
  // confirmed document can wake those that relied on it.
  `
  CREATE TABLE group_docs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    rev INTEGER NOT NULL,
    body TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    confirmed_rev INTEGER,
    confirmed_by TEXT,
    confirmed_at INTEGER,
    UNIQUE (group_id, path)
  );
  CREATE TABLE group_doc_revs (
    doc_id INTEGER NOT NULL REFERENCES group_docs(id) ON DELETE CASCADE,
    rev INTEGER NOT NULL,
    body TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    author TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (doc_id, rev)
  );
  CREATE TABLE group_doc_reads (
    doc_id INTEGER NOT NULL REFERENCES group_docs(id) ON DELETE CASCADE,
    member_id TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    rev INTEGER NOT NULL,
    PRIMARY KEY (doc_id, member_id)
  );
  `,
  // v22 → v23 (M12e): the phase a collaboration group is in, and each task's phase.
  `
  ALTER TABLE groups ADD COLUMN phase INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN phase INTEGER NOT NULL DEFAULT 0;
  `,
  // v23 → v24: the folders a group's worktree checks out (git sparse-checkout); '[]' = all.
  `
  ALTER TABLE member_dirs ADD COLUMN sparse TEXT NOT NULL DEFAULT '[]';
  `,
  // v24 → v25: soft-archive personal AIs that still have group instances;
  // monotonic per-group completion sequence on messages so concurrent replies
  // finishing out of order never skip messages or stall other agents' cursors.
  `
  ALTER TABLE my_agents ADD COLUMN archived_at INTEGER;
  ALTER TABLE messages ADD COLUMN seq INTEGER;
  UPDATE messages SET seq = id WHERE status != 'streaming';
  CREATE INDEX IF NOT EXISTS idx_messages_group_seq ON messages(group_id, seq);
  `,
  // v25 → v26: incremental spend columns + partial expression indexes to
  // eliminate full-table json_extract scans on hot group/approval/decision paths.
  `
  ALTER TABLE groups ADD COLUMN spent_usd REAL NOT NULL DEFAULT 0;
  ALTER TABLE members ADD COLUMN spent_usd REAL NOT NULL DEFAULT 0;
  UPDATE groups SET spent_usd = COALESCE((SELECT SUM(json_extract(meta, '$.costUsd')) FROM messages WHERE messages.group_id = groups.id AND status != 'streaming'), 0);
  UPDATE members SET spent_usd = COALESCE((SELECT SUM(json_extract(meta, '$.costUsd')) FROM messages WHERE messages.sender_id = members.id AND status != 'streaming'), 0);
  CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages(sender_id);
  CREATE INDEX IF NOT EXISTS idx_messages_pending_approval ON messages(group_id, id) WHERE json_extract(meta, '$.approval.state') = 'pending';
  CREATE INDEX IF NOT EXISTS idx_messages_approval_id ON messages(json_extract(meta, '$.approval.id')) WHERE json_extract(meta, '$.approval.id') IS NOT NULL;
  CREATE INDEX IF NOT EXISTS idx_messages_pending_question ON messages(group_id, id) WHERE json_extract(meta, '$.question.state') = 'pending';
  CREATE INDEX IF NOT EXISTS idx_messages_decision ON messages(group_id, id) WHERE json_extract(meta, '$.decision') IS NOT NULL;
  `,
  // v26 → v27: group-level creator (admin) for self-organized collaboration groups.
  `
  ALTER TABLE groups ADD COLUMN created_by TEXT REFERENCES users(id) ON DELETE SET NULL;
  UPDATE groups SET created_by = (SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1) WHERE created_by IS NULL;
  `,
  // v27 → v28: unified group model — replace workspaces with pure group_folders,
  // drop solo/collab mode split (collab_flow is an optional group toggle),
  // default member_dirs to direct editing with optional read-only ref dirs,
  // track per-user recent_dirs, and allow any member to bind node_id / added_by.
  `
  CREATE TABLE group_folders (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE recent_dirs (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    is_git_repo INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, path)
  );
  INSERT INTO group_folders (id, name, sort_order, created_at)
    SELECT id, name, rowid, created_at FROM workspaces;
  CREATE TABLE groups_v28 (
    id TEXT PRIMARY KEY,
    folder_id TEXT REFERENCES group_folders(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'idle',
    created_at INTEGER NOT NULL,
    agent_rounds INTEGER NOT NULL DEFAULT 0,
    owner_member_id TEXT,
    budget_usd REAL NOT NULL DEFAULT 20,
    spent_usd REAL NOT NULL DEFAULT 0,
    permission TEXT NOT NULL DEFAULT 'default',
    owner_invite TEXT NOT NULL DEFAULT 'allow',
    owner_create TEXT NOT NULL DEFAULT 'approve',
    listen INTEGER NOT NULL DEFAULT 1,
    unlisted_spent_usd REAL NOT NULL DEFAULT 0,
    turn_budget_usd REAL NOT NULL DEFAULT 5,
    goal TEXT NOT NULL DEFAULT '',
    collab_flow INTEGER NOT NULL DEFAULT 0,
    feature_branch TEXT NOT NULL DEFAULT '',
    owner_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    phase INTEGER NOT NULL DEFAULT 0,
    created_by TEXT REFERENCES users(id) ON DELETE SET NULL
  );
  INSERT INTO groups_v28 (id, folder_id, name, state, created_at, agent_rounds, owner_member_id, budget_usd, spent_usd,
      permission, owner_invite, owner_create, listen, unlisted_spent_usd, turn_budget_usd, goal, collab_flow, feature_branch, owner_by, phase, created_by)
    SELECT id, workspace_id, name, state, created_at, agent_rounds, owner_member_id, budget_usd, spent_usd,
      permission, owner_invite, owner_create, listen, unlisted_spent_usd, turn_budget_usd, goal,
      CASE WHEN mode = 'collab' AND phase > 0 THEN 1 ELSE 0 END, feature_branch, owner_by, phase, created_by FROM groups;
  DROP TABLE groups;
  ALTER TABLE groups_v28 RENAME TO groups;
  DROP TABLE IF EXISTS workspace_dirs;
  DROP TABLE IF EXISTS workspaces;
  ALTER TABLE member_dirs ADD COLUMN access TEXT NOT NULL DEFAULT 'write';
  UPDATE member_dirs SET mode = 'direct' WHERE mode = 'follow';
  ALTER TABLE members ADD COLUMN node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL;
  ALTER TABLE members ADD COLUMN added_by TEXT REFERENCES users(id) ON DELETE SET NULL;
  `,
  // v28 → v29: soft-delete nodes so removing a computer disables its AIs
  // instead of ON DELETE SET NULL falling back to Hub LocalHost; also drop
  // any orphan v1 tables recreated by pre-fix restarts.
  `
  ALTER TABLE nodes ADD COLUMN deleted_at INTEGER;
  DROP TABLE IF EXISTS workspace_dirs;
  DROP TABLE IF EXISTS workspaces;
  `,
  // v29 → v30: remove my_agents intermediate layer. Move per-computer default
  // guardrails (ceiling, share_diff, group_budget_usd) onto nodes, move active
  // per-member guardrails directly onto members, scope recent_dirs per node_id,
  // and drop my_agents & members.my_agent_id cleanly.
  `
  ALTER TABLE nodes ADD COLUMN ceiling TEXT NOT NULL DEFAULT 'default';
  ALTER TABLE nodes ADD COLUMN share_diff INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE nodes ADD COLUMN group_budget_usd REAL NOT NULL DEFAULT 5;

  CREATE TABLE members_v30 (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('human', 'agent')),
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    last_read_id INTEGER NOT NULL DEFAULT 0,
    model TEXT,
    effort TEXT,
    session_id TEXT,
    state TEXT NOT NULL DEFAULT 'idle',
    last_seen_id INTEGER NOT NULL DEFAULT 0,
    runtime TEXT,
    def_id TEXT,
    def_snapshot TEXT,
    effort_set INTEGER NOT NULL DEFAULT 0,
    context TEXT,
    tools_rev INTEGER NOT NULL DEFAULT 0,
    duty TEXT NOT NULL DEFAULT '',
    avatar TEXT NOT NULL DEFAULT '',
    spent_usd REAL NOT NULL DEFAULT 0,
    node_id TEXT REFERENCES nodes(id) ON DELETE SET NULL,
    added_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    ceiling TEXT,
    share_diff INTEGER,
    group_budget_usd REAL NOT NULL DEFAULT 0,
    UNIQUE (group_id, name)
  );
  INSERT INTO members_v30 (
    id, group_id, kind, user_id, name, last_read_id, model, effort, session_id, state,
    last_seen_id, runtime, def_id, def_snapshot, effort_set, context, tools_rev, duty, avatar,
    spent_usd, node_id, added_by, ceiling, share_diff, group_budget_usd
  )
  SELECT
    m.id, m.group_id, m.kind, m.user_id, m.name, m.last_read_id, m.model, m.effort, m.session_id, m.state,
    m.last_seen_id, m.runtime, m.def_id, m.def_snapshot, m.effort_set, m.context, m.tools_rev, m.duty, m.avatar,
    m.spent_usd,
    CASE WHEN EXISTS (SELECT 1 FROM nodes n WHERE n.id = COALESCE(a.node_id, m.node_id)) THEN COALESCE(a.node_id, m.node_id) ELSE NULL END,
    CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = COALESCE(a.user_id, m.added_by)) THEN COALESCE(a.user_id, m.added_by) ELSE NULL END,
    COALESCE(a.ceiling, CASE WHEN json_valid(m.def_snapshot) THEN json_extract(m.def_snapshot, '$.ceiling') END),
    COALESCE(
      a.share_diff,
      CASE
        WHEN json_valid(m.def_snapshot) AND json_extract(m.def_snapshot, '$.shareDiff') IS NOT NULL
        THEN CASE WHEN json_extract(m.def_snapshot, '$.shareDiff') THEN 1 ELSE 0 END
      END
    ),
    COALESCE(
      a.group_budget_usd,
      CASE
        WHEN json_valid(m.def_snapshot) AND json_extract(m.def_snapshot, '$.groupBudgetUsd') IS NOT NULL
        THEN CAST(json_extract(m.def_snapshot, '$.groupBudgetUsd') AS REAL)
      END,
      0
    )
  FROM members m
  LEFT JOIN my_agents a ON a.id = m.my_agent_id;
  DROP TABLE members;
  ALTER TABLE members_v30 RENAME TO members;

  CREATE TABLE recent_dirs_v30 (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL DEFAULT '',
    path TEXT NOT NULL,
    is_git_repo INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, node_id, path)
  );
  INSERT INTO recent_dirs_v30 (user_id, node_id, path, is_git_repo, last_used_at)
    SELECT r.user_id, '', r.path, r.is_git_repo, r.last_used_at
    FROM recent_dirs r
    WHERE EXISTS (SELECT 1 FROM users u WHERE u.id = r.user_id);
  INSERT OR IGNORE INTO recent_dirs_v30 (user_id, node_id, path, is_git_repo, last_used_at)
    SELECT m.added_by, COALESCE(m.node_id, ''), d.path, d.is_git_repo, COALESCE(g.created_at, 0)
    FROM member_dirs d
    JOIN members m ON m.id = d.member_id
    LEFT JOIN groups g ON g.id = d.group_id
    WHERE m.added_by IS NOT NULL;
  INSERT OR IGNORE INTO recent_dirs_v30 (user_id, node_id, path, is_git_repo, last_used_at)
    SELECT
      a.user_id,
      COALESCE(CASE WHEN EXISTS (SELECT 1 FROM nodes n WHERE n.id = a.node_id) THEN a.node_id END, ''),
      CASE WHEN j.type = 'text' THEN j.value WHEN j.type = 'object' THEN json_extract(j.value, '$.path') END,
      CASE WHEN j.type = 'object' AND json_extract(j.value, '$.isGitRepo') THEN 1 ELSE 0 END,
      a.created_at
    FROM my_agents a, json_each(CASE WHEN json_valid(a.dirs) AND json_type(a.dirs) = 'array' THEN a.dirs ELSE '[]' END) j
    WHERE a.archived_at IS NULL
      AND EXISTS (SELECT 1 FROM users u WHERE u.id = a.user_id)
      AND length(COALESCE(CASE WHEN j.type = 'text' THEN j.value WHEN j.type = 'object' THEN json_extract(j.value, '$.path') END, '')) > 0;
  DROP TABLE recent_dirs;
  ALTER TABLE recent_dirs_v30 RENAME TO recent_dirs;
  DROP TABLE IF EXISTS my_agents;
  `,
  // v30 → v31: per-user independent group folders (each user organizes their
  // own sidebar without affecting other members). Backfill legacy owner-owned
  // folders and group assignments to the Hub owner account.
  `
  ALTER TABLE group_folders ADD COLUMN user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
  UPDATE group_folders SET user_id = (SELECT id FROM users WHERE role = 'owner' ORDER BY created_at LIMIT 1) WHERE user_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_group_folders_user ON group_folders(user_id);

  CREATE TABLE user_group_folders (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    folder_id TEXT NOT NULL REFERENCES group_folders(id) ON DELETE CASCADE,
    PRIMARY KEY (user_id, group_id)
  );
  CREATE INDEX IF NOT EXISTS idx_user_group_folders_folder ON user_group_folders(folder_id);
  CREATE INDEX IF NOT EXISTS idx_user_group_folders_group ON user_group_folders(group_id);
  INSERT OR IGNORE INTO user_group_folders (user_id, group_id, folder_id)
    SELECT f.user_id, g.id, g.folder_id
    FROM groups g
    JOIN group_folders f ON f.id = g.folder_id
    WHERE g.folder_id IS NOT NULL AND f.user_id IS NOT NULL;
  `,
  // v31 → v32: per-group autonomous round limit + explicit custom flags so
  // uncustomized groups dynamically inherit server-wide global defaults.
  `
  ALTER TABLE groups ADD COLUMN max_rounds INTEGER;
  ALTER TABLE groups ADD COLUMN budget_custom INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE groups ADD COLUMN turn_budget_custom INTEGER NOT NULL DEFAULT 0;
  UPDATE groups SET budget_custom = 1 WHERE budget_usd != 20;
  UPDATE groups SET turn_budget_custom = 1 WHERE turn_budget_usd != 5;
  `,
  // v32 → v33: optional personal folder color tag and emoji icon.
  `
  ALTER TABLE group_folders ADD COLUMN color TEXT;
  ALTER TABLE group_folders ADD COLUMN icon TEXT;
  `,
  // v33 → v34: optional per-group AI member specialty description override
  // (works for both role-based AIs and bare models; NULL = follow role default).
  `
  ALTER TABLE members ADD COLUMN description TEXT;
  `,
  // v34 → v35: account-level default role/specialty description for human users
  // (inherited into every group unless overridden in members.description).
  `
  ALTER TABLE users ADD COLUMN description TEXT NOT NULL DEFAULT '';
  `,
  // v35 → v36: chat file attachments stored losslessly on Hub and mirrored
  // read-only to executing AI computers on demand.
  `
  CREATE TABLE IF NOT EXISTS group_files (
    id TEXT PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    message_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    uploader_user_id TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    size INTEGER NOT NULL,
    sha256 TEXT NOT NULL,
    is_image INTEGER NOT NULL DEFAULT 0,
    disk_name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_group_files_group ON group_files(group_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_group_files_msg ON group_files(message_id);
  `,
];

export function openDb(file: string): DB {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  let version = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  if (version === 0) {
    db.exec(SCHEMA); // the v1 schema; CREATE IF NOT EXISTS
    version = 1;
  }
  // A migration that rebuilds a table must drop it without its children
  // cascading away, and DROP TABLE's implicit DELETE follows foreign keys
  // whenever they are on. They are switched off for the whole upgrade and
  // the result is checked before it is used.
  db.exec('PRAGMA foreign_keys = OFF');
  try {
    for (let v = version; v - 1 < MIGRATIONS.length; v++) {
      tx(db, () => {
        db.exec(MIGRATIONS[v - 1]!);
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON');
  }
  const broken = db.prepare('PRAGMA foreign_key_check').all();
  if (broken.length) throw new Error(`数据库升级后外键检查失败：${JSON.stringify(broken.slice(0, 3))}`);
  return db;
}

const txDepth = new WeakMap<DB, number>();

// Run fn inside a transaction (or savepoint when nested); roll back on any error.
export function tx<T>(db: DB, fn: () => T): T {
  const depth = txDepth.get(db) ?? 0;
  const sp = depth > 0 ? `sp_${depth}` : null;
  db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN');
  txDepth.set(db, depth + 1);
  try {
    const out = fn();
    db.exec(sp ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
    return out;
  } catch (err) {
    db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp}` : 'ROLLBACK');
    throw err;
  } finally {
    if (depth === 0) txDepth.delete(db); else txDepth.set(db, depth);
  }
}
