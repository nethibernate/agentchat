import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Runtime, SkillInfo } from '@agentchat/shared';
import type { Store } from '../store.ts';
import type { AgentAdapter, ApprovalRequest, CompactResult } from './adapter.ts';
import { summarizeTool } from './adapter.ts';
import { runtimeKind } from './catalog.ts';
import { insideAny } from './commands.ts';
import type { AgentHost, CompactSpec, PermitResult, PrepareRequest, PreparedTurn, RunSpec } from './host.ts';
import type { GroupToolServer } from './mcp-http.ts';
import { decide } from './permissions.ts';
import { AgentWorkspaces, type TurnDirs } from './workspace.ts';

export interface LocalHostOptions {
  mcp?: GroupToolServer;      // group tools over MCP for ACP agents
  worktreeRoot: string;       // AI members' git worktrees
  protectedPaths?: string[];  // AgentChat's own data: file tools may not touch it
}

// Runs AI members' turns on this computer, in this process.
export class LocalHost implements AgentHost {
  private workspaces: AgentWorkspaces;

  constructor(private store: Store, private adapters: Record<string, AgentAdapter>, private dataDir: string, private opts: LocalHostOptions) {
    this.workspaces = new AgentWorkspaces(store, opts.worktreeRoot, opts.protectedPaths);
  }

  private adapter(runtime: Runtime): AgentAdapter | undefined {
    return this.adapters[runtimeKind(runtime)];
  }

  available(runtime: Runtime): boolean {
    return !!this.adapter(runtime);
  }

  canCompact(runtime: Runtime): boolean {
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
    const skillRoot = skills.length && (kind === 'claude-code' || kind === 'codex') ? this.skillRoot(skills) : undefined;
    dirs.readRoots = [...skills.map(s => s.dir), ...(skillRoot ? [skillRoot] : [])];
    const approve = (r: ApprovalRequest) => this.permit(req, dirs, r);
    let toolsReg: { url: string; release: () => void } | undefined;
    return {
      dirs: {
        cwd: dirs.cwds[0] ?? process.cwd(),
        lines: dirs.lines, conflicts: dirs.conflicts, usesWorktrees: dirs.trees.length > 0, warnings: dirs.warnings,
        skillRoot,
      },
      approve,
      run: (spec: RunSpec) => {
        const tier = permits.policy().tier;
        const editsAllowed = dirs.editsAllowed && tier !== 'readonly';
        // ACP agents reach the group tools over MCP at a per-turn URL.
        if (kind === 'acp') toolsReg = this.opts.mcp?.register(spec.tools);
        return adapter.run({
          runtime: req.runtime,
          model: spec.model,
          effort: spec.effort,
          cwds: dirs.cwds,
          editsAllowed,
          writableDirs: editsAllowed ? [...dirs.trees.map(t => t.path), ...dirs.owned] : [],
          fullAccess: editsAllowed && tier === 'bypass',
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
  private permit(turn: PrepareRequest, dirs: TurnDirs, req0: ApprovalRequest): Promise<PermitResult> {
    const { group, me, workspace, permits } = turn;
    const groupId = group.id, memberId = me.id;
    const { tier, rules } = permits.policy();
    const roots = [...(workspace?.dirs.map(d => d.path) ?? []), ...turn.dirs.map(d => d.path),
      ...this.store.listWorktrees(groupId).map(w => w.path), ...(dirs.readRoots ?? [])];
    // Claude Code reports a "blocked path" for file commands even inside the
    // working dirs; only a path outside every workspace dir is really outside.
    const req = req0.blockedPath && insideAny(req0.blockedPath, roots) ? { ...req0, blockedPath: undefined } : req0;
    const detail = req.blockedPath ? `${summarizeTool(req.tool, req.input)}（工作区外：${req.blockedPath}）` : summarizeTool(req.tool, req.input);
    const canEdit = dirs.editsAllowed && tier !== 'readonly';
    const auto = this.workspaces.autoDecide(groupId, workspace, dirs, req, canEdit);
    if (auto) {
      if (!auto.allow) permits.audit({ memberId, tool: req.tool, detail, level: 'workspace', reason: auto.message ?? '', decision: 'auto-deny', decidedBy: null });
      return Promise.resolve(auto);
    }
    const d = decide(tier, rules, req, roots);
    if (d.kind === 'allow') {
      permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: d.byRule ? 'rule' : 'auto-allow', decidedBy: d.byRule ? `规则「${d.byRule}」` : null });
      return Promise.resolve({ allow: true });
    }
    if (d.kind === 'deny') {
      permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'auto-deny', decidedBy: null });
      return Promise.resolve({ allow: false, message: d.message });
    }
    const auditId = permits.audit({ memberId, tool: req.tool, detail, level: d.level, reason: d.reason, decision: 'pending', decidedBy: null });
    return permits.ask(req, detail, d.reason, d.approvalKind, d.rule, auditId);
  }

  compact(spec: CompactSpec): Promise<CompactResult> {
    const adapter = this.adapter(spec.runtime);
    if (!adapter?.compact) return Promise.resolve({ ok: false, message: '这个运行方式不支持手动压缩' });
    const cwd = spec.cwd || spec.workspace?.dirs[0]?.path || process.cwd();
    return adapter.compact({ runtime: spec.runtime, model: spec.model, sessionId: spec.sessionId, cwd, signal: spec.signal });
  }

  removeGroup(groupId: string): Promise<string[]> {
    return this.workspaces.removeAll(groupId, this.store.listWorktrees(groupId));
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
