import type { Approval, AuditEntry, BranchOp, BranchOpResult, DirAccess, DirMode, Group, GroupBranch, GroupDoc, Member, PermissionTier, Runtime, SkillInfo, WorktreeInfo, WorktreeRemoval, WorktreeUsage } from '@agentchat/shared';
import type { AgentEvent, ApprovalRequest, CompactResult, GroupTool, TurnImage } from './adapter.ts';
import type { TreeOutcome } from './workspace.ts';

// Where AI members' turns are executed: worktrees, runtimes, permission
// checks, commits and merges. The runner (scheduling, group state, routing)
// talks to it only through this interface, so the same runner can drive
// members on this computer (LocalHost) or, later, on someone else's (a node).
//
// One turn is two steps: prepare() sets up the member's directories and
// returns what the prompt needs to say about them; the runner then renders
// the prompt and calls run(). Group tools, approvals that need a person and
// the audit log stay with the runner and are reached through callbacks.

export type PermitResult = { allow: boolean; message?: string };

// What the runner provides to the host for permission requests.
export interface PermitHooks {
  // Read at each request: the tier and rules may change during a turn.
  // (On a node this is a round trip to the Hub.)
  policy(): Promise<{ tier: PermissionTier; rules: string[] }>;
  audit(e: Omit<AuditEntry, 'id' | 'createdAt'>): Promise<number>;
  // A person has to decide. Resolves when they do (or the card expires).
  ask(req: ApprovalRequest, detail: string, reason: string, kind: Approval['kind'], rule: string | null, auditId: number): Promise<PermitResult>;
}

// One folder a member works in (or references read-only) this turn.
export interface TurnDirSpec {
  path: string;
  isGitRepo: boolean;
  mode: DirMode;
  access: DirAccess;          // 'write' (main working dir) | 'read' (read-only reference dir)
  base: string;               // 'branch' mode: what the group branch starts from ('' = main checkout's HEAD)
  branch: string;             // 'branch' mode: the group branch for this repository
  sparse?: string[];          // 'branch' mode: the folders its worktree checks out; empty = all
}

export interface SkillFile {
  path: string;               // '/'-separated path inside the skill folder
  data: string;               // base64-encoded file bytes
}

export interface SkillBundle {
  name: string;
  files: SkillFile[];
}

export interface TurnFileRef {
  id: string;
  name: string;
  diskName: string;
  mime: string;
  size: number;
  sha256: string;
  isImage: boolean;
  required: boolean;          // referenced in this turn's prompt history (always mirror)
}

export interface MirroredFiles {
  dir: string;
  paths: Record<string, string>; // fileId → absolute path on the executing computer
  failed?: string[];
}

export interface PrepareRequest {
  group: Group;
  me: Member;
  dirs: TurnDirSpec[];
  runtime: Runtime;
  readOnly: boolean;          // the member's definition says it only reads
  skills: SkillInfo[];
  // The group's shared documents: the host mirrors them into a read-only
  // folder on the AI's computer, so it can read protocol/*.proto like code.
  docs?: GroupDoc[];
  // Committed chat file attachments of this group: mirrored read-only into
  // `<dataDir>/group-files/<groupId>/` (hardlinked on Hub, sha256-cached on remote nodes).
  files?: TurnFileRef[];
  // Pre-mirrored files resolved by NodeAgent on a remote node before calling LocalHost.
  mirroredFiles?: MirroredFiles;
  permits: PermitHooks;
}

// The directory part of the prompt, and where the runtime starts.
export interface TurnDirInfo {
  cwd: string;
  lines: string[];
  conflicts: { repo: string; path: string; files: string[] }[];
  usesWorktrees: boolean;
  warnings: string[];
  skillRoot?: string;         // set: the runtime loads the skills itself; unset: list them in the prompt
  skills?: SkillInfo[];       // resolved skills on the executing host (may point to mirrored cache dirs)
  filesDir?: string;          // read-only mirror dir of chat file attachments on the executing host
  filePaths?: Record<string, string>; // fileId → absolute path on the executing host
  lark?: boolean;             // whether lark-cli is available on the computer running this turn
}

export interface RunSpec {
  model: string;
  effort: string;
  prompt: string;
  images?: TurnImage[];       // raster images from this turn's new messages
  systemAppend: string;
  resumeId: string | null;
  signal: AbortSignal;
  budgetUsd: number;
  tools: GroupTool[];         // executed by the runner, whatever the host
}

export interface PreparedTurn {
  dirs: TurnDirInfo;
  // The permission path for anything run on the member's behalf outside the
  // runtime (e.g. lark-cli): the same checks as the runtime's own requests.
  approve(req: ApprovalRequest): Promise<PermitResult>;
  // Run lark-cli on the computer hosting this turn (using that user's login and cwd).
  runLark?(args: string[], signal: AbortSignal): Promise<string>;
  run(spec: RunSpec): AsyncIterable<AgentEvent>;
  hasTrees(): boolean;
  // After a finished turn: commit and merge. `tasks`: the member's tasks touched this turn.
  finish(reply: string, tasks: string[]): Promise<TreeOutcome[]>;
  // After a failed or stopped turn: keep what was done for next time.
  afterFailure(): Promise<void>;
  // Always, once the turn is over (or abandoned before run()).
  release(): void;
}

export interface CompactSpec {
  me: Member;
  runtime: Runtime;
  model: string;
  sessionId: string;
  cwd: string;
  signal: AbortSignal;
}

export interface AgentHost {
  // Why this member cannot take a turn right now (its runtime is missing, its
  // computer is offline), or null when it can.
  unavailable(runtime: Runtime, me: Member): string | null;
  canCompact(runtime: Runtime, me: Member): boolean;
  prepare(req: PrepareRequest): Promise<PreparedTurn>;
  compact(spec: CompactSpec): Promise<CompactResult>;
  // The group is being deleted: remove these worktrees (its members').
  // Returns branches kept because they hold unmerged work.
  removeGroup(groupId: string, trees: WorktreeInfo[]): Promise<string[]>;
  // Free the disk: remove these worktrees, the group stays. A member's next
  // turn makes a fresh one from its branch.
  removeTrees(groupId: string, trees: WorktreeInfo[]): Promise<WorktreeRemoval[]>;
  // How much disk each of these worktrees takes.
  measure(trees: WorktreeInfo[]): Promise<WorktreeUsage[]>;
  // A collaboration group's branches, seen from the main checkouts that have them.
  branches(list: BranchQuery[]): Promise<GroupBranch[]>;
  // Switch a main checkout to a branch, or merge the group branch into another.
  branchOp(q: BranchQuery, op: BranchOp, by: string, message: string): Promise<BranchOpResult>;
  // Read one file's unified diff between two commits on the computer hosting this member.
  fileDiff(q: DiffQuery): Promise<{ diff: string; truncated: boolean } | null>;
}

// One folder of a member that merges into the group's own branch.
export interface BranchQuery { memberId: string; repo: string; branch: string; base: string }
export interface DiffQuery { memberId: string; repo: string; base: string; tip: string; path: string; maxChars: number }
