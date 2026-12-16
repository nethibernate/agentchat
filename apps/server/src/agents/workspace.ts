import { existsSync, readdirSync, rmdirSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import type { Group, Member, Workspace, WorktreeInfo, WorktreeRemoval, WorktreeUsage } from '@agentchat/shared';
import type { ApprovalRequest } from './adapter.ts';
import type { TurnDirSpec } from './host.ts';
import {
  commitAndMerge, dirSize, dirtyFiles, ensureWorktree, gitAvailable, mergeTargetName, moveWorktree, removeWorktree, syncToTarget, treeFor,
  type MergeOutcome, type Tree,
} from '../git/worktree.ts';

// The directories one agent works in for one turn.
//  - git repo → the agent's own worktree (parallel writes are safe)
//  - other dir (or git unavailable) → the real dir, one writer at a time
export interface TurnDirs {
  cwds: string[];                               // passed to the runtime; first is cwd
  trees: Tree[];
  owned: string[];                              // non-git dirs this agent holds the write lock on
  readOnly: { dir: string; holder: string }[];  // non-git dirs another agent is writing
  lines: string[];                              // dir descriptions for the prompt
  conflicts: { repo: string; path: string; files: string[] }[];
  warnings: string[];
  editsAllowed: boolean;                        // false: every dir is read-only this turn
  docsDir?: string;                            // the read-only mirror of the group's documents
  readRoots?: string[];                         // more folders the agent may read without asking (its skills)
}

export type TreeOutcome = MergeOutcome & { tree: Tree };

// Where worktree state is kept: the Hub's database (the Store), or, on a
// node, a copy of this member's records that saves go back to the Hub.
export type SavedWorktree = WorktreeInfo & { conflictFiles: string[] };
export type WorktreeSave = Pick<WorktreeInfo, 'memberId' | 'repo' | 'path' | 'branch'> & { groupId: string } & Partial<WorktreeInfo> & { conflictFiles?: string[] };
export interface WorktreeRecords {
  getWorktree(memberId: string, repo: string): SavedWorktree | null;
  saveWorktree(w: WorktreeSave): void;
  listWorktrees(groupId: string): WorktreeInfo[];
}

const READ_TOOLS = /^(Read|Grep|Glob|LS|NotebookRead)$/;
const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
const key = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const inside = (p: string, root: string) => {
  const rel = relative(key(root), key(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

export class AgentWorkspaces {
  private locks = new Map<string, { memberId: string; name: string }>(); // non-git dir → writer
  private warned = new Set<string>();

  // protectedPaths: AgentChat's own data (the database with every group's
  // messages and the accounts, API models' conversations). File tools may
  // neither read nor write them, even when they sit inside a workspace.
  constructor(private store: WorktreeRecords, private root: string, private protectedPaths: string[] = []) {}

  async prepare(group: Group, me: Member, specs: TurnDirSpec[], opts: { readOnly?: boolean } = {}): Promise<TurnDirs> {
    const d: TurnDirs = { cwds: [], trees: [], owned: [], readOnly: [], lines: [], conflicts: [], warnings: [], editsAllowed: true };
    // A read-only member (access: read in its definition) works in the main
    // dirs, takes no worktree and no write lock.
    if (opts.readOnly) {
      d.cwds = specs.map(x => x.path);
      d.lines = specs.map(x => `${x.path}（只读：你的设定是只读成员，不修改任何文件）`);
      d.editsAllowed = false;
      return d;
    }
    const useGit = await gitAvailable();
    if (!useGit && specs.some(x => x.isGitRepo)) this.warnOnce(d, group.id, 'nogit', '本机找不到 git，AI 将直接修改 git 仓库目录，同一时间只允许一个成员修改。');

    for (const [i, dir] of specs.entries()) {
      if (dir.isGitRepo && useGit) {
        const t: Tree = treeFor(this.root, group.id, me.name, dir.path, i);
        // A collaboration group collects its work on its own branch; a solo
        // group (and a "follow" folder) merges into the main checkout.
        t.target = dir.mode === 'branch' && dir.branch ? { kind: 'branch', branch: dir.branch } : { kind: 'main' };
        if (t.target.kind === 'branch' && dir.sparse?.length) t.sparse = dir.sparse;
        const prev = this.store.getWorktree(me.id, t.repo);
        // Made under an earlier root: move it here, or keep using it where it is.
        if (prev && prev.path !== t.path && existsSync(join(prev.path, '.git')) && !existsSync(join(t.path, '.git'))
          && !(await moveWorktree(t.repo, prev.path, t.path))) t.path = prev.path;
        const made = await ensureWorktree(t);
        if (made.ok) {
          const rec = this.store.getWorktree(me.id, t.repo);
          const conflictFiles = rec?.state === 'conflict' ? rec.conflictFiles : [];
          if (!conflictFiles.length) await syncToTarget(t);
          this.store.saveWorktree({ memberId: me.id, groupId: group.id, repo: t.repo, path: t.path, branch: t.branch, mergeTarget: mergeTargetName(t.target) });
          d.trees.push(t);
          const into = t.target.kind === 'branch' ? `合并到本群分支 ${t.target.branch}` : '合并回主目录';
          const only = t.sparse?.length ? `；只检出了 ${t.sparse.join('、')} 和仓库根目录下的文件，其余目录不在这里，也不要新建` : '';
          d.lines.push(`${t.repo}（git 仓库）→ 你的工作副本：${t.path}（分支 ${t.branch}；本轮结束${into}${only}）`);
          if (conflictFiles.length) d.conflicts.push({ repo: t.repo, path: t.path, files: conflictFiles });
          continue;
        }
        this.warnOnce(d, group.id, `wt:${dir.path}`, `无法为 ${dir.path} 创建独立工作副本（${made.reason}），AI 将直接修改这个目录，同一时间只允许一个成员修改。`);
      }
      const holder = this.locks.get(key(dir.path));
      if (!holder || holder.memberId === me.id) {
        this.locks.set(key(dir.path), { memberId: me.id, name: me.name });
        d.owned.push(dir.path);
        d.lines.push(`${dir.path}（直接修改，本轮由你独占）`);
      } else {
        d.readOnly.push({ dir: dir.path, holder: holder.name });
        d.lines.push(`${dir.path}（正被 ${holder.name} 修改，本轮只能读、不能改）`);
      }
    }
    d.cwds = [...d.trees.map(t => t.path), ...d.owned];
    if (!d.cwds.length) {
      // Nothing writable (another agent holds every dir): run read-only rather
      // than wait, so e.g. the owner can still coordinate or stop that agent.
      d.cwds = d.readOnly.map(r => r.dir);
      d.editsAllowed = false;
    }
    return d;
  }

  release(memberId: string): void {
    for (const [k, v] of this.locks) if (v.memberId === memberId) this.locks.delete(k);
  }

  private warnOnce(d: TurnDirs, groupId: string, what: string, text: string) {
    const k = `${groupId}:${what}`;
    if (this.warned.has(k)) return;
    this.warned.add(k);
    d.warnings.push(text);
  }

  // Answer some permission requests without asking a person:
  // reads anywhere in the workspace (main dirs and this group's worktrees) are
  // fine; edits in the agent's own writable dirs are fine when `canEdit`;
  // writes to a dir another agent holds, or to a main checkout instead of the
  // agent's own worktree, are refused with a hint.
  autoDecide(groupId: string, workspace: Workspace | null, d: TurnDirs, req: ApprovalRequest, canEdit = true): { allow: boolean; message?: string } | null {
    const raw = req.input.file_path ?? req.input.notebook_path ?? req.input.path ?? req.blockedPath;
    if (typeof raw !== 'string' || !raw || !isAbsolute(raw)) return null;
    // A search of a parent folder (Grep over the repository) or a shell command
    // can still reach these files; this only stops direct file access.
    if (this.protectedPaths.some(p => inside(raw, p))) return { allow: false, message: '这是 AgentChat 自己的数据（群聊记录、账号、会话），不能读写。' };
    if (d.docsDir && inside(raw, d.docsDir) && !READ_TOOLS.test(req.tool)) {
      return { allow: false, message: '这是本群共享资料的只读副本，改了不会生效。要改资料请用 write_doc 工具（写明改了什么），改完群里的人会看到。' };
    }
    if (READ_TOOLS.test(req.tool)) {
      const roots = [...(workspace?.dirs.map(x => x.path) ?? []), ...this.store.listWorktrees(groupId).map(w => w.path), ...(d.readRoots ?? [])];
      return roots.some(r => inside(raw, r)) ? { allow: true } : null;
    }
    if (WRITE_TOOLS.test(req.tool)) {
      if (canEdit && [...d.trees.map(t => t.path), ...d.owned].some(w => inside(raw, w))) return { allow: true };
      const ro = d.readOnly.find(r => inside(raw, r.dir));
      if (ro) return { allow: false, message: `${ro.dir} 正被 ${ro.holder} 修改，本轮只能读。等它完成后再改，或在回复里请群主协调。` };
      if (!d.editsAllowed && d.cwds.some(w => inside(raw, w))) {
        return { allow: false, message: '你是只读成员，不能修改文件。需要改动请在回复里说明，请可写的成员来做。' };
      }
      const t = d.trees.find(x => inside(raw, x.repo));
      if (t) {
        const target = resolve(t.path, relative(t.repo, raw));
        return { allow: false, message: `不要直接修改主目录 ${t.repo}。请改你工作副本里的同一个文件：${target}。本轮结束后会自动合并回主目录。` };
      }
    }
    return null;
  }

  // The group is being deleted: remove its worktrees. Returns the branches kept
  // because they hold commits that were never merged.
  async removeAll(groupId: string, trees: WorktreeInfo[]): Promise<string[]> {
    return keptBranches(await this.removeTrees(groupId, trees));
  }

  // Remove these worktrees (the group stays). Uncommitted changes are saved
  // onto each branch first; a branch with unmerged commits is kept.
  async removeTrees(groupId: string, trees: WorktreeInfo[]): Promise<WorktreeRemoval[]> {
    const out: WorktreeRemoval[] = [];
    for (const t of trees) {
      const r = await removeWorktree(t.repo, t.path, t.branch).catch(e => ({ removed: false, branchKept: true, saved: false, note: String((e as Error).message) }));
      out.push({ memberId: t.memberId, repo: t.repo, branch: t.branch, ...r, ...(r.removed ? {} : { note: ('note' in r && r.note) || '删除失败（文件可能被占用）' }) });
    }
    // Empty folders left under the root (one per member, one per group).
    const dir = join(this.root, groupId.slice(0, 8));
    for (const d of existsSync(dir) ? readdirSync(dir) : []) { try { rmdirSync(join(dir, d)); } catch { /* not empty */ } }
    try { rmdirSync(dir); } catch { /* not empty or gone */ }
    return out;
  }

  async measure(trees: WorktreeInfo[]): Promise<WorktreeUsage[]> {
    const out: WorktreeUsage[] = [];
    for (const t of trees) out.push({ memberId: t.memberId, repo: t.repo, bytes: existsSync(t.path) ? await dirSize(t.path) : 0 });
    return out;
  }

  // After a successful turn: commit and merge every worktree.
  // `tasks`: titles of this agent's tasks touched during the turn; they make
  // the best commit subject. Otherwise the first line of the reply is used.
  async finish(group: Group, me: Member, d: TurnDirs, reply: string, tasks: string[] = []): Promise<TreeOutcome[]> {
    const author = { name: me.name, email: `${me.name}@agentchat.local` };
    const fromReply = reply.split('\n')
      .map(l => l.replace(/[`*#>]/g, '').replace(/^(\s*@[^\s@]+)+\s*/, '').trim())
      .find(Boolean);
    const subject = (tasks.length ? tasks.join('；') : fromReply || '更新').slice(0, 72);
    const message = `${subject}\n\nAgentChat · 群聊「${group.name}」· ${me.name}`;
    const out: TreeOutcome[] = [];
    for (const t of d.trees) {
      const rec = this.store.getWorktree(me.id, t.repo);
      let r: MergeOutcome;
      try {
        r = await commitAndMerge(t, author, message, rec?.state === 'conflict' ? rec.conflictFiles : []);
      } catch (err) {
        r = { kind: 'blocked', reason: String((err as Error)?.message ?? err).slice(0, 300) };
      }
      const base = { memberId: me.id, groupId: group.id, repo: t.repo, path: t.path, branch: t.branch };
      if (r.kind === 'merged') this.store.saveWorktree({ ...base, state: 'clean', note: '', conflictFiles: [], lastMergeSha: r.sha, lastMergeAt: Date.now(), lastMergeFiles: r.files.length });
      else if (r.kind === 'nothing') this.store.saveWorktree({ ...base, state: 'clean', note: '', conflictFiles: [] });
      else if (r.kind === 'conflict') this.store.saveWorktree({ ...base, state: 'conflict', note: `冲突文件：${r.files.join('、')}`, conflictFiles: r.files });
      else if (r.kind === 'unresolved') this.store.saveWorktree({ ...base, state: 'conflict', note: `仍有冲突标记：${r.files.join('、')}` });
      else this.store.saveWorktree({ ...base, state: 'blocked', note: r.reason });
      out.push({ ...r, tree: t });
    }
    return out;
  }

  // After a turn that did not finish: note changes left in the worktree.
  async afterFailure(group: Group, me: Member, d: TurnDirs): Promise<void> {
    for (const t of d.trees) {
      const rec = this.store.getWorktree(me.id, t.repo);
      if (rec?.state === 'conflict' || rec?.state === 'blocked') continue;
      const n = (await dirtyFiles(t.path).catch(() => [])).length;
      this.store.saveWorktree({ memberId: me.id, groupId: group.id, repo: t.repo, path: t.path, branch: t.branch,
        state: n ? 'pending' : 'clean', note: n ? `${n} 个文件的改动还没合并（上一轮没有正常结束）` : '' });
    }
  }
}

export const repoName = (p: string) => basename(p);

// The branches a cleanup left behind, as the delete-group reply lists them.
export const keptBranches = (rs: WorktreeRemoval[]) =>
  rs.filter(r => r.branchKept || !r.removed).map(r => `${repoName(r.repo)}：${r.branch}${r.note ? `（${r.note}）` : ''}`);
