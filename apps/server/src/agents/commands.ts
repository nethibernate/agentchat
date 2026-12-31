import { basename, isAbsolute, relative, resolve } from 'node:path';

// Classifies a shell command (bash or PowerShell) for the permission tiers.
//   read    — only reads (allowed even in a read-only group)
//   safe    — ordinary dev work inside the workspace: run tests/builds, edit files
//   unknown — not on any list (asks in the default tier)
//   danger  — deletes files, pushes, rewrites history, installs, downloads, system-level
// A compound command (&&, ||, ;, |) takes its most severe part.
export type Level = 'read' | 'safe' | 'unknown' | 'danger';

export interface Part { level: Level; reason: string; rule: string; text: string; outside?: boolean }
export interface Classified { level: Level; reason: string; parts: Part[] }

const RANK: Record<Level, number> = { read: 0, safe: 1, unknown: 2, danger: 3 };

type Sep = '|' | '&&' | '||' | ';' | '\n' | '{' | '}';
type Segment = { kind: 'cmd'; text: string } | { kind: 'sep'; sep: Sep };

// Split on && || ; | { } and newlines, outside quotes, preserving separators
// so pipeline/loop scopes stay bounded to the pipeline or block that created them.
// Returns null when the command uses substitution we cannot see through.
function splitSegments(cmd: string): Segment[] | null {
  const out: Segment[] = [];
  let cur = '', q: string | null = null, varBraces = 0;
  const flush = () => { const t = cur.trim(); if (t) out.push({ kind: 'cmd', text: t }); cur = ''; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!, n = cmd[i + 1];
    if (q) {
      if (c === q) q = null;
      else if (q === '"' && c === '$' && n === '(') return null;
      cur += c;
      continue;
    }
    if (c === '"' || c === "'") { q = c; cur += c; continue; }
    if (c === '`' || (c === '$' && n === '(') || (c === '<' && n === '(')) return null;
    // Bash line continuation `\<newline>` outside quotes: only join when `\`
    // follows whitespace (so Windows paths like `C:\foo\` stay intact) AND
    // either right after a separator (`&& \` / `| \`) or inside a bash
    // `for <var> in ...` header (invalid in PowerShell, so joining can never
    // hide a second PowerShell command on the next line).
    if (c === '\\' && (n === '\n' || (n === '\r' && cmd[i + 2] === '\n'))) {
      const prevWs = i === 0 || /\s/.test(cmd[i - 1]!);
      if (prevWs && (cur.trim() === '' || /^\s*(?:(?:then|do|else)\s+)*for\s+[A-Za-z_][A-Za-z0-9_]*\s+in\b/.test(cur))) {
        i += n === '\r' ? 2 : 1;
        if (cur.trim()) cur += ' ';
        continue;
      }
    }
    if ((c === '&' && n === '&') || (c === '|' && n === '|')) {
      flush();
      out.push({ kind: 'sep', sep: (c + n) as '&&' | '||' });
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '\n' || c === '\r') {
      flush();
      out.push({ kind: 'sep', sep: c === '\r' ? '\n' : c });
      continue;
    }
    // Blocks: `if (x) { a } else { b }` — each command inside is judged on its own.
    // `${VAR}` is a variable, not a block.
    if (c === '{' && cmd[i - 1] === '$') { varBraces++; cur += c; continue; }
    if (c === '}' && varBraces > 0) { varBraces--; cur += c; continue; }
    if (c === '{' || c === '}') {
      flush();
      out.push({ kind: 'sep', sep: c });
      continue;
    }
    if (c === '&' && cur.trim() === '') continue; // PowerShell call operator: & "C:\x.exe"
    cur += c;
  }
  flush();
  return out;
}

// Split on && || ; | and newlines, outside quotes. Returns null when the
// command uses substitution we cannot see through.
export function splitCommand(cmd: string): string[] | null {
  const segs = splitSegments(cmd);
  return segs ? segs.filter((s): s is { kind: 'cmd'; text: string } => s.kind === 'cmd').map(s => s.text) : null;
}

function tokens(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

const key = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
export const insideAny = (p: string, roots: string[]) => !!p && roots.some(r => {
  if (!r) return false;
  const rel = relative(key(r), key(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
});
export function longestRootMatch(p: string, roots: string[]): { root: string; len: number } | null {
  if (!p) return null;
  const kp = key(p);
  let best: { root: string; len: number } | null = null;
  for (const r of roots) {
    if (!r) continue;
    const kr = key(r);
    const rel = relative(kr, kp);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) {
      if (!best || kr.length > best.len) best = { root: r, len: kr.length };
    }
  }
  return best;
}
export const isAbsLike = (p: string) => isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
export const isTildePath = (p: string) => /^~(?:[\\/]|$)/.test(p);
export const hasParentEscape = (p: string) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
const hasEnvPathRef = (p: string) => /\$(?:\{[^}]+\}|env:[A-Za-z_]\w*|[A-Za-z_]\w*)|%[A-Za-z_]\w*%/i.test(p);
const BARE_DRIVE_RE = /^[A-Za-z]:$/;
const PS_PROVIDER_RE = /^(?:hkcu|hklm|hkcr|hku|hkcc|env|cert|variable|function|alias|wsman|registry):(?:[\\/]|$|:)/i;

interface BlockFrame {
  pipeSafe: boolean;
  blockVar: string | null;
}

interface CmdScope {
  // Loop variables whose items were all verified inside the workspace roots.
  safeVars: Set<string>;
  // Active bash `for ... in ...` variable stack (popped on `done`).
  loopStack: string[];
  // PowerShell `foreach ($x in ...)` variable waiting for its `{ ... }` block.
  pendingBlockVar: string | null;
  // True when the current PowerShell pipeline stage receives workspace-local
  // filesystem items (e.g. `Get-ChildItem ... | ForEach-Object { ... }`).
  pipeSafe: boolean;
  // True only immediately after a PowerShell scriptblock pipeline consumer
  // (`ForEach-Object` / `Where-Object` / `%` / `?` / ...) so `{ ... }` opens a
  // PowerShell pipeline scriptblock rather than a bash command group.
  pipeBlockReady: boolean;
  blockStack: BlockFrame[];
}

const newScope = (): CmdScope => ({ safeVars: new Set(), loopStack: [], pendingBlockVar: null, pipeSafe: false, pipeBlockReady: false, blockStack: [] });

// Pipeline sources whose items are workspace-local paths when their own args stay inside roots.
const PIPE_LIST_CMDS = new Set(['get-childitem', 'gci', 'get-item', 'gi', 'dir', 'ls', 'find', 'resolve-path']);
// Pipeline stages that iterate/filter/sort those items without introducing external paths.
const PIPE_PASS_CMDS = new Set(['foreach-object', 'foreach', '%', 'where-object', 'where', '?', 'sort-object', 'sort', 'select-object', 'select']);
const PIPE_VAR_RE = /^\$(?:_|PSItem)(?:\.(?:FullName|Name|BaseName|DirectoryName|PSPath|Extension))?$/i;

function deleteSafeVar(scope: CmdScope | undefined, name: string): void {
  if (!scope) return;
  scope.safeVars.delete(name);
  for (let i = scope.loopStack.length - 1; i >= 0; i--) {
    if (scope.loopStack[i] === name) scope.loopStack.splice(i, 1);
  }
  if (scope.pendingBlockVar === name) scope.pendingBlockVar = null;
}

function advanceScopeSep(scope: CmdScope, sep: Sep): void {
  if (sep === '{') {
    const blockPipe = scope.pipeSafe && scope.pipeBlockReady;
    scope.blockStack.push({ pipeSafe: blockPipe, blockVar: scope.pendingBlockVar });
    scope.pipeSafe = blockPipe;
    scope.pipeBlockReady = false;
    scope.pendingBlockVar = null;
    return;
  }
  if (sep === '}') {
    const frame = scope.blockStack.pop();
    scope.pipeSafe = frame ? frame.pipeSafe : false;
    scope.pipeBlockReady = false;
    if (frame?.blockVar && !scope.loopStack.includes(frame.blockVar) && !scope.blockStack.some(b => b.blockVar === frame.blockVar)) {
      scope.safeVars.delete(frame.blockVar);
    }
    return;
  }
  if (sep === '|') {
    scope.pipeBlockReady = false;
    return;
  }
  // Statement boundary (`;`, `\n`, `&&`, `||`): reset `pipeSafe` outside pipe
  // blocks, or restore the enclosing block's pipeline state inside `{ ... }`.
  scope.pipeSafe = scope.blockStack.length ? scope.blockStack[scope.blockStack.length - 1]!.pipeSafe : false;
  scope.pipeBlockReady = false;
  if (sep === ';' || sep === '\n') scope.pendingBlockVar = null;
}

function isSafeScopedVar(v: string, scope?: CmdScope): boolean {
  if (!scope) return false;
  if (scope.pipeSafe && scope.blockStack.length > 0 && scope.blockStack[scope.blockStack.length - 1]!.pipeSafe && PIPE_VAR_RE.test(v)) {
    return true;
  }
  const m = v.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:(\.[A-Za-z_]\w*)|([\\/])(.*))?$/);
  if (m) {
    const name = m[1] ?? m[2]!;
    if (!scope.safeVars.has(name)) return false;
    if (m[3] !== undefined) return /^\.(?:FullName|Name|BaseName|DirectoryName|PSPath|Extension)$/i.test(m[3]);
    const rest = m[5];
    if (rest === undefined) return true;
    if (/^[\\/]/.test(rest) || rest.includes(':')) return false;
    return !hasParentEscape(rest) && !hasEnvPathRef(rest);
  }
  return false;
}

function isOutsideSingle(v: string, roots: string[], scope?: CmdScope): boolean {
  if (!v) return false;
  if (isSafeScopedVar(v, scope)) return false;
  return isTildePath(v) || hasParentEscape(v) || hasEnvPathRef(v)
    || BARE_DRIVE_RE.test(v) || PS_PROVIDER_RE.test(v)
    || (isAbsLike(v) && !insideAny(v, roots));
}

function isOutsideToken(v: string, roots: string[], scope?: CmdScope): boolean {
  if (!v) return false;
  if (isSafeScopedVar(v, scope)) return false;
  if (v.includes(',')) return v.split(',').some(seg => isOutsideSingle(seg.trim(), roots, scope));
  return isOutsideSingle(v, roots, scope);
}

// Arguments that name a path outside the workspace: absolute paths not under
// any root, home-directory (~/) paths, env-var paths ($HOME, $env:..., %VAR%),
// or relative parent traversal (../). Inspects flag values after '=' or ':'
// (PowerShell -Path:C:\...) and attached POSIX short options (e.g. -f/etc/passwd).
function outsidePaths(args: string[], roots: string[], scope?: CmdScope): string[] {
  const out: string[] = [];
  for (const a of args) {
    let v = a;
    if (a.startsWith('-')) {
      const sep = a.search(/[=:]/);
      if (sep >= 0) {
        v = a.slice(sep + 1).replace(/^["']|["']$/g, '');
      } else if (/^-[A-Za-z](?:[\\/~$%]|[A-Za-z]:[\\/]|\.\.(?:[\\/]|$))/.test(a)) {
        v = a.slice(2).replace(/^["']|["']$/g, '');
      } else {
        continue;
      }
    }
    if (isOutsideToken(v, roots, scope)) out.push(v);
  }
  return out;
}

const READ_CMDS = new Set([
  '[', '[[', 'ls', 'dir', 'cat', 'type', 'head', 'tail', 'wc', 'pwd', 'echo', 'printf', 'grep', 'egrep', 'fgrep', 'rg', 'findstr',
  'tree', 'stat', 'file', 'which', 'where', 'whoami', 'date', 'du', 'df', 'diff', 'cmp', 'more', 'sort', 'uniq', 'cut',
  'basename', 'dirname', 'realpath', 'jq', 'true', 'false', 'test', 'nl', 'od', 'xxd', 'sha256sum', 'md5sum',
  'get-content', 'gc', 'get-childitem', 'gci', 'select-string', 'sls', 'test-path', 'get-item', 'gi', 'resolve-path',
  'measure-object', 'get-location', 'gl', 'write-output', 'write-host', 'format-table', 'format-list', 'ft', 'fl',
  'sort-object', 'select-object', 'select', 'where-object', 'where', 'foreach-object', 'out-string', 'get-filehash',
  'compare-object', 'get-date', 'get-command', 'gcm', 'out-null', 'convertfrom-json', 'convertto-json',
]);
const GIT_READ = new Set(['status', 'diff', 'log', 'show', 'blame', 'rev-parse', 'ls-files', 'describe', 'shortlog', 'grep',
  'merge-base', 'cat-file', 'rev-list', 'ls-tree', 'reflog', 'whatchanged', 'name-rev', 'for-each-ref', 'worktree']);
const TEST_TOOLS = new Set(['tsc', 'eslint', 'prettier', 'vitest', 'jest', 'mocha', 'tsx', 'pytest', 'mypy', 'ruff', 'black',
  'flake8', 'pylint', 'tox', 'rspec', 'phpunit', 'ava', 'tap', 'playwright', 'biome']);
const DELETE = new Set(['rm', 'del', 'erase', 'rmdir', 'rd', 'remove-item', 'ri', 'rimraf', 'unlink', 'shred', 'clear-content']);
const NETWORK = new Set(['curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'ssh',
  'scp', 'sftp', 'ftp', 'nc', 'ncat', 'telnet', 'rsync']);
const SYSTEM = new Set(['sudo', 'runas', 'su', 'doas', 'icacls', 'takeown', 'set-executionpolicy', 'reg', 'regedit', 'shutdown',
  'restart-computer', 'stop-computer', 'format', 'diskpart', 'mkfs', 'dd', 'taskkill', 'kill', 'killall', 'pkill',
  'stop-process', 'stop-service', 'net', 'sc', 'schtasks', 'setx', 'chown', 'chmod', 'attrib', 'mklink', 'new-service']);
const INSTALLERS = new Set(['choco', 'winget', 'scoop', 'apt', 'apt-get', 'brew', 'yum', 'dnf', 'pacman', 'gem', 'install-module', 'install-package']);
const SHELLS = new Set(['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'invoke-expression', 'iex', 'eval', 'start-process', 'start', 'xargs']);
const PKG_INSTALL = new Set(['install', 'i', 'add', 'ci', 'update', 'up', 'upgrade', 'uninstall', 'remove', 'rm', 'un', 'publish', 'link', 'dedupe', 'audit']);

function part(level: Level, reason: string, rule: string, text: string, outside = false): Part {
  return outside ? { level, reason, rule, text, outside: true } : { level, reason, rule, text };
}

// Split PowerShell literal list items (e.g. `'a.js', 'b.js'` or `@('a.js','b.js')`).
function splitPsLiteralList(raw: string): string[] | null {
  const inner = raw.trim().replace(/^@\(([\s\S]*)\)$/, '$1').trim();
  if (!inner || /[()]/.test(inner)) return null;
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|([^\s,]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(inner))) {
    // Preserve quoted empty strings (`""` / `''`) so callers never trust a
    // loop variable that can expand to empty before `/...`.
    if (m[1] !== undefined || m[2] !== undefined) out.push((m[1] ?? m[2]!).trim());
    else if (m[3]!.trim()) out.push(m[3]!.trim());
  }
  return out.length ? out : null;
}

// Control keywords that wrap a command; negative lookahead `(?!-)` keeps
// PowerShell cmdlets like `ForEach-Object` intact.
const CTRL_PREFIX_RE = /^(if|elseif|elif|else|then|do|done|fi|while|until)(?=\s|$|\()\s*/i;

function classifyPart(text: string, roots: string[], scope?: CmdScope): Part {
  // Control flow around commands: `if (...)`, `then`, `fi`, `else`… only the
  // commands themselves matter. Codex wraps test runs in
  // `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
  let s = text.trim();
  for (let k; (k = s.match(CTRL_PREFIX_RE));) {
    if (k[1]!.toLowerCase() === 'done' && scope && scope.loopStack.length) {
      const ended = scope.loopStack.pop()!;
      if (!scope.loopStack.includes(ended) && !scope.blockStack.some(b => b.blockVar === ended)) {
        scope.safeVars.delete(ended);
      }
    }
    s = s.slice(k[0].length);
  }
  while (/^\([\s\S]*\)$/.test(s)) s = s.slice(1, -1).trim();
  if (!s) return part('read', '', '', text);

  // Bash `for <var> in <items>` header: verify every item stays inside workspace
  // roots before trusting `$<var>` inside the loop body.
  const bashFor = s.match(/^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/);
  if (bashFor) {
    const varName = bashFor[1]!;
    const items = tokens(bashFor[2]!);
    deleteSafeVar(scope, varName);
    if (!items.length) return part('read', '', '', text);
    if (items.some(it => isOutsideToken(it, roots, scope))) {
      return part('unknown', '访问工作区以外的路径', 'for', text, true);
    }
    // Empty/whitespace items (e.g. `for d in ""`) can form `/etc/passwd` when
    // concatenated as `"$d/etc/passwd"`, and `-` prefixed items (e.g. `-e`,
    // `-delete`, `-c`) could inject flags into allowlisted commands; only trust
    // non-empty, non-flag workspace items.
    if (items.every(it => { const trimmed = it.trim(); return trimmed.length > 0 && !trimmed.startsWith('-'); })) {
      scope?.safeVars.add(varName);
      scope?.loopStack.push(varName);
    }
    return part('read', '', '', text);
  }

  // PowerShell `foreach ($<var> in <items>)` header.
  const psFor = s.match(/^foreach\s*\(\s*\$([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)\)\s*$/i);
  if (psFor) {
    const varName = psFor[1]!;
    const rhs = psFor[2]!.trim();
    deleteSafeVar(scope, varName);
    const literalItems = splitPsLiteralList(rhs);
    if (literalItems) {
      if (literalItems.some(it => isOutsideToken(it, roots, scope))) {
        return part('unknown', '访问工作区以外的路径', 'foreach', text, true);
      }
      if (literalItems.every(it => { const trimmed = it.trim(); return trimmed.length > 0 && !trimmed.startsWith('-'); })) {
        scope?.safeVars.add(varName);
        if (scope) scope.pendingBlockVar = varName;
      }
      return part('read', '', '', text);
    }
    const inner = rhs.replace(/^\(([\s\S]*)\)$/, '$1').trim();
    const innerScope = scope ? { ...newScope(), safeVars: new Set(scope.safeVars) } : undefined;
    const res = classifyPart(inner, roots, innerScope);
    if (res.level === 'read' && !res.outside && innerScope?.pipeSafe) {
      scope?.safeVars.add(varName);
      if (scope) scope.pendingBlockVar = varName;
    }
    return res;
  }

  if (s !== text.trim()) return classifyPart(s, roots, scope);
  if (s.startsWith('$')) {
    // PowerShell `$x = <command>`: judge the command, and invalidate any
    // previously trusted loop/pipeline variable being reassigned.
    const asg = s.match(/^\$([\w:]+)\s*=\s*([\s\S]*)$/);
    if (asg) {
      const vname = asg[1]!;
      deleteSafeVar(scope, vname);
      if (scope && /^(_|PSItem)$/i.test(vname)) {
        scope.pipeSafe = false;
        if (scope.blockStack.length) scope.blockStack[scope.blockStack.length - 1]!.pipeSafe = false;
      }
      const rhs = asg[2]!.trim().replace(/^@?\(([\s\S]*)\)$/, '$1').trim();
      return !rhs || /^[$'"\d]/.test(rhs) ? part('read', '', '', text) : classifyPart(rhs, roots, scope);
    }
    // A test such as `$LASTEXITCODE -ne 0`, `$?`, or `$_.Name -like '*.md'`;
    // anything else (e.g. `& $exe`) is unknown.
    if (/^\$[\w:?]+(?:\.[A-Za-z_]\w*)*(\s+-(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch)\s+(?:'[^']*'|"[^"]*"|\S+))?$/i.test(s)) return part('read', '', '', text);
    return part('unknown', '不在常用命令清单里', 'powershell-expression', text);
  }
  if (/^(exit|return|break|continue)\b/i.test(s)) return part('read', '', '', text);

  let t = tokens(s);
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!)) {
    deleteSafeVar(scope, t[0]!.slice(0, t[0]!.indexOf('=')));
    t = t.slice(1);   // FOO=bar cmd
  }
  if (!t.length) return part('read', '', '', text);
  const prog = basename(t[0]!).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  const args = t.slice(1);
  const sub = (args.find(a => !a.startsWith('-')) ?? '').toLowerCase();
  const outside = outsidePaths(args, roots, scope);

  const finish = (p: Part): Part => {
    if (scope) {
      if (PIPE_LIST_CMDS.has(prog)) {
        scope.pipeSafe = outside.length === 0 && p.level === 'read' && !p.outside;
        scope.pipeBlockReady = false;
      } else if (PIPE_PASS_CMDS.has(prog)) {
        scope.pipeSafe = scope.pipeSafe && outside.length === 0 && p.level === 'read' && !p.outside;
        scope.pipeBlockReady = scope.pipeSafe;
      } else {
        scope.pipeSafe = false;
        scope.pipeBlockReady = false;
      }
    }
    return p;
  };

  // Output redirection writes a file.
  const redirect = s.match(/(?:^|[^\d&])>>?\s*("[^"]+"|'[^']+'|\S+)/);
  if (redirect) {
    const target = redirect[1]!.replace(/^["']|["']$/g, '');
    if (!/^(\/dev\/null|\$null|nul)$/i.test(target) && isOutsideToken(target, roots, scope)) {
      return finish(part('unknown', '写入工作区以外的文件', `> ${target}`, text, true));
    }
  }
  const writes = redirect && !/^(\/dev\/null|\$null|nul)$/i.test(redirect[1]!.replace(/^["']|["']$/g, ''));

  if (DELETE.has(prog)) return finish(part('danger', '删除文件', prog, text));
  if (NETWORK.has(prog)) return finish(part('danger', '联网下载或远程连接', prog, text));
  if (SYSTEM.has(prog)) return finish(part('danger', '系统级操作', prog, text));
  if (INSTALLERS.has(prog)) return finish(part('danger', '安装软件', prog, text));
  if (SHELLS.has(prog)) return finish(part('unknown', '嵌套执行其他命令', prog, text));

  if (prog === 'cd' || prog === 'set-location' || prog === 'sl' || prog === 'pushd' || prog === 'popd' || prog === 'chdir') {
    return finish(outside.length ? part('unknown', '切换到工作区以外的目录', prog, text, true) : part('read', '', '', text));
  }
  if (prog === 'git') return finish(classifyGit(args, text, roots, scope));
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) {
    if (PKG_INSTALL.has(sub) || (prog === 'yarn' && args.length === 0) || (prog === 'bun' && sub === 'x')) {
      return finish(part('danger', sub === 'publish' ? '发布软件包' : '安装或修改依赖', `${prog} ${sub || 'install'}`, text));
    }
    if (['test', 't', 'run', 'run-script', 'tst', 'build', 'lint', 'typecheck', 'start', 'exec', 'list', 'ls', 'outdated', 'why', 'view', 'info'].includes(sub)) {
      return finish(sub === 'exec' ? part('unknown', '执行任意命令', `${prog} exec`, text) : part('safe', '', '', text));
    }
    return finish(part('unknown', '不在常用命令清单里', `${prog} ${sub}`, text));
  }
  if (prog === 'npx' || prog === 'pnpx') {
    const tool = (args.find(a => !a.startsWith('-')) ?? '').toLowerCase().replace(/@.*$/, '');
    return finish(TEST_TOOLS.has(tool) ? part('safe', '', '', text) : part('unknown', '通过 npx 运行可能需要下载的工具', `npx ${tool}`, text));
  }
  if (['python', 'python3', 'py'].includes(prog)) {
    const m = args.indexOf('-m');
    if (m >= 0) {
      const mod = (args[m + 1] ?? '').toLowerCase();
      if (mod === 'pip') return finish(part('danger', '安装或修改依赖', 'pip', text));
      if (TEST_TOOLS.has(mod) || mod === 'unittest' || mod === 'compileall' || mod === 'py_compile') return finish(part('safe', '', '', text));
      return finish(part('unknown', '不在常用命令清单里', `python -m ${mod}`, text));
    }
    if (args.includes('-c')) return finish(part('unknown', '执行内联代码', 'python -c', text));
    return finish(outside.length ? part('unknown', '运行工作区以外的脚本', prog, text, true) : part('safe', '', '', text));
  }
  if (prog === 'node' || prog === 'deno') {
    if (args.some(a => a === '-e' || a === '--eval' || a === '-p' || a === '--print')) return finish(part('unknown', '执行内联代码', `${prog} -e`, text));
    if (prog === 'deno' && sub && !['test', 'run', 'check', 'lint', 'fmt'].includes(sub)) return finish(part('unknown', '不在常用命令清单里', `deno ${sub}`, text));
    if (outside.length) return finish(part('unknown', '运行工作区以外的脚本', prog, text, true));
    if (prog === 'node' && args.some(a => a === '--check' || a === '-c')) return finish(part(writes ? 'safe' : 'read', '', '', text));
    return finish(part('safe', '', '', text));
  }
  if (['pip', 'pip3', 'poetry', 'pipenv', 'uv', 'conda'].includes(prog)) {
    return finish(['list', 'show', 'freeze', 'check'].includes(sub) ? part('read', '', '', text) : part('danger', '安装或修改依赖', `${prog} ${sub}`, text));
  }
  if (prog === 'go') {
    if (['test', 'build', 'vet', 'fmt', 'run', 'version', 'env', 'list'].includes(sub)) return finish(part('safe', '', '', text));
    return finish(part(['get', 'install'].includes(sub) ? 'danger' : 'unknown', ['get', 'install'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `go ${sub}`, text));
  }
  if (prog === 'cargo') {
    if (['test', 'build', 'check', 'clippy', 'fmt', 'run', 'bench', 'doc', 'tree', 'metadata'].includes(sub)) return finish(part('safe', '', '', text));
    return finish(part(['add', 'install', 'remove', 'update', 'publish'].includes(sub) ? 'danger' : 'unknown',
      ['add', 'install', 'remove', 'update', 'publish'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `cargo ${sub}`, text));
  }
  if (prog === 'dotnet') {
    if (['test', 'build', 'run', 'format', '--info', '--version'].includes(sub || args[0] || '')) return finish(part('safe', '', '', text));
    return finish(part(['add', 'restore', 'tool'].includes(sub) ? 'danger' : 'unknown', ['add', 'restore', 'tool'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `dotnet ${sub}`, text));
  }
  if (TEST_TOOLS.has(prog)) return finish(part('safe', '', '', text));
  if (prog === 'find') {
    if (args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(a))) {
      return finish(part(args.includes('-delete') ? 'danger' : 'unknown', args.includes('-delete') ? '删除文件' : '对找到的文件执行命令', 'find -exec', text));
    }
    return finish(outside.length ? part('unknown', '访问工作区以外的路径', prog, text, true) : part('read', '', '', text));
  }
  if (prog === 'sed') {
    if (args.some(a => a === '-i' || a.startsWith('-i'))) return finish(outside.length ? part('unknown', '修改工作区以外的文件', prog, text, true) : part('safe', '', '', text));
    return finish(outside.length ? part('unknown', '访问工作区以外的路径', prog, text, true) : part('read', '', '', text));
  }
  if (['mkdir', 'md', 'touch', 'new-item', 'ni', 'cp', 'copy', 'copy-item', 'mv', 'move', 'move-item', 'ren', 'rename', 'rename-item', 'set-content', 'add-content', 'out-file', 'tee'].includes(prog)) {
    return finish(outside.length ? part('unknown', '修改工作区以外的文件', prog, text, true) : part('safe', '', '', text));
  }
  if (READ_CMDS.has(prog)) {
    if (outside.length && !['echo', 'printf', 'write-output', 'write-host'].includes(prog)) {
      return finish(part('unknown', '访问工作区以外的路径', prog, text, true));
    }
    return finish(part(writes ? 'safe' : 'read', '', '', text));
  }
  return finish(part('unknown', '不在常用命令清单里', prog, text));
}

function classifyGit(args: string[], text: string, roots: string[], scope?: CmdScope): Part {
  // Global options before the subcommand; -C / --git-dir / --work-tree must
  // stay inside the workspace, and -c overrides config (e.g. core.pager / alias)
  // which can execute arbitrary commands.
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) {
    const flag = args[i]!;
    if (flag === '-c' || flag.startsWith('-c') && flag !== '--config-env' || flag === '--config-env' || flag.startsWith('--config-env=')) {
      return part('unknown', '修改 git 运行时配置', 'git -c', text);
    }
    if (/^(-C|--git-dir|--work-tree)$/.test(flag)) {
      const val = args[i + 1] ?? '';
      if (isOutsideToken(val, roots, scope)) return part('unknown', '访问工作区以外的仓库', `git ${flag}`, text, true);
      i += 2;
      continue;
    }
    if (flag.startsWith('-C') && flag.length > 2) {
      const val = flag.slice(2).replace(/^["']|["']$/g, '');
      if (isOutsideToken(val, roots, scope)) return part('unknown', '访问工作区以外的仓库', 'git -C', text, true);
      i += 1;
      continue;
    }
    if (/^(--git-dir|--work-tree)=/.test(flag)) {
      if (outsidePaths([flag], roots, scope).length) return part('unknown', '访问工作区以外的仓库', 'git', text, true);
      i += 1;
      continue;
    }
    i += flag === '--namespace' ? 2 : 1;
  }
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  if (isOutsideToken(args[i] ?? '', roots, scope) || outsidePaths(rest, roots, scope).length) {
    return part('unknown', '访问工作区以外的路径', `git ${sub || ''}`.trim(), text, true);
  }
  if (sub === 'branch') {
    if (rest.some(a => ['-d', '-D', '--delete', '-m', '-M', '--move', '-f', '--force'].includes(a))) return part('danger', '删除或改写分支', 'git branch -D', text);
    return part(rest.filter(a => !a.startsWith('-')).length ? 'unknown' : 'read', '新建分支', 'git branch', text);
  }
  if (sub === 'tag') return part(rest.filter(a => !a.startsWith('-')).length ? 'unknown' : 'read', '新建或删除标签', 'git tag', text);
  if (sub === 'remote') return part(rest.some(a => !a.startsWith('-')) ? 'unknown' : 'read', '修改远端配置', 'git remote', text);
  if (sub === 'config') return part(rest.some(a => a === '--get' || a === '--list' || a === '-l' || a === '--get-all') ? 'read' : 'unknown', '修改 git 配置', 'git config', text);
  if (sub === 'stash' && (rest[0] === 'list' || rest[0] === 'show')) return part('read', '', '', text);
  if (GIT_READ.has(sub)) {
    if (sub === 'worktree' && rest[0] !== 'list') return part('danger', '改变 AgentChat 管理的工作副本', 'git worktree', text);
    if (sub === 'reflog' && rest[0] && rest[0] !== 'show') return part('danger', '改写 git 历史', 'git reflog', text);
    return part('read', '', '', text);
  }
  if (sub === 'push') return part('danger', rest.some(a => /^(-f|--force|--force-with-lease)/.test(a)) ? '强制推送到远端' : '推送到远端', 'git push', text);
  if (['pull', 'fetch', 'clone', 'submodule'].includes(sub)) return part('danger', '联网同步代码', `git ${sub}`, text);
  if (sub === 'reset' && rest.includes('--hard')) return part('danger', '丢弃改动（reset --hard）', 'git reset --hard', text);
  if (sub === 'clean') return part('danger', '删除未跟踪的文件', 'git clean', text);
  if (['rebase', 'filter-branch', 'filter-repo', 'update-ref', 'replace', 'gc', 'prune'].includes(sub)) return part('danger', '改写 git 历史', `git ${sub}`, text);
  if (['checkout', 'switch', 'restore', 'merge', 'stash', 'cherry-pick', 'revert', 'reset', 'am', 'apply'].includes(sub)) {
    return part('danger', '改变分支或丢弃改动（提交与合并由 AgentChat 负责）', `git ${sub}`, text);
  }
  if (['add', 'commit', 'mv', 'rm', 'init'].includes(sub)) return part(sub === 'rm' ? 'danger' : 'unknown', sub === 'rm' ? '删除文件' : '提交由 AgentChat 负责', `git ${sub}`, text);
  return part('unknown', '不在常用命令清单里', `git ${sub}`, text);
}

export function classifyCommand(cmd: string, roots: string[]): Classified {
  const segs = splitSegments(cmd);
  if (!segs) return { level: 'unknown', reason: '包含命令替换，无法逐段判断', parts: [part('unknown', '包含命令替换，无法逐段判断', 'shell-substitution', cmd)] };
  const scope = newScope();
  const parts: Part[] = [];
  for (const seg of segs) {
    if (seg.kind === 'sep') { advanceScopeSep(scope, seg.sep); continue; }
    parts.push(classifyPart(seg.text, roots, scope));
  }
  const worst = parts.reduce<Part>((a, b) => (RANK[b.level] > RANK[a.level] ? b : a), part('read', '', '', ''));
  return { level: worst.level, reason: worst.reason, parts };
}

export const atLeast = (l: Level, min: Level) => RANK[l] >= RANK[min];

const SHELL_WRITE_CMDS = new Set([
  'mkdir', 'md', 'touch', 'new-item', 'ni', 'mv', 'move', 'move-item', 'ren', 'rename', 'rename-item',
  'set-content', 'sc', 'add-content', 'ac', 'out-file', 'tee', 'tee-object', 'chmod', 'chown', 'attrib', 'truncate', 'dd',
]);

function extractArgValues(args: string[]): string[] {
  const out: string[] = [];
  for (const a of args) {
    if (a.startsWith('-')) {
      const sep = a.search(/[=:]/);
      if (sep >= 0) out.push(a.slice(sep + 1).replace(/^["']|["']$/g, ''));
      else if (/^-[A-Za-z](?:[\\/~$%]|[A-Za-z]:[\\/]|\.\.(?:[\\/]|$))/.test(a)) out.push(a.slice(2).replace(/^["']|["']$/g, ''));
    } else {
      out.push(a.replace(/^["']|["']$/g, ''));
    }
  }
  return out.filter(Boolean);
}

// Detect shell commands that attempt to write, modify, or delete inside any
// read-only root (`refRoots` or optional `docsDir`), while still permitting
// read-only inspection (cat, grep, ls, git status, cp FROM refRoot TO writeRoot).
// For `docsDir` (which may also serve as a fallback cwd when an AI has no bound
// dirs), explicit file writes/deletes/redirections in `docsDir` are blocked,
// while unrelated commands (e.g. `git push` with no `-C docsDir`) pass through
// to the normal permission policy.
export function shellWritesReadOnly(
  cmd: string,
  baseCwd: string | undefined,
  writeRoots: string[],
  refRoots: string[],
  docsDir?: string,
  filesDir?: string,
): string | null {
  // Strict read-only roots (ref repos & group docs) also block conservative
  // inline-script literal path mentions; mirrored chat attachments (`filesDir`)
  // are isolated 0o444 copies where AI agents legitimately run `python -c` /
  // `node -e` (e.g. openpyxl / python-docx) to read binary .xlsx/.docx files,
  // so `filesDir` still blocks explicit shell writes/deletes/redirections
  // while letting inline readers flow through normal group permission policy.
  const strictRoRoots = [...refRoots, ...(docsDir ? [docsDir] : [])];
  const roRoots = [...strictRoRoots, ...(filesDir ? [filesDir] : [])];
  if (!roRoots.length) return null;
  const allRoots = [...writeRoots, ...roRoots];
  const hitIn = (raw: string, cwd: string | undefined, targets: string[]): string | null => {
    if (!targets.length) return null;
    const v = raw.replace(/^["']|["']$/g, '').trim();
    if (!v || /^(\/dev\/null|\$null|nul)$/i.test(v)) return null;
    if (isTildePath(v) || hasEnvPathRef(v)) return null;
    const abs = isAbsLike(v) ? v : (cwd ? resolve(cwd, v) : null);
    if (!abs) return null;
    const ro = longestRootMatch(abs, targets);
    if (!ro) return null;
    const wr = longestRootMatch(abs, writeRoots);
    return !wr || ro.len >= wr.len ? ro.root : null;
  };
  const roHit = (raw: string, cwd: string | undefined) => hitIn(raw, cwd, roRoots);
  const refHit = (raw: string, cwd: string | undefined) => hitIn(raw, cwd, refRoots);
  const mentionsRo = (text: string, cwd: string | undefined, targets: string[]): string | null => {
    if (!targets.length) return null;
    // Collapse repeated backslashes (e.g. "D:\\ref\\a") to '/' for literal path scanning inside scripts.
    const normText = text.replace(/\\+/g, '/');
    const cmpText = process.platform === 'win32' ? normText.toLowerCase() : normText;
    const isBoundaryBefore = (ch: string | undefined) => !ch || /[\s"'`(=:,;{[|&]/.test(ch);
    const isPathStop = /[\s"'`),;}\]|&<>]/;
    for (const r of targets) {
      const nr = resolve(r).replace(/\\/g, '/').replace(/\/+$/, '');
      const cmpRoot = process.platform === 'win32' ? nr.toLowerCase() : nr;
      let pos = 0;
      while ((pos = cmpText.indexOf(cmpRoot, pos)) >= 0) {
        const end = pos + cmpRoot.length;
        const next = normText[end];
        if (isBoundaryBefore(normText[pos - 1]) && (!next || next === '/' || isPathStop.test(next))) {
          let tail = end;
          while (tail < normText.length && !isPathStop.test(normText[tail]!)) tail++;
          const hit = hitIn(normText.slice(pos, tail), cwd, targets);
          if (hit) return hit;
        }
        pos = end;
      }
      // Nested relative read-only root inside cwd (e.g. cwd=D:/work, target=D:/work/proto).
      if (cwd) {
        const rel = relative(key(cwd), key(r)).replace(/\\/g, '/').replace(/\/+$/, '');
        if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
          const cmpRel = process.platform === 'win32' ? rel.toLowerCase() : rel;
          let rpos = 0;
          while ((rpos = cmpText.indexOf(cmpRel, rpos)) >= 0) {
            const before = normText[rpos - 1];
            const prevOk = isBoundaryBefore(before)
              || (before === '/' && normText[rpos - 2] === '.' && isBoundaryBefore(normText[rpos - 3]));
            const end = rpos + cmpRel.length;
            const next = normText[end];
            if (prevOk && (!next || next === '/' || isPathStop.test(next))) {
              let tail = end;
              while (tail < normText.length && !isPathStop.test(normText[tail]!)) tail++;
              const hit = hitIn(normText.slice(rpos, tail), cwd, targets);
              if (hit) return hit;
            }
            rpos = end;
          }
        }
      }
    }
    return null;
  };
  const redirRe = /(?:^|[\s;|&(])(?:\d+|&)?>>?\s*(?!&)("[^"]+"|'[^']+'|\S+)/g;
  const segs = splitSegments(cmd);
  if (!segs) {
    // Command substitution (`$(...)`, backticks, `<(...)`): check redirections,
    // cwd inside a read-only ref dir, or mutating/script keywords referencing a read-only root.
    let rm: RegExpExecArray | null;
    while ((rm = redirRe.exec(cmd))) {
      const hit = roHit(rm[1]!, baseCwd);
      if (hit) return hit;
    }
    if (baseCwd) {
      const hit = refHit(baseCwd, undefined);
      if (hit) return hit;
    }
    if (/\b(?:rm|del|erase|rmdir|remove-item|rimraf|unlink|shred|clear-content|mv|move|move-item|cp|copy|copy-item|tee|set-content|add-content|out-file|mkdir|touch|new-item)\b/i.test(cmd)) {
      const hit = mentionsRo(cmd, baseCwd, roRoots);
      if (hit) return hit;
    } else if (/\b(?:sed|perl|python|python3|py|node|deno|ruby|awk|git|powershell|pwsh|bash|sh|zsh|cmd|xargs)\b/i.test(cmd)) {
      const hit = mentionsRo(cmd, baseCwd, strictRoRoots);
      if (hit) return hit;
    }
    return null;
  }
  const scope = newScope();
  // Track loop/pipeline variables whose source items came from a read-only root
  // so `Get-ChildItem D:\ref | ForEach-Object { Remove-Item $_.FullName }` or
  // `for f in D:\ref\a; do rm "$f"; done` is still blocked even when cwd is writable.
  const roVars = new Map<string, string>();
  let pipeRoHit: string | null = null;
  const blockPipeRoStack: (string | null)[] = [];
  const scopedRoHit = (raw: string, cwd: string | undefined): string | null => {
    const direct = roHit(raw, cwd);
    if (direct) return direct;
    const v = raw.replace(/^["']|["']$/g, '').trim();
    if (pipeRoHit && PIPE_VAR_RE.test(v)) return pipeRoHit;
    const vm = v.match(/^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))(?:[\\/.]|$)/);
    if (vm) {
      const name = vm[1] ?? vm[2]!;
      return roVars.get(name) ?? null;
    }
    return null;
  };
  let curCwd = baseCwd;
  let fromPipe = false;
  for (const seg of segs) {
    if (seg.kind === 'sep') {
      fromPipe = seg.sep === '|';
      if (seg.sep === '{') blockPipeRoStack.push(pipeRoHit);
      else if (seg.sep === '}') {
        const closingVar = scope.blockStack.length ? scope.blockStack[scope.blockStack.length - 1]!.blockVar : null;
        pipeRoHit = blockPipeRoStack.pop() ?? null;
        if (closingVar && !scope.loopStack.includes(closingVar)) roVars.delete(closingVar);
      } else if (seg.sep !== '|') {
        pipeRoHit = blockPipeRoStack.length ? blockPipeRoStack[blockPipeRoStack.length - 1]! : null;
      }
      advanceScopeSep(scope, seg.sep);
      continue;
    }
    const pipedIn = fromPipe;
    fromPipe = false;
    let s = seg.text.trim();
    for (let k; (k = s.match(CTRL_PREFIX_RE));) {
      if (k[1]!.toLowerCase() === 'done' && scope.loopStack.length) {
        const ended = scope.loopStack.pop()!;
        if (!scope.loopStack.includes(ended) && !scope.blockStack.some(b => b.blockVar === ended)) {
          scope.safeVars.delete(ended);
          roVars.delete(ended);
        }
      }
      s = s.slice(k[0].length);
    }
    while (/^\([\s\S]*\)$/.test(s)) s = s.slice(1, -1).trim();
    if (!s) continue;

    // 1. Check all output redirections (`>`, `>>`, `1>`, `2>`, `&>`) in this piece.
    redirRe.lastIndex = 0;
    let rm: RegExpExecArray | null;
    while ((rm = redirRe.exec(s))) {
      const hit = scopedRoHit(rm[1]!, curCwd);
      if (hit) return hit;
    }

    // 1a. Loop headers: update scope & record if any loop item sits in a read-only root.
    const bashFor = s.match(/^for\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)$/);
    if (bashFor) {
      const varName = bashFor[1]!;
      let ro: string | null = null;
      for (const it of tokens(bashFor[2]!)) {
        const hit = scopedRoHit(it, curCwd);
        if (hit) { ro = hit; break; }
      }
      if (ro) roVars.set(varName, ro); else roVars.delete(varName);
      classifyPart(s, allRoots, scope);
      continue;
    }
    const psFor = s.match(/^foreach\s*\(\s*\$([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([\s\S]+)\)\s*$/i);
    if (psFor) {
      const varName = psFor[1]!;
      const literalItems = splitPsLiteralList(psFor[2]!);
      const probeItems = literalItems ?? extractArgValues(tokens(psFor[2]!.trim().replace(/^\(([\s\S]*)\)$/, '$1')).slice(1));
      let ro: string | null = null;
      for (const it of probeItems) {
        for (const segVal of it.split(',')) {
          const hit = scopedRoHit(segVal, curCwd);
          if (hit) { ro = hit; break; }
        }
        if (ro) break;
      }
      if (!ro && !literalItems && curCwd) ro = roHit(curCwd, undefined);
      if (ro) roVars.set(varName, ro); else roVars.delete(varName);
      classifyPart(s, allRoots, scope);
      continue;
    }
    const psAsg = s.match(/^\$([\w:]+)\s*=/);
    if (psAsg) {
      const vname = psAsg[1]!;
      roVars.delete(vname);
      if (/^(_|PSItem)$/i.test(vname)) {
        pipeRoHit = null;
        if (blockPipeRoStack.length) blockPipeRoStack[blockPipeRoStack.length - 1] = null;
      }
    }

    let t = tokens(s);
    while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!)) {
      const vname = t[0]!.slice(0, t[0]!.indexOf('='));
      deleteSafeVar(scope, vname);
      roVars.delete(vname);
      t = t.slice(1);
    }
    if (!t.length) continue;
    const prog = basename(t[0]!).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
    const args = t.slice(1);

    // 1b. Inline script interpreters & nested shells (python -c, node -e, perl, ruby, awk, bash -c, pwsh, etc.).
    const isInlineScript = SHELLS.has(prog)
      || prog === 'perl' || prog === 'ruby' || prog === 'awk' || prog === 'gawk' || prog === 'mawk'
      || (['python', 'python3', 'py'].includes(prog) && args.includes('-c'))
      || ((prog === 'node' || prog === 'deno') && args.some(a => a === '-e' || a === '--eval' || a === '-p' || a === '--print' || (prog === 'deno' && a === 'eval')));
    if (isInlineScript) {
      if (curCwd) { const hit = refHit(curCwd, undefined); if (hit) return hit; }
      const hit = mentionsRo(s, curCwd, strictRoRoots);
      if (hit) return hit;
      pipeRoHit = null;
      scope.pipeSafe = false;
      scope.pipeBlockReady = false;
      continue;
    }

    // 2. Track working-directory changes across chained commands.
    if (prog === 'cd' || prog === 'set-location' || prog === 'sl' || prog === 'pushd' || prog === 'chdir') {
      const dest = extractArgValues(args)[0];
      if (dest && !isTildePath(dest) && !hasEnvPathRef(dest)) {
        curCwd = isAbsLike(dest) ? resolve(dest) : (curCwd ? resolve(curCwd, dest) : undefined);
      }
      pipeRoHit = null;
      scope.pipeSafe = false;
      scope.pipeBlockReady = false;
      continue;
    }

    // 3. Git commands: resolve -C / --work-tree / --git-dir target.
    if (prog === 'git') {
      let gitCwd = curCwd;
      const gitTargets: string[] = [];
      let i = 0;
      while (i < args.length && args[i]!.startsWith('-')) {
        const flag = args[i]!;
        if (/^(-C|--git-dir|--work-tree)$/.test(flag)) {
          const val = (args[i + 1] ?? '').replace(/^["']|["']$/g, '');
          if (val) {
            gitTargets.push(val);
            if (flag === '-C' && !isTildePath(val) && !hasEnvPathRef(val)) {
              gitCwd = isAbsLike(val) ? resolve(val) : (curCwd ? resolve(curCwd, val) : undefined);
            }
          }
          i += 2;
          continue;
        }
        if (flag.startsWith('-C') && flag.length > 2) {
          const val = flag.slice(2).replace(/^["']|["']$/g, '');
          gitTargets.push(val);
          if (!isTildePath(val) && !hasEnvPathRef(val)) {
            gitCwd = isAbsLike(val) ? resolve(val) : (curCwd ? resolve(curCwd, val) : undefined);
          }
          i += 1;
          continue;
        }
        if (/^(--git-dir|--work-tree)=/.test(flag)) {
          gitTargets.push(flag.slice(flag.indexOf('=') + 1).replace(/^["']|["']$/g, ''));
          i += 1;
          continue;
        }
        i += flag === '--namespace' || flag === '-c' || flag === '--config-env' ? 2 : 1;
      }
      const p = classifyPart(s, allRoots, scope);
      pipeRoHit = null;
      if (p.level !== 'read') {
        if (gitCwd) { const hit = refHit(gitCwd, undefined); if (hit) return hit; }
        for (const gt of gitTargets) { const hit = roHit(gt, curCwd); if (hit) return hit; }
        for (const v of extractArgValues(args.slice(i + 1))) { const hit = refHit(v, gitCwd); if (hit) return hit; }
      }
      continue;
    }

    // 4. Copy commands: allow copying FROM a read-only ref dir into a writable dir,
    //    but block copying INTO a read-only ref dir.
    if (prog === 'cp' || prog === 'copy' || prog === 'copy-item') {
      let explicitDest: string | null = null;
      const pos: string[] = [];
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (/^(-t|--target-directory|-destination)$/i.test(a)) { explicitDest = args[++i] ?? ''; continue; }
        if (/^(--target-directory|-destination)[=:]/i.test(a)) { explicitDest = a.slice(a.search(/[=:]/) + 1); continue; }
        if (/^-t.+/.test(a)) { explicitDest = a.slice(2); continue; }
        if (!a.startsWith('-')) pos.push(a);
      }
      const dest = explicitDest ?? (pos.length >= 2 ? pos[pos.length - 1]! : ((pos.length === 1 || pipedIn) && curCwd ? curCwd : null));
      if (dest) {
        const hit = scopedRoHit(dest, curCwd);
        if (hit) return hit;
      }
      pipeRoHit = null;
      scope.pipeSafe = false;
      scope.pipeBlockReady = false;
      continue;
    }

    // 5. Direct file-mutating or deleting commands targeting a read-only root.
    const isMutating = DELETE.has(prog)
      || SHELL_WRITE_CMDS.has(prog)
      || (prog === 'sed' && args.some(a => a === '-i' || a.startsWith('-i')))
      || (prog === 'find' && args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(a)));
    if (isMutating) {
      const vals = extractArgValues(args);
      for (const v of vals) {
        const hit = scopedRoHit(v, curCwd);
        if (hit) return hit;
      }
      // PowerShell pipeline binding (`Get-ChildItem D:\ref | Remove-Item -Force`,
      // `Get-Item D:\ref\a | Clear-Content` / `Set-Content -Value x` / `Move-Item -Destination ...`).
      if (pipedIn && pipeRoHit) {
        const hasExplicitPath = args.some(a => /^-(?:path|literalpath)(?:[:=]|$)/i.test(a))
          || (args.length > 0 && !args[0]!.startsWith('-'));
        const pipeTargetsItems = DELETE.has(prog)
          || ['mv', 'move', 'move-item', 'ren', 'rename', 'rename-item', 'attrib', 'chmod', 'chown'].includes(prog)
          || (['set-content', 'sc', 'add-content', 'ac'].includes(prog) && !hasExplicitPath);
        if (pipeTargetsItems) return pipeRoHit;
      }
      if (curCwd) {
        const hit = refHit(curCwd, undefined);
        if (hit) return hit;
      }
      pipeRoHit = null;
      scope.pipeSafe = false;
      scope.pipeBlockReady = false;
      continue;
    }

    // 6. Any other non-read command running with cwd inside a read-only reference dir.
    const p = classifyPart(s, allRoots, scope);
    if (PIPE_LIST_CMDS.has(prog)) {
      let srcHit: string | null = null;
      for (const v of extractArgValues(args)) {
        for (const segVal of v.split(',')) {
          const hit = scopedRoHit(segVal, curCwd);
          if (hit) { srcHit = hit; break; }
        }
        if (srcHit) break;
      }
      if (!srcHit && curCwd) srcHit = roHit(curCwd, undefined);
      pipeRoHit = srcHit;
    } else if (!PIPE_PASS_CMDS.has(prog)) {
      pipeRoHit = null;
    }
    if (p.level !== 'read' && curCwd) {
      const hit = refHit(curCwd, undefined);
      if (hit) return hit;
    }
  }
  return null;
}
