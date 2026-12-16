import { execFile } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, unlinkSync } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { agentEnv } from '../agents/env.ts';

// Thin, promise-based git wrapper. Never throws for a non-zero exit; callers
// look at `code`. Identity flags keep commits working on machines with no
// global git user configured.
//
// Hooks are switched off: they run in this server's process with its
// environment, and AI members with broad permissions can write them into the
// repository's .git folder (--no-verify alone still runs post-commit,
// post-merge and post-checkout). core.hooksPath points at a folder AgentChat
// never creates, so git finds no hooks there.
export interface GitResult { code: number; stdout: string; stderr: string }

const NO_HOOKS = join(homedir(), '.agentchat', 'no-hooks');

export function git(cwd: string, args: string[], identity?: { name: string; email: string }): Promise<GitResult> {
  const id = identity ? ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`] : [];
  return new Promise(res => {
    execFile('git', [...id, '-c', 'core.quotepath=false', '-c', `core.hooksPath=${NO_HOOKS}`, ...args],
      { cwd, windowsHide: true, maxBuffer: 16 * 1024 * 1024, env: agentEnv('git') as NodeJS.ProcessEnv },
      (err, stdout, stderr) => res({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) }));
  });
}

const lines = (s: string) => s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
export const samePath = (a: string, b: string) =>
  process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);

let available: boolean | null = null;
export async function gitAvailable(): Promise<boolean> {
  if (available === null) available = (await git(process.cwd(), ['--version'])).code === 0;
  return available;
}

export async function head(dir: string): Promise<string | null> {
  const r = await git(dir, ['rev-parse', '--verify', '-q', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

const isAncestor = async (dir: string, a: string, b: string) => (await git(dir, ['merge-base', '--is-ancestor', a, b])).code === 0;

export async function dirtyFiles(dir: string): Promise<string[]> {
  const r = await git(dir, ['status', '--porcelain', '--untracked-files=all']);
  return lines(r.stdout).map(l => l.slice(3));
}

export async function conflictedFiles(dir: string): Promise<string[]> {
  return lines((await git(dir, ['diff', '--name-only', '--diff-filter=U'])).stdout);
}

const merging = (wt: string) => git(wt, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).then(r => r.code === 0);

// Files that still contain conflict markers.
export function filesWithMarkers(wt: string, files: string[]): string[] {
  return files.filter(f => {
    try { return /^(<{7}|>{7})( |$)/m.test(readFileSync(join(wt, f), 'utf8')); } catch { return false; }
  });
}

// Where a worktree's work is merged at the end of a turn: into the main
// checkout (single-person groups, "follow" folders), or into the group's own
// branch, which leaves the main checkout alone (collaboration groups).
export type MergeTarget = { kind: 'main' } | { kind: 'branch'; branch: string };

export const mergeTargetName = (t: MergeTarget) => (t.kind === 'main' ? 'main' : t.branch);
export const targetFromName = (name: string): MergeTarget => (name && name !== 'main' ? { kind: 'branch', branch: name } : { kind: 'main' });

// sparse: folders the worktree checks out (cone mode), set when it is created; empty = all.
export interface Tree { repo: string; path: string; branch: string; target: MergeTarget; sparse?: string[] }

// The commit of a branch, or null when it does not exist.
export async function branchTip(repo: string, branch: string): Promise<string | null> {
  const r = await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`]);
  return r.code === 0 ? r.stdout.trim() : null;
}

// The branch the main checkout has checked out ('HEAD' when detached).
export async function mainBranch(repo: string): Promise<string | null> {
  const r = await git(repo, ['symbolic-ref', '-q', '--short', 'HEAD']);
  return r.code === 0 ? r.stdout.trim() : null;
}

// Create a branch at `at` if it is not there yet; returns its commit.
async function ensureBranch(repo: string, branch: string, at: string): Promise<string | null> {
  const has = await branchTip(repo, branch);
  if (has) return has;
  const r = await git(repo, ['branch', '--', branch, at]);
  return r.code === 0 ? at : null;
}

// Create the member's worktree if it is missing. Heavy ignored folders that
// tests need (node_modules) are linked from the main checkout.
export async function ensureWorktree(t: Tree): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (existsSync(join(t.path, '.git'))) return { ok: true };
  const repoHead = await head(t.repo);
  if (!repoHead) return { ok: false, reason: '仓库还没有任何提交' };
  await git(t.repo, ['worktree', 'prune']);
  mkdirSync(dirname(t.path), { recursive: true });
  // A group branch starts where the main checkout is; once it exists, new
  // worktrees start from it, so everyone in the group works on the same code.
  const base = t.target.kind === 'branch' ? (await ensureBranch(t.repo, t.target.branch, repoHead)) ?? repoHead : repoHead;
  const hasBranch = (await git(t.repo, ['rev-parse', '--verify', '-q', `refs/heads/${t.branch}`])).code === 0;
  // A sparse worktree is added without files, told which folders to keep,
  // then checked out: a large repository (a Unity project, say) is never
  // written out in full. The setting lives in this worktree only.
  const sparse = t.sparse ?? [];
  const add = ['worktree', 'add', ...(sparse.length ? ['--no-checkout'] : [])];
  const r = await git(t.repo, hasBranch ? [...add, t.path, t.branch] : [...add, '-b', t.branch, t.path, base]);
  if (r.code !== 0) return { ok: false, reason: r.stderr.trim().split('\n').pop() ?? 'git worktree add 失败' };
  if (sparse.length) {
    const set = await git(t.path, ['sparse-checkout', 'set', '--cone', '--', ...sparse]);
    const co = set.code === 0 ? await git(t.path, ['checkout', '-q', t.branch]) : set;
    if (co.code !== 0) {
      await git(t.repo, ['worktree', 'remove', '--force', t.path]);
      return { ok: false, reason: `只检出部分目录失败：${co.stderr.trim().split('\n').pop() ?? ''}` };
    }
  }
  const nm = join(t.repo, 'node_modules');
  if (existsSync(nm) && !existsSync(join(t.path, 'node_modules'))) {
    try { symlinkSync(nm, join(t.path, 'node_modules'), 'junction'); } catch { /* tests may need npm install */ }
  }
  return { ok: true };
}

// Before a worktree is deleted: commit what was never committed onto its own
// branch, so the branch keeps it. A merge left half done is abandoned first
// (the AI's own work was committed before that merge began). Returns whether
// something was saved.
export async function saveUncommitted(path: string, author: { name: string; email: string }): Promise<boolean> {
  if (!existsSync(path)) return false;
  if (await merging(path)) await git(path, ['merge', '--abort']);
  if (!(await dirtyFiles(path)).length) return false;
  await addAll(path);
  return (await git(path, ['commit', '-q', '--no-verify', '-m', '清理工作副本前保存的未提交改动'], author)).code === 0;
}

// Stage everything. In a sparse worktree plain `add -A` skips files outside
// the checked-out folders, so a file the AI wrote there would be left
// behind; --sparse stages it too.
async function addAll(path: string) {
  const sparse = (await git(path, ['config', '--get', '--bool', 'core.sparseCheckout'])).stdout.trim() === 'true';
  await git(path, ['add', '-A', ...(sparse ? ['--sparse'] : [])]);
}

// Bytes a worktree takes on disk: the checkout only (the objects live in the
// main repository and are shared). Links are not followed, so the
// node_modules link to the main checkout counts for nothing.
export async function dirSize(path: string): Promise<number> {
  let total = 0;
  const walk = async (dir: string): Promise<void> => {
    let entries: import('node:fs').Dirent[];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { try { total += (await lstat(p)).size; } catch { /* gone meanwhile */ } }
    }
  };
  await walk(path);
  return total;
}

// Remove the worktree and its branch if everything on it was merged.
// Uncommitted changes are committed onto the branch first, which then keeps them.
export async function removeWorktree(repo: string, path: string, branch: string): Promise<{ removed: boolean; branchKept: boolean; saved: boolean }> {
  const saved = await saveUncommitted(path, { name: 'AgentChat', email: 'agentchat@agentchat.local' }).catch(() => false);
  // The node_modules link points at the main checkout's own folder: unlink it
  // first so nothing can follow it while the worktree is deleted.
  const nm = join(path, 'node_modules');
  try { if (lstatSync(nm).isSymbolicLink()) unlinkSync(nm); } catch { /* none */ }
  let removed = !existsSync(path);
  if (!removed) removed = (await git(repo, ['worktree', 'remove', '--force', path])).code === 0;
  await git(repo, ['worktree', 'prune']);
  const exists = (await git(repo, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;
  const branchKept = exists && (await git(repo, ['branch', '-d', branch])).code !== 0;
  return { removed, branchKept, saved };
}

// A worktree made under an earlier root: move it, work in progress included.
export async function moveWorktree(repo: string, from: string, to: string): Promise<boolean> {
  mkdirSync(dirname(to), { recursive: true });
  return (await git(repo, ['worktree', 'move', from, to])).code === 0;
}

// The commit a worktree's work merges into: the main checkout's HEAD, or the
// group branch's tip.
export async function targetHead(t: Tree): Promise<string | null> {
  return t.target.kind === 'branch' ? branchTip(t.repo, t.target.branch) : head(t.repo);
}

// Before a turn: bring a clean worktree up to the target's tip, so the agent
// starts from everyone's merged work. Work in progress is left alone.
export async function syncToTarget(t: Tree): Promise<'synced' | 'current' | 'busy'> {
  const target = await targetHead(t);
  const mine = await head(t.path);
  if (!target || !mine || target === mine) return 'current';
  if ((await dirtyFiles(t.path)).length || (await merging(t.path))) return 'busy';
  if (!(await isAncestor(t.path, mine, target))) return 'busy'; // has unmerged commits
  return (await git(t.path, ['merge', '--ff-only', '-q', target])).code === 0 ? 'synced' : 'busy';
}

export type MergeOutcome =
  | { kind: 'nothing' }
  | { kind: 'merged'; sha: string; base: string; files: string[]; stats: FileStat[] }
  | { kind: 'conflict'; files: string[] }
  | { kind: 'unresolved'; files: string[] }          // markers still in files after a conflict turn
  | { kind: 'blocked'; reason: string };             // main checkout refused (e.g. local changes)

export interface FileStat { path: string; added: number; deleted: number; binary?: boolean }

// Lines added and deleted per file between two commits. Renames count as a
// delete and an add, so every path can be shown on its own.
export async function diffStat(repo: string, base: string, tip: string): Promise<FileStat[]> {
  // -z: paths as they are (no C-style quoting of unusual names), NUL after each record.
  const r = await git(repo, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base, tip]);
  return r.stdout.split('\0').filter(Boolean).map(l => {
    const [a, d, ...p] = l.split('\t');
    const binary = a === '-' && d === '-';
    return { path: p.join('\t'), added: binary ? 0 : Number(a), deleted: binary ? 0 : Number(d), ...(binary ? { binary } : {}) };
  });
}

// The unified diff of one file between two commits, cut at `maxChars`.
// null: a commit is gone (main's history was rewritten).
export async function fileDiff(repo: string, base: string, tip: string, path: string, maxChars: number): Promise<{ diff: string; truncated: boolean } | null> {
  for (const c of [base, tip]) {
    if ((await git(repo, ['cat-file', '-e', `${c}^{commit}`])).code !== 0) return null;
  }
  // --literal-pathspecs: the path is a file name, never a pattern or pathspec magic.
  const r = await git(repo, ['--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '-U3', base, tip, '--', path]);
  if (r.code !== 0) return null;
  if (r.stdout.length <= maxChars) return { diff: r.stdout, truncated: false };
  const cut = r.stdout.lastIndexOf('\n', maxChars);
  return { diff: r.stdout.slice(0, cut > 0 ? cut + 1 : maxChars), truncated: true };
}

// One merge at a time per repository.
const locks = new Map<string, Promise<unknown>>();
function serial<T>(repo: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(repo).toLowerCase();
  const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
  locks.set(key, run.catch(() => {}));
  return run;
}

// After a turn: commit everything in the worktree, bring the target's new
// commits in (conflicts stay in the worktree for the agent), then publish:
//  - main   fast-forward the main checkout (its uncommitted work is protected)
//  - branch fast-forward the group branch; the main checkout stays untouched,
//           unless the person has that very branch checked out — then it is
//           the main checkout that fast-forwards.
export function commitAndMerge(t: Tree, author: { name: string; email: string }, message: string, conflictFiles: string[]): Promise<MergeOutcome> {
  return serial(t.repo, async () => {
    if (conflictFiles.length) {
      const left = filesWithMarkers(t.path, conflictFiles);
      if (left.length) return { kind: 'unresolved', files: left };
    }
    if ((await dirtyFiles(t.path)).length || (await merging(t.path))) {
      await addAll(t.path);
      const c = await git(t.path, ['commit', '-q', '--no-verify', '-m', message], author);
      if (c.code !== 0 && !/nothing to commit/.test(c.stdout + c.stderr)) return { kind: 'blocked', reason: (c.stderr || c.stdout).trim().slice(0, 300) };
    }
    const target = t.target;
    const groupBranch = target.kind === 'branch' ? target.branch : null;
    const where = groupBranch ? `分支 ${groupBranch}` : '主目录';
    for (let attempt = 0; attempt < 2; attempt++) {
      const base = await targetHead(t);
      const mine = await head(t.path);
      if (!base || !mine) return { kind: 'nothing' };
      if (await isAncestor(t.path, mine, base)) return { kind: 'nothing' };   // nothing new
      if (!(await isAncestor(t.path, base, mine))) {
        const m = await git(t.path, ['merge', '--no-edit', '-q', base, '-m', `合并${where}的最新改动（${author.name}）`], author);
        if (m.code !== 0) {
          const files = await conflictedFiles(t.path);
          if (files.length) return { kind: 'conflict', files };
          return { kind: 'blocked', reason: (m.stderr || m.stdout).trim().slice(0, 300) };
        }
      }
      const tip = (await head(t.path))!;
      // A group branch checked out by the person right now is moved through
      // the checkout itself, so its working tree follows along.
      const viaCheckout = !groupBranch || (await mainBranch(t.repo)) === groupBranch;
      if (viaCheckout) {
        const ff = await git(t.repo, ['merge', '--ff-only', '-q', tip]);
        if (ff.code === 0) {
          const stats = await diffStat(t.repo, base, tip);
          return { kind: 'merged', sha: tip, base, files: stats.map(s => s.path), stats };
        }
        if ((await head(t.repo)) === base) {
          // The checkout did not move, so git refused for another reason
          // (usually uncommitted changes in it that overlap).
          return { kind: 'blocked', reason: (ff.stderr || ff.stdout).trim().split('\n').slice(0, 4).join(' ').slice(0, 300) };
        }
        // Someone committed meanwhile: try once more.
        continue;
      }
      // Not checked out anywhere the person uses: move the branch ref itself.
      const moved = await git(t.repo, ['update-ref', `refs/heads/${groupBranch}`, tip, base]);
      if (moved.code === 0) {
        const stats = await diffStat(t.repo, base, tip);
        return { kind: 'merged', sha: tip, base, files: stats.map(s => s.path), stats };
      }
      if ((await branchTip(t.repo, groupBranch!)) !== base) continue;   // moved meanwhile
      return { kind: 'blocked', reason: (moved.stderr || moved.stdout).trim().slice(0, 300) || `无法更新分支 ${groupBranch}` };
    }
    return { kind: 'blocked', reason: `${where}在合并期间不断变化` };
  });
}

// ---- the person's main checkout and a group's branch ----

// A branch name we pass to git: a real local branch, never an option.
export const safeBranch = (b: string) => !!b && !b.startsWith('-') && !/[\s~^:?*[\\]|\.\.|@\{/.test(b) && b.length <= 200;
export const safeRemote = (r: string) => /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(r);

export async function localBranches(repo: string): Promise<string[]> {
  return lines((await git(repo, ['for-each-ref', '--format=%(refname:short)', '--sort=-committerdate', '--count=60', 'refs/heads/'])).stdout);
}

async function listRemotes(repo: string): Promise<string[]> {
  const all = lines((await git(repo, ['remote'])).stdout).filter(safeRemote);
  return all.sort((a, b) => (a === 'origin' ? -1 : b === 'origin' ? 1 : a.localeCompare(b)));
}

// Files changed in the main checkout and not committed (untracked ones do not count).
const trackedChanges = async (repo: string) => lines((await git(repo, ['status', '--porcelain', '--untracked-files=no'])).stdout).length;

// Where each branch is checked out: the main checkout or another worktree.
async function checkedOutAt(repo: string, branch: string): Promise<string | null> {
  const out = (await git(repo, ['worktree', 'list', '--porcelain'])).stdout.split(/\r?\n/);
  let path = '';
  for (const l of out) {
    if (l.startsWith('worktree ')) path = l.slice(9);
    else if (l === `branch refs/heads/${branch}`) return path;
  }
  return null;
}

export interface BranchState {
  exists: boolean; current: string | null; dirty: number; into: string; branches: string[]; remotes: string[]; ahead: number; behind: number;
}

// What the main checkout and the group branch look like. `base`: the starting
// branch the folder plan names ('' = none given).
export async function branchState(repo: string, branch: string, base: string): Promise<BranchState> {
  const [tip, current, dirty, branches, remotes] = await Promise.all([
    branchTip(repo, branch), mainBranch(repo), trackedChanges(repo), localBranches(repo), listRemotes(repo),
  ]);
  const has = (b: string) => branches.includes(b);
  const into = [base, current && current !== branch ? current : '', 'develop', 'main', 'master'].find(b => b && b !== branch && has(b)) ?? '';
  let ahead = 0, behind = 0;
  if (tip && into) {
    const r = await git(repo, ['rev-list', '--left-right', '--count', `refs/heads/${into}...refs/heads/${branch}`]);
    [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number) as [number, number];
  }
  return { exists: !!tip, current, dirty, into, branches, remotes, ahead: ahead || 0, behind: behind || 0 };
}

// Switch the main checkout to a branch. Refused while it has uncommitted
// changes: switching would carry them over or fail halfway.
export function checkoutBranch(repo: string, to: string): Promise<{ ok: boolean; note: string }> {
  return serial(repo, async () => {
    if (!safeBranch(to) || !(await branchTip(repo, to))) return { ok: false, note: `没有分支 ${to}` };
    if ((await mainBranch(repo)) === to) return { ok: true, note: `主目录已经在 ${to} 上` };
    const n = await trackedChanges(repo);
    if (n) return { ok: false, note: `主目录有 ${n} 个文件改了还没提交，先提交或暂存（git stash）再切换` };
    const elsewhere = await checkedOutAt(repo, to);
    if (elsewhere) return { ok: false, note: `${to} 已经在 ${elsewhere} 检出，一个分支只能在一处检出` };
    const r = await git(repo, ['checkout', '-q', to, '--']);
    return r.code === 0 ? { ok: true, note: `主目录已切到 ${to}` } : { ok: false, note: (r.stderr || r.stdout).trim().split('\n').slice(0, 3).join(' ').slice(0, 300) };
  });
}

// The person's own git identity when the repository has one, else ours.
async function identityFor(repo: string, by: string) {
  const has = (await git(repo, ['config', '--get', 'user.email'])).code === 0;
  return has ? undefined : { name: by || 'AgentChat', email: 'agentchat@agentchat.local' };
}

// Merge a group branch into another branch (develop, say), with a merge commit.
//  - `into` checked out in the main checkout: a normal merge there, only when
//    it has no uncommitted changes; a conflict is backed out, nothing is left half done.
//  - not checked out: the merge is computed without any checkout
//    (merge-tree), then the branch is moved, so the main checkout is untouched.
export function mergeBranch(repo: string, from: string, into: string, message: string, by: string): Promise<{ ok: boolean; note: string; conflictFiles?: string[]; sha?: string }> {
  return serial(repo, async () => {
    if (!safeBranch(from) || !safeBranch(into) || from === into) return { ok: false, note: '分支不对' };
    const [fromTip, intoTip] = [await branchTip(repo, from), await branchTip(repo, into)];
    if (!fromTip) return { ok: false, note: `没有分支 ${from}` };
    if (!intoTip) return { ok: false, note: `没有分支 ${into}` };
    if (await isAncestor(repo, fromTip, intoTip)) return { ok: true, note: `${from} 的改动已经都在 ${into} 里了`, sha: intoTip };
    const id = await identityFor(repo, by);
    const at = await checkedOutAt(repo, into);
    if (at && !samePath(at, repo)) return { ok: false, note: `${into} 在 ${at} 检出着，请在那里合并` };
    if (at) {
      const n = await trackedChanges(repo);
      if (n) return { ok: false, note: `主目录在 ${into} 上，有 ${n} 个文件改了还没提交，先提交或暂存再合并` };
      const m = await git(repo, ['merge', '--no-ff', '--no-edit', '-q', '-m', message, `refs/heads/${from}`], id);
      if (m.code === 0) return { ok: true, note: `已把 ${from} 合并到 ${into}`, sha: (await head(repo))! };
      const files = await conflictedFiles(repo);
      await git(repo, ['merge', '--abort']);
      return files.length
        ? { ok: false, note: `合并有冲突，已撤销，主目录保持原样`, conflictFiles: files }
        : { ok: false, note: (m.stderr || m.stdout).trim().split('\n').slice(0, 3).join(' ').slice(0, 300) };
    }
    const mt = await git(repo, ['merge-tree', '--write-tree', '--name-only', '--no-messages', intoTip, fromTip]);
    const out = lines(mt.stdout);
    if (mt.code === 1) return { ok: false, note: '合并有冲突，什么都没改', conflictFiles: out.slice(1) };
    if (mt.code !== 0 || !out[0]) return { ok: false, note: `这台电脑的 git 不支持不检出就合并（需要 2.38 以上），请先把主目录切到 ${into} 再合并` };
    const c = await git(repo, ['commit-tree', out[0], '-p', intoTip, '-p', fromTip, '-m', message], id);
    if (c.code !== 0) return { ok: false, note: c.stderr.trim().slice(0, 300) };
    const sha = c.stdout.trim();
    const u = await git(repo, ['update-ref', `refs/heads/${into}`, sha, intoTip]);
    return u.code === 0 ? { ok: true, note: `已把 ${from} 合并到 ${into}`, sha } : { ok: false, note: `${into} 刚刚变了，请再试一次` };
  });
}

// Derive a ready-to-open PR/MR creation URL for well-known git hosts from a
// remote URL (SSH or HTTPS). Strips credentials so tokens never leak into URLs.
export function buildPrUrl(remoteUrl: string, branch: string, base?: string): string | undefined {
  const raw = remoteUrl.trim();
  if (!raw || !safeBranch(branch)) return undefined;
  let decoded = raw;
  try { decoded = decodeURIComponent(raw); } catch { return undefined; }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(raw) || /(?:^|\/)\.\.(?:\/|$)/.test(decoded)) return undefined;
  let proto = 'https:';
  let host = '';
  let repoPath = '';
  const scp = /^(?:[^@\s/]+@)?([A-Za-z0-9.-]{2,}):\/?([^\\].*)$/.exec(raw);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    host = scp[1]!.toLowerCase();
    repoPath = scp[2]!;
  } else {
    try {
      const u = new URL(raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') proto = u.protocol;
      else if (u.protocol !== 'ssh:' && u.protocol !== 'git:') return undefined;
      host = (u.port && (u.protocol === 'http:' || u.protocol === 'https:') ? u.host : u.hostname).toLowerCase();
      repoPath = u.pathname.replace(/^\/+/, '');
    } catch { return undefined; }
  }
  repoPath = repoPath.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  let decodedPath = repoPath;
  try { decodedPath = decodeURIComponent(repoPath); } catch { return undefined; }
  if (!host || !repoPath || !repoPath.includes('/') || /[\s?#()[\]<>\\"'`]/.test(repoPath) || /[\s?#()[\]<>\\"'`]/.test(decodedPath) || decodedPath.split('/').some(p => !p || p === '.' || p === '..')) return undefined;
  const encBranch = encodeURIComponent(branch);
  const encBase = base && safeBranch(base) && base !== branch ? encodeURIComponent(base) : '';
  if (host === 'github.com' || host.endsWith('.github.com')) {
    return `${proto}//${host}/${repoPath}/compare/${encBase ? `${encBase}...${encBranch}` : encBranch}?expand=1`;
  }
  if (host === 'gitee.com') {
    return `${proto}//${host}/${repoPath}/pull/new?source_branch=${encBranch}${encBase ? `&target_branch=${encBase}` : ''}`;
  }
  if (host === 'bitbucket.org') {
    return `${proto}//${host}/${repoPath}/pull-requests/new?source=${encBranch}${encBase ? `&dest=${encBase}` : ''}`;
  }
  if (host === 'gitlab.com' || /gitlab/i.test(host)) {
    return `${proto}//${host}/${repoPath}/-/merge_requests/new?merge_request%5Bsource_branch%5D=${encBranch}${encBase ? `&merge_request%5Btarget_branch%5D=${encBase}` : ''}`;
  }
  return undefined;
}

// Push a group branch to a configured remote (non-force, bounded timeout,
// non-interactive so credential prompts never stall the repository mutex).
export function pushBranch(repo: string, branch: string, remote = 'origin', base?: string): Promise<{ ok: boolean; note: string; sha?: string; prUrl?: string }> {
  return serial(repo, async () => {
    if (!safeBranch(branch)) return { ok: false, note: '分支名不对' };
    if (!safeRemote(remote)) return { ok: false, note: '远程仓库名不对' };
    const tip = await branchTip(repo, branch);
    if (!tip) return { ok: false, note: `没有分支 ${branch}` };
    const remotes = await listRemotes(repo);
    if (!remotes.includes(remote)) return { ok: false, note: `没有配置远程仓库 ${remote}` };
    const r = await new Promise<GitResult>(res => {
      execFile('git', ['-c', 'core.quotepath=false', '-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'protocol.ext.allow=never', 'push', '-u', remote, `refs/heads/${branch}:refs/heads/${branch}`], {
        cwd: repo, windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
        env: { ...agentEnv('git'), GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', SSH_ASKPASS_REQUIRE: 'never' } as NodeJS.ProcessEnv,
      }, (err, stdout, stderr) => res({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: String(stdout),
        stderr: err && (err as NodeJS.ErrnoException & { killed?: boolean }).killed ? '推送超时（60s），请检查网络或 git 凭据' : String(stderr),
      }));
    });
    if (r.code !== 0) {
      const msg = (r.stderr || r.stdout).replace(/(https?:\/\/)[^@\s/]+@/gi, '$1***@').trim().split('\n').slice(0, 4).join(' ').slice(0, 300);
      return { ok: false, note: msg || `推送到 ${remote} 失败` };
    }
    const urlRes = await git(repo, ['remote', 'get-url', '--push', remote]);
    const url = (urlRes.code === 0 ? urlRes.stdout : (await git(repo, ['remote', 'get-url', remote])).stdout).trim();
    const prUrl = buildPrUrl(url, branch, base);
    const upToDate = /Everything up-to-date/i.test(`${r.stderr}\n${r.stdout}`);
    return { ok: true, note: upToDate ? `${remote} 上的 ${branch} 已经是最新` : `已把 ${branch} 推送到 ${remote}`, sha: tip, ...(prUrl ? { prUrl } : {}) };
  });
}

// root: outside any project folder (default ~/.agentchat/wt), so Claude Code
// and Codex, which look for CLAUDE.md / AGENTS.md in every parent folder, only
// find the repository's own.
export function treeFor(root: string, groupId: string, memberName: string, repo: string, index: number, target: MergeTarget = { kind: 'main' }): Tree {
  const g = groupId.slice(0, 8);
  return {
    repo,
    path: join(root, g, memberName, `${index}-${basename(repo)}`),
    branch: `agentchat/${g}/${memberName}`,
    target,
  };
}
