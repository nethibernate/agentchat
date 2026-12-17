// Types shared by server and web client.

export type Role = 'owner' | 'member';

export interface User {
  id: string;
  name: string;
  role: Role;
  theme?: ThemeChoice | null; // only on /api/me: the look this person picked (null = the default)
  colorMode?: ColorMode;      // only on /api/me
}

// Light or dark, for every theme. 'system' follows the computer's setting.
export type ColorMode = 'system' | 'light' | 'dark';
export type Scheme = 'light' | 'dark';
export const COLOR_MODES: ColorMode[] = ['system', 'light', 'dark'];

// ---- themes ----
// A theme is a folder: theme.json (this manifest) + theme.css (+ fonts, images).
// It has no code. It styles the public class names and picks, for each slot of
// the screen, one of the layouts the app ships. New layouts come as code changes
// to AgentChat itself, and every theme can then pick them. See docs/themes.md.

export const THEME_LAYOUT_VALUES = {
  groupList: ['grouped', 'tree', 'cards', 'conversations'],
  groupHeader: ['title', 'tabs', 'crew', 'im'],
  messages: ['document', 'columns', 'bubbles'],
  attention: ['deck', 'panel', 'crew', 'drawer', 'inbox'],
  inspector: ['tabs', 'sections'],
  tasks: ['list', 'lanes'],
} as const;

export type ThemeSlot = keyof typeof THEME_LAYOUT_VALUES;

export interface ThemeLayout {
  groupList: (typeof THEME_LAYOUT_VALUES.groupList)[number];
  groupHeader: (typeof THEME_LAYOUT_VALUES.groupHeader)[number];
  messages: (typeof THEME_LAYOUT_VALUES.messages)[number];
  attention: (typeof THEME_LAYOUT_VALUES.attention)[number][]; // one or more places
  inspector: (typeof THEME_LAYOUT_VALUES.inspector)[number];
  tasks: (typeof THEME_LAYOUT_VALUES.tasks)[number];
  statusBar: boolean;
}

// A choice the person can make inside a theme (e.g. a dark or light crew bar).
// It becomes data-opt-<id>="<value>" on <html>, for theme.css to match.
export interface ThemeOption {
  id: string;
  label: string;
  choices: { value: string; label: string }[];
  default: string;
}

export interface ThemeManifest {
  id: string;
  name: string;
  version: string;
  author: string;
  description: string;
  // The theme's own mode: used when it does not offer the mode the person picked.
  scheme: Scheme;
  // The modes theme.css has colors for (light ones under :root, dark ones under
  // [data-mode="dark"], or the other way round). Defaults to [scheme].
  modes: Scheme[];
  layout: ThemeLayout;
  options: ThemeOption[];
  preview?: string;           // a file in the theme folder, shown in the picker
  // Five colors for the picker's sketch when there is no preview image, per mode:
  // page background, chat, accent, header, side list. `swatch` alone is for `scheme`.
  swatch?: [string, string, string, string, string];
  swatches?: Partial<Record<Scheme, [string, string, string, string, string]>>;
}

export interface ThemeInfo extends ThemeManifest {
  source: 'builtin' | 'installed';
}

export interface ThemeChoice {
  id: string;
  options: Record<string, string>;
}

// GET /api/themes
export interface ThemeList {
  themes: ThemeInfo[];
  default: ThemeChoice;       // for people who have not picked one
}

export const DEFAULT_THEME: ThemeChoice = { id: 'harbor', options: { band: 'dark' } };

// A user as the people list shows them (GET /api/users).
export interface UserInfo extends User {
  online: boolean;
  disabled: boolean;          // the creator switched the account off
  lastSeenAt: number | null;  // last time a socket closed (or opened)
  createdAt: number;
}

// A link that is still waiting to be used (creator only).
export interface InviteInfo {
  code: string;
  kind: 'join' | 'reset';     // reset: lets an existing member set a new password
  userName: string | null;    // for reset links
  createdAt: number;
  expiresAt: number;
}

// LAN sharing (creator only): extra listeners on this computer's LAN addresses.
export interface ShareAddress {
  url: string;                        // http://192.168.1.20:8787
  iface: string;                      // network adapter name, e.g. "以太网", "Wi-Fi"
  virtual: boolean;                   // Hyper-V / WSL / VM adapters: other computers usually cannot reach these
}

export interface ShareState {
  enabled: boolean;
  source: 'off' | 'setting' | 'env';  // env: started with HOST=0.0.0.0, cannot be switched here
  urls: ShareAddress[];               // addresses colleagues can open, real adapters first
  port: number;
  webBuilt: boolean;                  // false in `npm run dev`: the backend has no web client to serve
  errors: string[];
}

// Pure grouping folder for organizing groups in the sidebar (holds no directories).
export interface GroupFolder {
  id: string;
  name: string;
  sortOrder: number;
  createdAt: number;
}

export interface RecentDir {
  path: string;
  isGitRepo: boolean;
  lastUsedAt: number;
}

// ---- directories & my AI ----
// Each AI member binds its own directories (usually one main directory plus
// optional read-only reference directories).
// How a writable folder is modified:
//   direct    edit the real folder directly (no worktree, no auto-commit, no exclusive lock; default)
//   worktree  isolated git worktree; auto-commit and merge into main checkout on turn end
//   branch    isolated git worktree; auto-commit and merge into the group's own branch
export type DirMode = 'direct' | 'worktree' | 'branch';
export type DirAccess = 'write' | 'read';

export interface MyAgentDir {
  path: string;
  isGitRepo: boolean;
  mode?: DirMode;             // default 'direct'
  access?: DirAccess;         // 'write' (main working dir, default) | 'read' (read-only reference dir)
  // git sparse-checkout ('branch' mode): a group's worktree checks out only
  // these folders (relative, '/'-separated) plus root files. Empty = everything.
  sparse?: string[];
}

export interface MyAgent {
  id: string;
  userId: string;
  name: string;
  defId: string;              // library definition id (Markdown file)
  dirs: MyAgentDir[];
  ceiling: PermissionTier;    // the strictest tier this AI may ever run at
  shareDiff: boolean;         // upload merged diffs (false: names and line counts only)
  groupBudgetUsd: number;     // most this AI may spend in one group; 0 = only the group budget
  avatar: string;
  nodeId: string | null;      // the computer it runs on; null = the computer running AgentChat
  createdAt: number;
}

// A person's computer connected to AgentChat: their AIs run there,
// on their own folders, with their own CLI logins.
export interface NodeInfo {
  id: string;
  name: string;               // e.g. "小王的笔记本"
  online: boolean;
  lastSeenAt: number | null;
  createdAt: number;
}

// The folder plan of one AI member inside a group (may be changed any time when idle).
export interface MemberDirPlan extends MyAgentDir {
  mode: DirMode;
  access: DirAccess;
  base: string;               // 'branch' mode: the branch the group branch starts from ('' = main checkout's HEAD)
  branch: string;             // 'branch' mode: the group branch for this repository
}

// running: an agent is working; need-user: something waits on a person
// (an approval, or an AI @-mentioned a person); done: the owner agent marked
// the request solved (cleared by the next human message).
export type GroupState = 'idle' | 'running' | 'need-user' | 'done';

export type AgentState = 'idle' | 'busy';

export interface Member {
  id: string;
  kind: 'human' | 'agent';
  userId: string | null;
  myAgentId: string | null; // agents created from a preset in my_agents
  agentOwnerId?: string | null; // the user who owns / brought in this AI; they approve its requests
  nodeId?: string | null;   // remote computer id this AI runs on (null = Hub)
  node?: { name: string; online: boolean } | null; // display status of its computer
  dirs?: MemberDirPlan[];   // agents only: bound working dirs and read-only reference dirs
  name: string;
  model: string | null;   // agents only: the model id passed to the runtime
  runtime: Runtime | null; // agents only: which program runs it
  effort: string | null;  // agents only
  state: AgentState;      // humans are always 'idle'
  def: MemberDef | null;  // agents added from an AI member definition file
  context: ContextUse | null; // agents: how full the session was after its last turn
  duty: string;           // what this member is responsible for in this group (set by the owner, '' = not said)
  avatar: string;         // agents: what their face shows — a library avatar id (see AVATARS), a short text or emoji, or '' for initials
}

// window 100 means the runtime only reports a percentage (Kiro).
export interface ContextUse { used: number; window: number; at: number }

// ---- AI member definitions ----
// A definition file: Markdown with YAML frontmatter.
//   project   <bound dir>/.agentchat/agents/<id>.md   (in git, shared with the team)
//   personal  <data>/users/<userId>/agents/<id>.md    (one person's own roles)
//   global    ~/.agentchat/agents/<id>.md
//   builtin   apps/server/builtin/agents/<id>.md      (read-only presets shipped with AgentChat)
// Same id in several places: project > personal > global > builtin.
export type DefScope = 'project' | 'personal' | 'global' | 'builtin';
export const DEF_SCOPE_LABEL: Record<DefScope, string> = { project: '项目', personal: '个人', global: '全局', builtin: '内置' };
// The built-in role offered as the owner of a new group.
export const CAPTAIN_DEF = 'captain';
export type Access = 'read' | 'write';

// ---- avatar library ----
// Drawn, animated faces for AI members (the drawings are in apps/web/src/avatars.tsx).
// A definition's `avatar:` may name one by id; anything else is shown as text (first 4 characters).
// AI members without one get an unused library face when they join a group.
export const AVATARS = [
  { id: 'captain', name: 'Captain', set: 'crew' },
  { id: 'orange', name: '橘子', set: 'crew' },
  { id: 'redbean', name: '豆沙', set: 'crew' },
  { id: 'mint', name: '薄荷', set: 'crew' },
  { id: 'blueberry', name: '蓝莓', set: 'crew' },
  { id: 'custard', name: '奶黄', set: 'crew' },
  { id: 'persimmon', name: '柿子', set: 'original' },
  { id: 'taro', name: '芋泥', set: 'original' },
  { id: 'dot', name: '圆圆', set: 'abstract' },
  { id: 'block', name: '方方', set: 'abstract' },
  { id: 'peak', name: '尖尖', set: 'abstract' },
  { id: 'cloud', name: '云朵', set: 'abstract' },
  { id: 'drop', name: '水滴', set: 'abstract' },
  { id: 'star', name: '星星', set: 'abstract' },
  { id: 'eye', name: '独眼', set: 'abstract' },
  { id: 'flower', name: '花花', set: 'abstract' },
  { id: 'ghost', name: '幽幽', set: 'ghost' },
  { id: 'boo', name: '啵啵', set: 'ghost' },
  { id: 'glow', name: '荧荧', set: 'ghost' },
  { id: 'spook', name: '巫巫', set: 'ghost' },
  { id: 'sleepy', name: '困困', set: 'ghost' },
  { id: 'lantern', name: '灯灯', set: 'ghost' },
] as const;
export type AvatarId = (typeof AVATARS)[number]['id'];
export const AVATAR_SETS: Record<(typeof AVATARS)[number]['set'], string> = { crew: '小伙伴', original: '原画', abstract: '抽象', ghost: '小幽灵' };
export const isAvatarId = (s: string): s is AvatarId => AVATARS.some(a => a.id === s);
// The captain's hat marks the group owner role, so it is never handed out automatically.
export const AUTO_AVATARS: AvatarId[] = AVATARS.map(a => a.id).filter(id => id !== 'captain');
// What a definition file's `avatar:` turns into: a library id as is, text cut to 4 characters.
export const normalizeAvatar = (raw: string): string => {
  const t = raw.trim();
  return isAvatarId(t) ? t : [...t].slice(0, 4).join('');
};

// What a group member keeps from its definition (shown in the member list).
export interface MemberDef {
  id: string;
  scope: DefScope | 'group';  // group: created by the owner in this group, not saved to a file yet
  modelId: string;            // catalog id of the model it runs on
  description: string;
  access: Access;
  avatar: string;
  addedBy?: string;           // user who brought this def-based member into the group
}

export interface AgentDefInfo {
  id: string;                 // file name without .md
  scope: DefScope;
  dir: string | null;         // project scope: the workspace dir the file is in
  file: string;
  name: string;
  description: string;
  models: string[];           // as written
  model: string | null;       // first one available here (catalog id)
  effort: string;             // effective effort for `model`
  skills: string[];
  access: Access;
  avatar: string;
  instructions: string;       // the Markdown body
  problems: string[];         // cannot be used until fixed
  warnings: string[];
  shadowedBy: DefScope | null; // a definition with the same id elsewhere wins
}

export interface SkillInfo {
  name: string;
  description: string;
  scope: DefScope;
  dir: string;                // the skill folder (contains SKILL.md)
  problems: string[];
  shadowedBy: DefScope | null;
}

export interface DefLocation { scope: DefScope; dir: string | null; path: string }

export interface DefLibrary {
  agents: AgentDefInfo[];
  skills: SkillInfo[];
  locations: DefLocation[];   // where new definitions can be saved
}

// The fields the editor sets; the file keeps any other frontmatter it had.
export interface AgentDefFields {
  name: string;
  description: string;
  models: string[];
  effort: string;
  skills: string[];
  access: Access;
  avatar: string;
}

export type TaskStatus = 'todo' | 'doing' | 'blocked' | 'done';

export interface Task {
  id: number;             // per group: #1, #2, ...
  title: string;
  assigneeId: string | null;
  mode: 'read' | 'write';
  status: TaskStatus;
  note: string;
  detail: string;         // what exactly to do (the owner writes it when splitting the work)
  files: string[];        // files or folders this task's assignee is responsible for
  phase: number;          // collaboration groups: the phase it belongs to (1-4, see COLLAB_PHASES); 0 = none
  updatedAt: number;
}

// The phases a collaboration group goes through (docs/collaboration.md §8.2).
// The owner moves the group on; each phase ends when people confirm its documents.
export const COLLAB_PHASES = [
  { name: '需求澄清', exit: '策划确认「需求.md」' },
  { name: '方案对齐', exit: '协议、配置表结构被双方的人确认（protocol/、config/ 下的资料）' },
  { name: '各自实现', exit: '双方的任务完成、本地测试通过' },
  { name: '联调', exit: '策划验收，群主 mark_done' },
] as const;
export const phaseName = (n: number) => (n >= 1 && n <= COLLAB_PHASES.length ? `${n} ${COLLAB_PHASES[n - 1]!.name}` : '');

export type OwnerPolicy = 'allow' | 'approve' | 'deny';

// Something decided in the group, kept for AIs that join later or start over.
export interface Decision { messageId: number; text: string; by: string; at: number }

// A shared document of the group (M12e): requirements, protocol, config
// layouts. Every write is a new revision. A confirmed document is the agreed
// version; an AI may change it only after the person who confirmed it (or
// another person) agreed through ask_human.
export interface GroupDocInfo {
  path: string;           // e.g. "protocol/login.proto"
  rev: number;
  size: number;           // characters
  note: string;           // what the last revision changed
  by: string;             // who wrote the last revision (member or user name)
  updatedAt: number;
  confirmedRev: number | null;  // the revision people confirmed (null: not confirmed)
  confirmedBy: string | null;
  confirmedAt: number | null;
}
export interface GroupDoc extends GroupDocInfo { body: string }
export interface GroupDocRev { rev: number; note: string; by: string; size: number; createdAt: number }
export const DOC_LIMITS = { body: 200_000, perGroup: 2_000_000, docs: 200, path: 200 } as const;
// A document path: segments of letters, digits, CJK, - _ . and spaces, joined by "/", no "..".
export const DOC_PATH = /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))[\p{L}\p{N} _.\-]+(?:\/[\p{L}\p{N} _.\-]+)*$/u;

export interface Group {
  id: string;
  folderId: string | null; // optional grouping folder in the sidebar (null = ungrouped)
  collabFlow: boolean;    // optional 4-phase collaboration stepper
  featureBranch: string;  // default branch name for members using 'branch' mode ('' = agentchat/<group>)
  name: string;
  goal: string;           // what the group is working towards ('' = not set)
  phase: number;          // when collabFlow is on: the current phase (1-4); 0 = not started
  decisions: Decision[];  // the most recent ones, oldest first
  state: GroupState;
  ownerId: string | null; // the agent member acting as group owner (optional)
  ownerBy: string | null; // user who set the owner (they may remove it; its approvals go to them)
  createdBy?: string | null; // user id who created this group (group admin)
  members: Member[];
  tasks: Task[];
  worktrees: WorktreeInfo[];
  docs: GroupDocInfo[];   // the group's shared documents, by path
  permission: PermissionTier;
  rules: string[];        // "always allow" rules set by the creator, e.g. "git push"
  budgetUsd: number;      // 0 = no limit
  spentUsd: number;
  turnBudgetUsd: number;  // most one AI turn may spend; 0 = only the group budget limits it
  rounds: number;         // agent turns in a row without a human message
  ownerInvite: OwnerPolicy; // may the owner pull defined AI members in
  ownerCreate: OwnerPolicy; // may the owner create new AI members
  listen: boolean;        // with 2+ people: let the owner decide whether to join their un-@ messages
  approvals: Approval[];  // waiting for the AI's owner / creator; shown beside the chat, never in it
  questions: PendingQuestion[]; // asked by AIs, not answered yet
  queued: string[];       // AI members that will run again when their current turn ends
  lastMessage: Message | null;
  unread: number;
  createdAt: number;
}

// Each AI member works in its own git worktree per repository; its changes
// are committed and merged into the main checkout when a turn ends.
//   clean: nothing waiting   pending: changes left by a turn that did not finish
//   conflict: the agent must resolve a merge conflict   blocked: main refused the merge
export interface WorktreeInfo {
  memberId: string;
  repo: string;
  path: string;
  branch: string;
  // Where this worktree's work is merged: 'main' (the checkout the person uses)
  // or a branch name (the group's own branch).
  mergeTarget: string;
  state: 'clean' | 'pending' | 'conflict' | 'blocked';
  note: string;
  lastMergeSha: string | null;
  lastMergeAt: number | null;
  lastMergeFiles: number;
}

// Disk a worktree takes on its computer. null: not measured (that computer is offline).
export interface WorktreeUsage { memberId: string; repo: string; bytes: number | null }

// What became of one worktree when it was cleaned up. `saved`: uncommitted
// changes were committed onto its branch first. `branchKept`: the branch holds
// commits that were never merged, so it stays. `note`: why it was not removed.
export interface WorktreeRemoval {
  memberId: string; repo: string; branch: string;
  removed: boolean; branchKept: boolean; saved: boolean; note?: string;
}

// A collaboration group's own branch in one repository, as seen from the main
// checkout on the computer that has it. `into`: where「合并到」merges it by
// default (the folder's starting branch, else what the main checkout is on,
// else develop / main / master). `ahead` / `behind`: commits the group branch
// has that `into` lacks, and the other way round. `online: false`: that
// computer is away and only the names are known.
export interface GroupBranch {
  memberId: string; repo: string; branch: string;
  online: boolean;
  exists: boolean;
  current: string | null;        // the main checkout's branch (null: detached or unknown)
  dirty: number;                 // files the main checkout has changed but not committed
  into: string;
  branches: string[];            // local branches, for choosing another target
  remotes?: string[];            // configured git remotes (origin first when present)
  ahead: number; behind: number;
}

// The main checkout switched to a branch, merged the group branch into another, or pushed it.
export type BranchOp =
  | { op: 'checkout'; to: string }
  | { op: 'merge'; into: string }
  | { op: 'push'; remote?: string; base?: string };
export interface BranchOpResult { ok: boolean; note: string; conflictFiles?: string[]; sha?: string; prUrl?: string }

export interface ToolCall {
  id: string;
  name: string;
  summary: string;
  status: 'running' | 'ok' | 'error';
  startedAt?: number;
  endedAt?: number;
  result?: string;   // the start of what the tool returned (why it failed, for errors)
}

export type ApprovalState = 'pending' | 'allowed' | 'denied' | 'expired';

export interface Approval {
  id: string;
  memberId: string;  // the agent asking
  replyId?: number;  // the agent's reply (turn) this request came from
  tool: string;
  detail: string;
  reason?: string;   // why it needs a person, e.g. "删除文件"
  kind?: 'command' | 'web' | 'outside' | 'tool' | 'member';  // member: the owner wants to invite or create an AI member
  rule?: string | null; // what "always allow in this group" would allow, e.g. "git push"
  spec?: MemberSpec;  // kind member, creating: what the owner asked for (the creator may change it before approving)
  state: ApprovalState;
  always?: boolean;   // allowed for the whole group from now on
  decidedBy?: string; // user name
  approvers?: string[]; // pending ones: the user ids who may decide it (the AI's owner, else the app's creators)
  createdAt?: number;
}

// A new AI member the owner wants to create (create_member).
export interface MemberSpec {
  name: string;
  description: string;
  instructions: string;
  model: string;
  effort: string;
  access: Access;
}
// What the creator may change on such a card before approving.
export type MemberEdits = Partial<Pick<MemberSpec, 'description' | 'instructions' | 'model' | 'effort' | 'access'>>;

// An AI asks people to decide (ask_human). It hangs on the AI's reply, which
// @-mentions them; the answer comes back as a message from the person.
export interface Question {
  id: string;
  askerId: string;        // the AI member
  question: string;
  options: { label: string; description?: string }[];   // none: answer in words
  multi: boolean;         // several options may be picked
  toIds: string[];        // the people asked (member ids)
  state: 'pending' | 'answered' | 'skipped';
  answer?: { choices: number[]; text: string; by: string; at: number };
}
export interface PendingQuestion extends Question { messageId: number }

// ---- permissions ----

export type PermissionTier = 'readonly' | 'default' | 'full' | 'bypass';

export const PERMISSION_TIERS: Record<PermissionTier, { label: string; desc: string }> = {
  readonly: { label: '只读', desc: 'AI 只能读文件和运行只读命令（ls、git status、cat 等），任何修改和其他命令都会被拒绝' },
  default: { label: '默认', desc: '改绑定工作目录里的文件、跑测试和构建直接放行；删除文件、git push、安装依赖、联网下载等危险操作，以及不认识的命令，需要你批准' },
  full: { label: '完全授权', desc: '所有命令直接放行，不再弹审批；访问工作目录以外的文件仍需批准' },
  bypass: { label: '全部放行', desc: '所有操作直接放行，包括读写工作目录以外的文件，不再弹任何审批。只在完全信任这些 AI 和任务时使用' },
};

export type AuditDecision = 'auto-allow' | 'auto-deny' | 'rule' | 'pending' | 'allowed' | 'denied' | 'expired';

export interface AuditEntry {
  id: number;
  memberId: string | null;
  tool: string;
  detail: string;
  level: string;      // read / safe / unknown / danger / outside / web / tool
  reason: string;
  decision: AuditDecision;
  decidedBy: string | null;
  createdAt: number;
}

// ---- notifications ----

export type NotificationKind = 'mention' | 'approval' | 'done' | 'paused' | 'alert' | 'reminder';

export interface AppNotification {
  id: number;
  groupId: string;
  messageId: number;
  kind: NotificationKind;
  title: string;
  body: string;
  read: boolean;
  createdAt: number;
}

export interface MessageMeta {
  tools?: ToolCall[];
  costUsd?: number;
  usageText?: string;   // when a runtime reports tokens or credits instead of dollars
  durationMs?: number;
  error?: string;
  approval?: Approval;
  merge?: MergeInfo;    // a "🔀 merged" notice: what the turn changed, for the diff view
  question?: Question;  // an AI's reply that asks people to decide
  decision?: { text: string; by: string };  // a "📌 decided" notice
}

// One AI turn's work merged into a main checkout: base..tip in `repo`.
export interface MergeInfo {
  repo: string;
  base: string;         // main before the merge
  tip: string;          // main after it
  memberId: string;     // who wrote the change
  files: MergeFile[];
}

export interface MergeFile {
  path: string;         // relative to the repository, with forward slashes
  added: number;
  deleted: number;
  binary?: boolean;
}

// GET /api/groups/:id/diff
export interface FileDiff {
  path: string;
  diff: string;         // unified diff text ('' when binary)
  binary: boolean;
  truncated: boolean;   // longer than the server sends
}

export interface Message {
  id: number;
  groupId: string;
  senderId: string | null; // member id; null for system messages
  kind: 'text' | 'system';
  body: string;
  mentions: string[]; // member ids
  status: 'streaming' | 'done' | 'error';
  meta: MessageMeta;
  createdAt: number;
}

export interface Invite {
  code: string;
  expiresAt: number;
}

// Events the server pushes over WebSocket.
export type ServerEvent =
  | { type: 'message.created'; message: Message }
  | { type: 'message.updated'; message: Message }
  | { type: 'group.upserted'; group: Group }
  | { type: 'notification.created'; notification: AppNotification }
  | { type: 'notifications.read'; ids: number[]; unread: number }
  | { type: 'folder.upserted'; folder: GroupFolder }
  | { type: 'folder.deleted'; folderId: string }
  | { type: 'nodes.changed' }   // one of my computers came online, went offline, was added or removed
  | { type: 'users.changed' }   // someone joined, was disabled or enabled: refetch /api/users
  | { type: 'message.deleted'; groupId: string; id: number }
  | { type: 'group.deleted'; groupId: string };

export const NAME_RULE = /^[^\s@]{1,32}$/;

// Instance owners manage every group; group creators manage the groups they created.
export const canManageGroup = (g: Pick<Group, 'createdBy'>, me: Pick<User, 'id' | 'role'>): boolean =>
  me.role === 'owner' || (!!g.createdBy && g.createdBy === me.id);

// `@all` / `@所有人` addresses everyone in the group, so nobody may be named that.
export const ALL_NAMES = ['all', '所有人'];
export const isReservedName = (name: string) => ALL_NAMES.includes(name.trim().toLowerCase());
export const mentionsAll = (body: string) => /@(all|所有人)(?=$|[^\w.\-])/iu.test(body);

export const MAX_AGENT_ROUNDS = 20;
export const DEFAULT_GROUP_BUDGET_USD = 20;

// ---- AI models that can join a group ----

// claude-code: Claude Agent SDK · codex: `codex app-server` · acp:<agent>: an
// Agent Client Protocol agent such as Kiro · api:<name>: an OpenAI-compatible
// API with AgentChat's own file and command tools.
// claude-code:<provider> runs Claude Code against another Anthropic-compatible
// endpoint (DeepSeek), in its own process, next to members on your Claude login.
export type Runtime = 'claude-code' | `claude-code:${string}` | 'codex' | `acp:${string}` | `api:${string}`;

// USD per million tokens. AgentChat works out the cost itself when the
// runtime cannot (Claude Code does not know DeepSeek's prices).
export interface ModelPrice {
  inputPerM: number;        // input that missed the cache
  cachedPerM: number;       // input read from the cache
  outputPerM: number;
  offPeak?: 'deepseek';     // half price outside DeepSeek's peak hours
}

// Labels that help the owner (and you) pick a model. Defaults come from what
// is known about each model family; you can change them.
export type Capability = 'top' | 'strong' | 'standard' | 'light';
export type CostLevel = 'high' | 'medium' | 'low' | 'very-low' | 'subscription';
export type Speed = 'fast' | 'medium' | 'slow';
export interface ModelTags {
  capability: Capability;
  cost: CostLevel;
  speed: Speed;
  context: string;          // e.g. "1M", "400k", '' when unknown
  strengths: string[];      // e.g. 架构设计, 日常开发, 审查
  note: string;
}
export const CAPABILITY_LABEL: Record<Capability, string> = { top: '顶级', strong: '强', standard: '中', light: '轻量' };
export const COST_LABEL: Record<CostLevel, string> = { high: '价格高', medium: '价格中', low: '价格低', 'very-low': '很便宜', subscription: '订阅制' };
export const SPEED_LABEL: Record<Speed, string> = { fast: '快', medium: '中速', slow: '慢' };

export interface AgentModel {
  id: string;          // name inside the group, e.g. "claude-opus-5.5"
  model: string;       // id passed to the runtime ('' = the runtime's default)
  runtime: Runtime;
  provider: string;
  client: string;      // shown under the name
  efforts: string[];   // [] = the runtime has no effort setting
  defaultEffort: string;
  note?: string;       // e.g. "2.00x credits"
  price?: ModelPrice;
  tags?: ModelTags;    // filled in by the catalog (defaults + your edits)
  ownerUse?: boolean;  // the owner may create members on this model
}

export interface RuntimeInfo {
  runtime: Runtime;
  label: string;
  available: boolean;
  reason?: string;     // why not available
  version?: string;    // detected CLI version when installed
  detail?: string;     // extra status info (e.g. login method / source)
}

export interface Catalog {
  models: AgentModel[];
  runtimes: RuntimeInfo[];
  checkedAt?: number;  // timestamp when the last detection finished
}

export interface ToolCheck {
  id: string;
  label: string;
  installed: boolean;
  ok: boolean;
  version?: string;
  path?: string;
  detail: string;
  models?: number;
  optional?: boolean;
}

export interface EnvStatus {
  checkedAt: number;
  platform: string;
  arch: string;
  nodeVersion: string;
  dataDir: string;
  agents: ToolCheck[];
  tools: ToolCheck[];
}

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Claude Code models are known in advance; the others are discovered at startup.
export const AGENT_MODELS: AgentModel[] = [
  { id: 'claude-opus-5.5', model: 'claude-opus-5-5', runtime: 'claude-code', provider: 'Anthropic', client: 'Claude Code', efforts: CLAUDE_EFFORTS, defaultEffort: 'high' },
  { id: 'claude-fable-5.2', model: 'claude-fable-5-2', runtime: 'claude-code', provider: 'Anthropic', client: 'Claude Code', efforts: CLAUDE_EFFORTS, defaultEffort: 'high' },
  { id: 'claude-sonnet-5.5', model: 'claude-sonnet-5-5', runtime: 'claude-code', provider: 'Anthropic', client: 'Claude Code', efforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
  { id: 'claude-haiku-5.5', model: 'claude-haiku-5-5', runtime: 'claude-code', provider: 'Anthropic', client: 'Claude Code', efforts: CLAUDE_EFFORTS, defaultEffort: 'medium' },
];
