import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { BranchOp, BranchOpResult, GroupBranch, GroupDoc, Member, Runtime, SkillInfo, WorktreeInfo, WorktreeRemoval, WorktreeUsage } from '@agentchat/shared';
import { branchState, checkoutBranch, fileDiff as gitFileDiff, mergeBranch, pushBranch } from '../git/worktree.ts';
import type { AgentAdapter, ApprovalRequest, CompactResult } from './adapter.ts';
import { summarizeTool } from './adapter.ts';
import { runtimeKind } from './catalog.ts';
import { insideAny, isAbsLike, isTildePath } from './commands.ts';
import type { AgentHost, BranchQuery, CompactSpec, DiffQuery, PermitResult, PrepareRequest, PreparedTurn, RunSpec } from './host.ts';
import type { GroupToolServer } from './mcp-http.ts';
import { larkCli, runLarkCommand } from './lark.ts';
import { ID_RULE } from './library.ts';
import { decide } from './permissions.ts';
import { AgentWorkspaces, type TurnDirs, type WorktreeRecords } from './workspace.ts';

export interface LocalHostOptions {
  mcp?: GroupToolServer;      // group tools over MCP for ACP agents
  worktreeRoot: string;       // AI members' git worktrees
  protectedPaths?: string[];  // AgentChat's own data: file tools may not touch it
  restrictOutside?: boolean;  // remote node: hard-deny any access outside allowedDirs even in bypass
}

// Runs AI members' turns on this computer, in this process.
export class LocalHost implements AgentHost {
  private workspaces: AgentWorkspaces;

  constructor(private store: WorktreeRecords, private adapters: Record<string, AgentAdapter>, private dataDir: string, private opts: LocalHostOptions) {
    this.workspaces = new AgentWorkspaces(store, opts.worktreeRoot, opts.protectedPaths);
  }

  private adapter(runtime: Runtime): AgentAdapter | undefined {
    return this.adapters[runtimeKind(runtime)];
  }

  unavailable(runtime: Runtime, me: Member): string | null {
    return this.adapter(runtime) ? null : `${me.name} 的运行方式（${runtime}）在这台电脑上不可用，它不会回复。`;
  }

  // The runtime kinds this computer can run (a node reports them to the Hub).
  kinds(): string[] {
    return Object.keys(this.adapters);
  }

  // Runtime kinds that support manual session compaction on this computer.
  compactKinds(): string[] {
    return Object.entries(this.adapters).filter(([, a]) => !!a.compact).map(([k]) => k);
  }

  canCompact(runtime: Runtime, _me?: Member): boolean {
    return !!this.adapter(runtime)?.compact;
  }

  async prepare(req: PrepareRequest): Promise<PreparedTurn> {
    const { group, me, skills, permits } = req;
    const kind = runtimeKind(req.runtime);
    const adapter = this.adapter(req.runtime);
    if (!adapter) throw new Error(`运行方式 ${req.runtime} 在这台电脑上不可用`);
    const dirs = await this.workspaces.prepare(group, me, req.dirs, { readOnly: req.readOnly });
    // Skills: Claude Code and Codex load them natively from a generated folder;
    // other runtimes get a list in the prompt and read SKILL.md themselves.
    // Ignore entries without a local dir (e.g. stripped remote-node paths) so
    // an empty string can never resolve to process.cwd() in readRoots.
    const localSkills = skills.filter(s => !!s.dir);
    const skillRoot = localSkills.length && (kind === 'claude-code' || kind === 'codex') ? this.skillRoot(localSkills) : undefined;
    dirs.readRoots = [...dirs.refRoots, ...localSkills.map(s => s.dir), ...(skillRoot ? [skillRoot] : [])];
    if (req.docs?.length || !dirs.cwds.length) {
      const m = this.mirrorDocs(group.id, req.docs ?? []);
      dirs.readRoots.push(m.dir);
      dirs.docsDir = m.dir;
      if (!dirs.cwds.includes(m.dir)) dirs.cwds.push(m.dir);
      if (req.docs?.length) {
        dirs.lines.push(`${m.dir}（本群共享资料的只读副本，${req.docs.length} 份，每轮开始时更新。要改资料用 write_doc，直接改这里的文件不会生效）`);
        if (m.failed.length) dirs.warnings.push(`这些资料没能写到本机副本里（文件名在这台电脑上不可用），请用 read_doc 读：${m.failed.join('、')}`);
      }
    }
    const approve = (r: ApprovalRequest) => this.permit(req, dirs, r);
    const mcp = this.opts.mcp;
    const restrictOutside = !!this.opts.restrictOutside;
    let toolsReg: { url: string; release: () => void } | undefined;
    const cwd = dirs.cwds[0] ?? process.cwd();
    const hasLark = !!larkCli();
    return {
      dirs: {
        cwd,
        lines: dirs.lines, conflicts: dirs.conflicts, usesWorktrees: dirs.trees.length > 0, warnings: dirs.warnings,
        skillRoot,
        lark: hasLark,
      },
      approve,
      runLark: hasLark ? (args, signal) => runLarkCommand(args, cwd, signal) : undefined,
      run: async function* (this: void, spec: RunSpec) {
        const tier = (await permits.policy()).tier;
        const editsAllowed = dirs.editsAllowed && tier !== 'readonly';
        // ACP agents reach the group tools over MCP at a per-turn URL.
        if (kind === 'acp') toolsReg = mcp?.register(spec.tools);
        const fullAccess = editsAllowed && tier === 'bypass' && !restrictOutside && dirs.refRoots.length === 0;
        yield* adapter.run({
          runtime: req.runtime,
          model: spec.model,
          effort: spec.effort,
          cwds: dirs.cwds,
          editsAllowed,
          writableDirs: editsAllowed ? [...dirs.trees.map(t => t.path), ...dirs.owned] : [],
          fullAccess,
          prompt: spec.prompt,
          systemAppend: spec.systemAppend,
          skillRoot,
          resumeId: spec.resumeId,
          signal: spec.signal,
          budgetUsd: spec.budgetUsd,
          tools: spec.tools,
          toolsUrl: toolsReg?.url,
          approve,
        });
      },
      hasTrees: () => dirs.trees.length > 0,
      finish: (reply, tasks) => this.workspaces.finish(group, me, dirs, reply, tasks),
      afterFailure: () => this.workspaces.afterFailure(group, me, dirs),
      release: () => {
        toolsReg?.release();
        toolsReg = undefined;
        this.workspaces.release(me.id);
      },
    };
  }

  // Settle a permission request: workspace rules first (reads, worktree
  // redirects, dir locks), then the group's tier and rules. Every decision
  // except routine workspace reads is written to the audit log.
  private async permit(turn: PrepareRequest, dirs: TurnDirs, req0: ApprovalRequest): Promise<PermitResult> {
    const { me, permits } = turn;
    const memberId = me.id;
    const { tier, rules } = await permits.policy();
    const roots = [...turn.dirs.map(d => d.path), ...dirs.trees.map(w => w.path), ...(dirs.readRoots ?? [])];
    // Claude Code reports a "blocked path" for file commands even inside the
    // working dirs; only a path outside every bound dir is really outside.
    // For file tools with a relative path (e.g. "../../.env"), resolve it
    // against this turn's cwd for policy checks without mutating req0.input.
    let req = req0.blockedPath && insideAny(req0.blockedPath, roots) ? { ...req0, blockedPath: undefined } : req0;
    const baseCwd = dirs.cwds[0];
    if (baseCwd && /^(Read|Grep|Glob|LS|NotebookRead|Edit|Write|MultiEdit|NotebookEdit)$/.test(req.tool)) {
      const keyName = req.input.file_path !== undefined ? 'file_path' : req.input.notebook_path !== undefined ? 'notebook_path' : req.input.path !== undefined ? 'path' : null;
      const raw = keyName ? req.input[keyName] : undefined;
      if (keyName && typeof raw === 'string' && raw && !isAbsLike(raw) && !isTildePath(raw)) {
        req = { ...req, input: { ...req.input, [keyName]: resolve(baseCwd, raw) } };
      }
    }
    const detail = req.blockedPath ? `${summarizeTool(req.tool, req.input)}（工作目录外：${req.blockedPath}）` : summarizeTool(req.tool, req.input);
    const canEdit = dirs.editsAllowed && tier !== 'readonly';
    const auto = this.workspaces.autoDecide(dirs, req, canEdit);
    if (auto) {
      if (!auto.allow) await permits.audit({ memberId, tool: req.tool, detail, level: 'workspace', reason: auto.message ?? '', decision: 'auto-deny', decidedBy: null });
      return auto;
    }
    const d = decide(tier, rules, req, roots, { denyOutside: !!this.opts.restrictOutside });
    if (d.kind === 'allow') {
      await permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: d.byRule ? 'rule' : 'auto-allow', decidedBy: d.byRule ? `规则「${d.byRule}」` : null });
      return { allow: true };
    }
    if (d.kind === 'deny') {
      await permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'auto-deny', decidedBy: null });
      return { allow: false, message: d.message };
    }
    const auditId = await permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'pending', decidedBy: null });
    return permits.ask(req, detail, d.reason, d.approvalKind, d.rule, auditId);
  }

  compact(spec: CompactSpec): Promise<CompactResult> {
    const adapter = this.adapter(spec.runtime);
    if (!adapter?.compact) return Promise.resolve({ ok: false, message: '这个运行方式不支持手动压缩' });
    const cwd = spec.cwd || process.cwd();
    return adapter.compact({ runtime: spec.runtime, model: spec.model, sessionId: spec.sessionId, cwd, signal: spec.signal });
  }

  removeGroup(groupId: string, trees: WorktreeInfo[]): Promise<string[]> {
    if (safeSegment(groupId)) {
      try { rmSync(join(this.dataDir, 'group-docs', groupId), { recursive: true, force: true }); } catch { /* in use: harmless leftovers */ }
    }
    return this.workspaces.removeAll(groupId, trees);
  }

  removeTrees(groupId: string, trees: WorktreeInfo[]): Promise<WorktreeRemoval[]> {
    return this.workspaces.removeTrees(groupId, trees);
  }

  measure(trees: WorktreeInfo[]): Promise<WorktreeUsage[]> {
    return this.workspaces.measure(trees);
  }

  async branches(list: BranchQuery[]): Promise<GroupBranch[]> {
    const out: GroupBranch[] = [];
    for (const q of list) {
      const s = await branchState(q.repo, q.branch, q.base).catch(() => null);
      out.push(s ? { memberId: q.memberId, repo: q.repo, branch: q.branch, online: true, ...s }
        : { memberId: q.memberId, repo: q.repo, branch: q.branch, online: true, exists: false, current: null, dirty: 0, into: '', branches: [], remotes: [], ahead: 0, behind: 0 });
    }
    return out;
  }

  branchOp(q: BranchQuery, op: BranchOp, by: string, message: string): Promise<BranchOpResult> {
    if (op.op === 'checkout') return checkoutBranch(q.repo, op.to);
    if (op.op === 'push') return pushBranch(q.repo, q.branch, op.remote || 'origin', op.base || q.base);
    return mergeBranch(q.repo, q.branch, op.into, message, by);
  }

  fileDiff(q: DiffQuery): Promise<{ diff: string; truncated: boolean } | null> {
    return gitFileDiff(q.repo, q.base, q.tip, q.path, q.maxChars);
  }

  // The group's documents as files under the data folder: written when their
  // text changed, removed when the document was deleted. Doc paths are checked
  // on write (no '..', no absolute paths); a name this computer cannot hold
  // (e.g. CON on Windows) is skipped and reported.
  private mirrorDocs(groupId: string, docs: GroupDoc[]): { dir: string; failed: string[] } {
    if (!safeSegment(groupId)) throw new Error('群组标识无效');
    const dir = join(this.dataDir, 'group-docs', groupId);
    mkdirSync(dir, { recursive: true });
    const failed: string[] = [];
    const keep = new Set<string>();
    for (const d of docs) {
      const file = join(dir, ...d.path.split('/'));
      if (relative(dir, file).startsWith('..')) { failed.push(d.path); continue; }
      keep.add(file);
      try {
        if (existsSync(file) && readFileSync(file, 'utf8') === d.body) continue;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, d.body);
      } catch { failed.push(d.path); }
    }
    const sweep = (at: string) => {
      for (const e of readdirSync(at, { withFileTypes: true })) {
        const p = join(at, e.name);
        if (e.isDirectory()) { sweep(p); if (!readdirSync(p).length) rmSync(p, { recursive: true }); }
        else if (!keep.has(p)) rmSync(p, { force: true });
      }
    };
    try { sweep(dir); } catch { /* a file in use: it goes next turn */ }
    return { dir, failed };
  }

  // A folder that is both a Claude Code plugin and a Codex skills root,
  // linking to the chosen skill folders (same set → same folder).
  private skillRoot(skills: SkillInfo[]): string {
    const key = createHash('sha1').update(skills.map(s => `${s.name}=${s.dir}`).sort().join('\n')).digest('hex').slice(0, 12);
    const root = join(this.dataDir, 'skill-roots', key);
    if (existsSync(join(root, '.claude-plugin', 'plugin.json'))) return root;
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'skills'), { recursive: true });
    for (const s of skills) {
      if (!safeSegment(s.name)) continue;
      const link = join(root, 'skills', s.name);
      if (existsSync(link)) continue;
      try { symlinkSync(s.dir, link, 'junction'); } catch { cpSync(s.dir, link, { recursive: true }); }
    }
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({
      name: 'agentchat-skills', version: '0.1.0', description: 'Skills chosen for this AgentChat member',
    }, null, 2));
    return root;
  }
}

const safeSegment = (v: string) => ID_RULE.test(v) && v !== '.' && v !== '..' && !v.includes('/') && !v.includes('\\');
