import type { PermissionTier } from '@agentchat/shared';
import type { ApprovalRequest } from './adapter.ts';
import { classifyCommand, hasParentEscape, insideAny, isAbsLike, isTildePath, type Level } from './commands.ts';

// What to do with a permission request that the workspace rules
// (reads in the workspace, worktree redirects, dir locks) did not settle.
export type Decision =
  | { kind: 'allow'; level: string; reason: string; byRule?: string }
  | { kind: 'deny'; level: string; reason: string; message: string }
  | { kind: 'ask'; level: string; reason: string; approvalKind: 'command' | 'web' | 'outside' | 'tool'; rule: string | null };

const SHELL_TOOLS = /^(Bash|PowerShell)$/;
const READ_TOOLS = /^(Read|Grep|Glob|LS|NotebookRead)$/;
const WRITE_TOOLS = /^(Edit|Write|MultiEdit|NotebookEdit)$/;
// Harmless tools that never need a person, in any tier.
const ALWAYS_OK = /^(WebSearch|TodoWrite|Task|Agent|ExitPlanMode|BashOutput|KillShell|KillBash|ToolSearch|Skill)$/;

const READONLY_MSG = '本群是「只读」模式：只能读文件和运行只读命令（如 ls、git status、cat），不能修改文件或运行其他命令。需要修改请在回复里说明，由人类决定是否放开权限。';
const NODE_OUTSIDE_MSG = '这台电脑的节点只允许访问已放行的目录，不能读写或进入其他路径。';

export const TIER_ORDER: PermissionTier[] = ['readonly', 'default', 'full', 'bypass'];
export function clampTier(tier: PermissionTier, ceiling?: PermissionTier | null): PermissionTier {
  if (!ceiling) return tier;
  const ti = TIER_ORDER.indexOf(tier), ci = TIER_ORDER.indexOf(ceiling);
  if (ti < 0) return 'readonly';
  return ci >= 0 && ci < ti ? ceiling : tier;
}

export interface DecideOptions {
  // Remote nodes enforce a hard boundary around allowedDirs: paths outside
  // the workspace are always denied, even under 'bypass'.
  denyOutside?: boolean;
}

const isOutsideFile = (raw: unknown, roots: string[]) =>
  typeof raw === 'string' && raw.length > 0 && (isTildePath(raw) || hasParentEscape(raw) || (isAbsLike(raw) && !insideAny(raw, roots)));

export function decide(tier: PermissionTier, rules: string[], req: ApprovalRequest, roots: string[], opts: DecideOptions = {}): Decision {
  const ruleSet = new Set(rules);
  const denyOutside = !!opts.denyOutside;

  // Hard boundary on remote nodes: never touch paths outside allowedDirs.
  if (denyOutside) {
    if (req.blockedPath) return { kind: 'deny', level: 'outside', reason: '超出本机允许的目录范围', message: NODE_OUTSIDE_MSG };
    if (SHELL_TOOLS.test(req.tool)) {
      const c = classifyCommand(String(req.input.command ?? ''), roots);
      const out = c.parts.find(p => p.outside);
      if (out) return { kind: 'deny', level: 'outside', reason: out.reason || '超出本机允许的目录范围', message: NODE_OUTSIDE_MSG };
    }
    if (WRITE_TOOLS.test(req.tool) || READ_TOOLS.test(req.tool)) {
      const raw = req.input.file_path ?? req.input.notebook_path ?? req.input.path;
      if (isOutsideFile(raw, roots)) {
        return { kind: 'deny', level: 'outside', reason: '超出本机允许的目录范围', message: NODE_OUTSIDE_MSG };
      }
    }
  }

  // Bypass: the creator chose to let everything through, outside the workspace too.
  if (tier === 'bypass') {
    const level = req.blockedPath ? 'outside' : SHELL_TOOLS.test(req.tool) ? classifyCommand(String(req.input.command ?? ''), roots).level : 'tool';
    return { kind: 'allow', level, reason: '全部放行' };
  }

  // A path outside the workspace: never automatic, whatever the tier.
  if (req.blockedPath) {
    if (tier === 'readonly') return { kind: 'deny', level: 'outside', reason: '访问工作区以外的路径', message: READONLY_MSG };
    return { kind: 'ask', level: 'outside', reason: '访问工作区以外的路径', approvalKind: 'outside', rule: null };
  }

  if (SHELL_TOOLS.test(req.tool)) {
    const cmd = String(req.input.command ?? '');
    const c = classifyCommand(cmd, roots);
    const out = c.parts.find(p => p.outside);
    if (out) {
      if (tier === 'readonly') return { kind: 'deny', level: 'outside', reason: out.reason || '访问工作区以外的路径', message: READONLY_MSG };
      return { kind: 'ask', level: 'outside', reason: out.reason || '访问工作区以外的路径', approvalKind: 'outside', rule: null };
    }
    if (tier === 'readonly') {
      return c.level === 'read'
        ? { kind: 'allow', level: c.level, reason: '' }
        : { kind: 'deny', level: c.level, reason: c.reason || '会修改文件或执行程序', message: READONLY_MSG };
    }
    if (tier === 'full' || c.level === 'read' || c.level === 'safe') return { kind: 'allow', level: c.level, reason: c.reason };
    // default tier, unknown or dangerous: allowed only if every such part is covered by a rule.
    const needs = c.parts.filter(p => p.level === 'unknown' || p.level === 'danger');
    const uncovered = needs.filter(p => !ruleSet.has(p.rule));
    if (!uncovered.length) return { kind: 'allow', level: c.level, reason: c.reason, byRule: needs.map(p => p.rule).join('、') };
    const worst = uncovered.find(p => p.level === 'danger') ?? uncovered[0]!;
    return { kind: 'ask', level: worst.level as Level, reason: worst.reason, approvalKind: 'command', rule: worst.rule };
  }

  if (ALWAYS_OK.test(req.tool)) return { kind: 'allow', level: 'tool', reason: '' };

  if (req.tool === 'WebFetch') {
    if (tier === 'readonly') return { kind: 'deny', level: 'web', reason: '联网读取网页', message: READONLY_MSG };
    if (tier === 'full') return { kind: 'allow', level: 'web', reason: '' };
    let host = '';
    try { host = new URL(String(req.input.url ?? '')).host; } catch { /* keep empty */ }
    const rule = host ? `WebFetch ${host}` : 'WebFetch';
    if (ruleSet.has(rule)) return { kind: 'allow', level: 'web', reason: '', byRule: rule };
    return { kind: 'ask', level: 'web', reason: '联网读取网页', approvalKind: 'web', rule };
  }

  if (WRITE_TOOLS.test(req.tool) || READ_TOOLS.test(req.tool)) {
    const raw = req.input.file_path ?? req.input.notebook_path ?? req.input.path;
    const write = WRITE_TOOLS.test(req.tool);
    if (isOutsideFile(raw, roots)) {
      if (tier === 'readonly') return { kind: 'deny', level: 'outside', reason: '访问工作区以外的路径', message: READONLY_MSG };
      return { kind: 'ask', level: 'outside', reason: write ? '修改工作区以外的文件' : '读取工作区以外的文件', approvalKind: 'outside', rule: null };
    }
    if (tier === 'readonly' && write) return { kind: 'deny', level: 'write', reason: '修改文件', message: READONLY_MSG };
    return { kind: 'allow', level: write ? 'write' : 'read', reason: '' };
  }

  // Anything else (MCP tools from the user's settings, new built-ins).
  if (tier === 'readonly') return { kind: 'deny', level: 'tool', reason: '未知工具', message: READONLY_MSG };
  if (tier === 'full') return { kind: 'allow', level: 'tool', reason: '' };
  if (ruleSet.has(req.tool)) return { kind: 'allow', level: 'tool', reason: '', byRule: req.tool };
  return { kind: 'ask', level: 'tool', reason: '不在常用工具清单里', approvalKind: 'tool', rule: req.tool };
}
