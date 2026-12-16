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

// Split on && || ; | and newlines, outside quotes. Returns null when the
// command uses substitution we cannot see through.
export function splitCommand(cmd: string): string[] | null {
  const parts: string[] = [];
  let cur = '', q: string | null = null, varBraces = 0;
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
    if ((c === '&' && n === '&') || (c === '|' && n === '|')) { parts.push(cur); cur = ''; i++; continue; }
    if (c === ';' || c === '|' || c === '\n' || c === '\r') { parts.push(cur); cur = ''; continue; }
    // Blocks: `if (x) { a } else { b }` — each command inside is judged on its own.
    // `${VAR}` is a variable, not a block.
    if (c === '{' && cmd[i - 1] === '$') { varBraces++; cur += c; continue; }
    if (c === '}' && varBraces > 0) { varBraces--; cur += c; continue; }
    if (c === '{' || c === '}') { parts.push(cur); cur = ''; continue; }
    if (c === '&' && cur.trim() === '') continue; // PowerShell call operator: & "C:\x.exe"
    cur += c;
  }
  parts.push(cur);
  return parts.map(p => p.trim()).filter(Boolean);
}

function tokens(s: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) out.push(m[1] ?? m[2] ?? m[3]!);
  return out;
}

const key = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
export const insideAny = (p: string, roots: string[]) => roots.some(r => {
  const rel = relative(key(r), key(p));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
});
export const isAbsLike = (p: string) => isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p);
export const isTildePath = (p: string) => /^~(?:[\\/]|$)/.test(p);
export const hasParentEscape = (p: string) => /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(p);
const hasEnvPathRef = (p: string) => /\$(?:\{[^}]+\}|env:[A-Za-z_]\w*|[A-Za-z_]\w*)|%[A-Za-z_]\w*%/i.test(p);

function isOutsideToken(v: string, roots: string[]): boolean {
  if (!v) return false;
  return isTildePath(v) || hasParentEscape(v) || hasEnvPathRef(v) || (isAbsLike(v) && !insideAny(v, roots));
}

// Arguments that name a path outside the workspace: absolute paths not under
// any root, home-directory (~/) paths, env-var paths ($HOME, $env:..., %VAR%),
// or relative parent traversal (../). Inspects flag values after '=' or ':'
// (PowerShell -Path:C:\...) and attached POSIX short options (e.g. -f/etc/passwd).
function outsidePaths(args: string[], roots: string[]): string[] {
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
    if (isOutsideToken(v, roots)) out.push(v);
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

function classifyPart(text: string, roots: string[]): Part {
  // Control flow around commands: `if (...)`, `then`, `fi`, `else`… only the
  // commands themselves matter. Codex wraps test runs in
  // `if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.
  let s = text.trim();
  for (let k; (k = s.match(/^(if|elseif|elif|else|then|do|done|fi|while|until|foreach|for)\b\s*/i));) s = s.slice(k[0].length);
  while (/^\([\s\S]*\)$/.test(s)) s = s.slice(1, -1).trim();
  if (!s) return part('read', '', '', text);
  if (s !== text.trim()) return classifyPart(s, roots);
  if (s.startsWith('$')) {
    // PowerShell `$x = <command>`: judge the command.
    const asg = s.match(/^\$[\w:]+\s*=\s*([\s\S]*)$/);
    if (asg) {
      const rhs = asg[1]!.trim().replace(/^@?\(([\s\S]*)\)$/, '$1').trim();
      return !rhs || /^[$'"\d]/.test(rhs) ? part('read', '', '', text) : classifyPart(rhs, roots);
    }
    // A test such as `$LASTEXITCODE -ne 0` or `$?`; anything else (e.g. `& $exe`) is unknown.
    if (/^\$[\w:?]+(\s+-(eq|ne|gt|ge|lt|le|like|notlike|match|notmatch)\s+\S+)?$/i.test(s)) return part('read', '', '', text);
    return part('unknown', '不在常用命令清单里', 'powershell-expression', text);
  }
  if (/^(exit|return|break|continue)\b/i.test(s)) return part('read', '', '', text);

  let t = tokens(text);
  while (t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0]!)) t = t.slice(1);   // FOO=bar cmd
  if (!t.length) return part('read', '', '', text);
  const prog = basename(t[0]!).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
  const args = t.slice(1);
  const sub = (args.find(a => !a.startsWith('-')) ?? '').toLowerCase();
  const outside = outsidePaths(args, roots);

  // Output redirection writes a file.
  const redirect = text.match(/(?:^|[^\d&])>>?\s*("[^"]+"|'[^']+'|\S+)/);
  if (redirect) {
    const target = redirect[1]!.replace(/^["']|["']$/g, '');
    if (!/^(\/dev\/null|\$null|nul)$/i.test(target) && isOutsideToken(target, roots)) {
      return part('unknown', '写入工作区以外的文件', `> ${target}`, text, true);
    }
  }
  const writes = redirect && !/^(\/dev\/null|\$null|nul)$/i.test(redirect[1]!.replace(/^["']|["']$/g, ''));

  if (DELETE.has(prog)) return part('danger', '删除文件', prog, text);
  if (NETWORK.has(prog)) return part('danger', '联网下载或远程连接', prog, text);
  if (SYSTEM.has(prog)) return part('danger', '系统级操作', prog, text);
  if (INSTALLERS.has(prog)) return part('danger', '安装软件', prog, text);
  if (SHELLS.has(prog)) return part('unknown', '嵌套执行其他命令', prog, text);

  if (prog === 'cd' || prog === 'set-location' || prog === 'sl' || prog === 'pushd' || prog === 'popd' || prog === 'chdir') {
    return outside.length ? part('unknown', '切换到工作区以外的目录', prog, text, true) : part('read', '', '', text);
  }
  if (prog === 'git') return classifyGit(args, text, roots);
  if (['npm', 'pnpm', 'yarn', 'bun'].includes(prog)) {
    if (PKG_INSTALL.has(sub) || (prog === 'yarn' && args.length === 0) || (prog === 'bun' && sub === 'x')) {
      return part('danger', sub === 'publish' ? '发布软件包' : '安装或修改依赖', `${prog} ${sub || 'install'}`, text);
    }
    if (['test', 't', 'run', 'run-script', 'tst', 'build', 'lint', 'typecheck', 'start', 'exec', 'list', 'ls', 'outdated', 'why', 'view', 'info'].includes(sub)) {
      return sub === 'exec' ? part('unknown', '执行任意命令', `${prog} exec`, text) : part('safe', '', '', text);
    }
    return part('unknown', '不在常用命令清单里', `${prog} ${sub}`, text);
  }
  if (prog === 'npx' || prog === 'pnpx') {
    const tool = (args.find(a => !a.startsWith('-')) ?? '').toLowerCase().replace(/@.*$/, '');
    return TEST_TOOLS.has(tool) ? part('safe', '', '', text) : part('unknown', '通过 npx 运行可能需要下载的工具', `npx ${tool}`, text);
  }
  if (['python', 'python3', 'py'].includes(prog)) {
    const m = args.indexOf('-m');
    if (m >= 0) {
      const mod = (args[m + 1] ?? '').toLowerCase();
      if (mod === 'pip') return part('danger', '安装或修改依赖', 'pip', text);
      if (TEST_TOOLS.has(mod) || mod === 'unittest' || mod === 'compileall' || mod === 'py_compile') return part('safe', '', '', text);
      return part('unknown', '不在常用命令清单里', `python -m ${mod}`, text);
    }
    if (args.includes('-c')) return part('unknown', '执行内联代码', 'python -c', text);
    return outside.length ? part('unknown', '运行工作区以外的脚本', prog, text, true) : part('safe', '', '', text);
  }
  if (prog === 'node' || prog === 'deno') {
    if (args.some(a => a === '-e' || a === '--eval' || a === '-p' || a === '--print')) return part('unknown', '执行内联代码', `${prog} -e`, text);
    if (prog === 'deno' && sub && !['test', 'run', 'check', 'lint', 'fmt'].includes(sub)) return part('unknown', '不在常用命令清单里', `deno ${sub}`, text);
    return outside.length ? part('unknown', '运行工作区以外的脚本', prog, text, true) : part('safe', '', '', text);
  }
  if (['pip', 'pip3', 'poetry', 'pipenv', 'uv', 'conda'].includes(prog)) {
    return ['list', 'show', 'freeze', 'check'].includes(sub) ? part('read', '', '', text) : part('danger', '安装或修改依赖', `${prog} ${sub}`, text);
  }
  if (prog === 'go') {
    if (['test', 'build', 'vet', 'fmt', 'run', 'version', 'env', 'list'].includes(sub)) return part('safe', '', '', text);
    return part(['get', 'install'].includes(sub) ? 'danger' : 'unknown', ['get', 'install'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `go ${sub}`, text);
  }
  if (prog === 'cargo') {
    if (['test', 'build', 'check', 'clippy', 'fmt', 'run', 'bench', 'doc', 'tree', 'metadata'].includes(sub)) return part('safe', '', '', text);
    return part(['add', 'install', 'remove', 'update', 'publish'].includes(sub) ? 'danger' : 'unknown',
      ['add', 'install', 'remove', 'update', 'publish'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `cargo ${sub}`, text);
  }
  if (prog === 'dotnet') {
    if (['test', 'build', 'run', 'format', '--info', '--version'].includes(sub || args[0] || '')) return part('safe', '', '', text);
    return part(['add', 'restore', 'tool'].includes(sub) ? 'danger' : 'unknown', ['add', 'restore', 'tool'].includes(sub) ? '安装或修改依赖' : '不在常用命令清单里', `dotnet ${sub}`, text);
  }
  if (TEST_TOOLS.has(prog)) return part('safe', '', '', text);
  if (prog === 'find') {
    if (args.some(a => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(a))) {
      return part(args.includes('-delete') ? 'danger' : 'unknown', args.includes('-delete') ? '删除文件' : '对找到的文件执行命令', 'find -exec', text);
    }
    return outside.length ? part('unknown', '访问工作区以外的路径', prog, text, true) : part('read', '', '', text);
  }
  if (prog === 'sed') {
    if (args.some(a => a === '-i' || a.startsWith('-i'))) return outside.length ? part('unknown', '修改工作区以外的文件', prog, text, true) : part('safe', '', '', text);
    return outside.length ? part('unknown', '访问工作区以外的路径', prog, text, true) : part('read', '', '', text);
  }
  if (['mkdir', 'md', 'touch', 'new-item', 'ni', 'cp', 'copy', 'copy-item', 'mv', 'move', 'move-item', 'ren', 'rename', 'rename-item', 'set-content', 'add-content', 'out-file', 'tee'].includes(prog)) {
    return outside.length ? part('unknown', '修改工作区以外的文件', prog, text, true) : part('safe', '', '', text);
  }
  if (READ_CMDS.has(prog)) {
    if (outside.length && !['echo', 'printf', 'write-output', 'write-host'].includes(prog)) {
      return part('unknown', '访问工作区以外的路径', prog, text, true);
    }
    return part(writes ? 'safe' : 'read', '', '', text);
  }
  return part('unknown', '不在常用命令清单里', prog, text);
}

function classifyGit(args: string[], text: string, roots: string[]): Part {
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
      if (isOutsideToken(val, roots)) return part('unknown', '访问工作区以外的仓库', `git ${flag}`, text, true);
      i += 2;
      continue;
    }
    if (flag.startsWith('-C') && flag.length > 2) {
      const val = flag.slice(2).replace(/^["']|["']$/g, '');
      if (isOutsideToken(val, roots)) return part('unknown', '访问工作区以外的仓库', 'git -C', text, true);
      i += 1;
      continue;
    }
    if (/^(--git-dir|--work-tree)=/.test(flag)) {
      if (outsidePaths([flag], roots).length) return part('unknown', '访问工作区以外的仓库', 'git', text, true);
      i += 1;
      continue;
    }
    i += flag === '--namespace' ? 2 : 1;
  }
  const sub = (args[i] ?? '').toLowerCase();
  const rest = args.slice(i + 1);
  if (outsidePaths(rest, roots).length) return part('unknown', '访问工作区以外的路径', `git ${sub || ''}`.trim(), text, true);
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
  const pieces = splitCommand(cmd);
  if (!pieces) return { level: 'unknown', reason: '包含命令替换，无法逐段判断', parts: [part('unknown', '包含命令替换，无法逐段判断', 'shell-substitution', cmd)] };
  const parts = pieces.map(p => classifyPart(p, roots));
  const worst = parts.reduce<Part>((a, b) => (RANK[b.level] > RANK[a.level] ? b : a), part('read', '', '', ''));
  return { level: worst.level, reason: worst.reason, parts };
}

export const atLeast = (l: Level, min: Level) => RANK[l] >= RANK[min];
