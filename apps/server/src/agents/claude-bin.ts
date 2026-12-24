import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { isReservedName, type AgentModel } from '@agentchat/shared';
import { agentEnv } from './env.ts';

// Local Claude Code discovery, auth probe, and live model listing.
// AgentChat does not bundle claude.exe / claude: like Codex, Kiro and
// Antigravity, it uses the Claude Code CLI (or Claude Desktop's built-in
// claude-code binary) already installed on this computer, with the user's
// own login.

const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DESKTOP_DIRS = ['Claude', 'Claude-3p'];

const isFile = (p: string): boolean => {
  try { return existsSync(p) && statSync(p).isFile(); } catch { return false; }
};

function subdirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name);
  } catch {
    return [];
  }
}

// Semver comparison (e.g. 2.1.345 vs 2.1.40, 0.167.0-alpha.3 vs 0.167.0).
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const dash = v.indexOf('-');
    const core = (dash < 0 ? v : v.slice(0, dash)).split('.').map(s => Number.parseInt(s, 10) || 0);
    return { core, pre: dash < 0 ? [] : v.slice(dash + 1).split('.') };
  };
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.core.length, pb.core.length); i++) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (d) return d;
  }
  if (!pa.pre.length || !pb.pre.length) return pb.pre.length - pa.pre.length;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i++) {
    const x = pa.pre[i], y = pb.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    const nx = /^\d+$/.test(x) ? Number(x) : null;
    const ny = /^\d+$/.test(y) ? Number(y) : null;
    const d = nx !== null && ny !== null ? nx - ny : nx !== null ? -1 : ny !== null ? 1 : x < y ? -1 : x > y ? 1 : 0;
    if (d) return d;
  }
  return 0;
}

// Claude Desktop places its internal claude-code under <root>/<version>/<hash>/<exe>.
// Verified directories (.verified) win over incomplete downloads; newest semver wins.
function newestDesktopClaude(roots: string[], exe: string): string | null {
  const found = roots.flatMap(root =>
    subdirs(root).flatMap(version =>
      subdirs(join(root, version)).map(hash => {
        const dir = join(root, version, hash);
        return { version, verified: existsSync(join(dir, '.verified')), exe: join(dir, exe) };
      }),
    ),
  ).filter(c => isFile(c.exe));
  found.sort((a, b) => Number(b.verified) - Number(a.verified) || compareVersions(b.version, a.version));
  return found[0]?.exe ?? null;
}

// Third-party inference (API gateway / Bedrock / Vertex) Claude Desktop stores
// its data in Claude-3p instead of Claude.
export const isThirdPartyClaude = (exe: string): boolean => /[\\/]Claude-3p[\\/]/i.test(exe);

// macOS: ~/Library/Application Support/Claude(-3p)/claude-code/<ver>/<hash>/claude.app/Contents/MacOS/claude
export function findDesktopClaude(home = homedir()): string | null {
  return newestDesktopClaude(
    DESKTOP_DIRS.map(d => join(home, 'Library', 'Application Support', d, 'claude-code')),
    join('claude.app', 'Contents', 'MacOS', 'claude'),
  );
}

// Windows: MSIX/Store (Claude-Data & Packages/Claude_*/LocalCache/{Local,Roaming})
// plus traditional %LOCALAPPDATA%/%APPDATA%/Claude(-3p).
export function findWindowsDesktopClaude(env: { LOCALAPPDATA?: string; APPDATA?: string } = process.env): string | null {
  const local = env.LOCALAPPDATA;
  const packaged = local
    ? subdirs(join(local, 'Packages'))
      .filter(p => /^claude/i.test(p))
      .flatMap(p => ['Local', 'Roaming'].map(d => join(local, 'Packages', p, 'LocalCache', d)))
    : [];
  const roots = [
    ...(local ? subdirs(join(local, 'Claude-Data')).map(pkg => join(local, 'Claude-Data', pkg, 'claude-code')) : []),
    ...[local, env.APPDATA, ...packaged].flatMap(base => (base ? DESKTOP_DIRS.map(d => join(base, d, 'claude-code')) : [])),
  ];
  return newestDesktopClaude(roots, 'claude.exe');
}

export interface FindClaudeOpts {
  explicit?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
}

// Find local Claude Code executable (re-checked dynamically so Claude Desktop
// updates do not leave stale cached paths).
// Order: explicit/env override -> standalone CLI -> Claude Desktop built-in.
export function findClaude(opts: FindClaudeOpts = {}): string | null {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const win = platform === 'win32';
  const sep = win ? ';' : ':';
  const binName = win ? 'claude.exe' : 'claude';

  const resolveExplicit = (raw: string | undefined): string | null => {
    const v = raw?.trim().replace(/^"|"$/g, '').trim();
    if (!v || !isFile(v)) return null;
    if (win && /\.(cmd|bat)$/i.test(v)) {
      const native = join(dirname(v), 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
      return isFile(native) ? native : null;
    }
    return v;
  };
  for (const raw of [opts.explicit, env.AGENTCHAT_CLAUDE_EXE, env.CLAUDE_CODE_EXECUTABLE]) {
    const hit = resolveExplicit(raw);
    if (hit) return hit;
  }

  const pathVal = env[win ? (Object.keys(env).find(k => k.toUpperCase() === 'PATH') ?? 'PATH') : 'PATH'] ?? '';
  const pathDirs = pathVal.split(sep).map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  const nvmDirs = win
    ? []
    : subdirs(join(home, '.nvm', 'versions', 'node'))
      .sort((a, b) => compareVersions(b.replace(/^v/i, ''), a.replace(/^v/i, '')))
      .map(v => join(home, '.nvm', 'versions', 'node', v, 'bin'));
  const npmNativeDirs = win
    ? [
      ...(env.APPDATA ? [join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin')] : []),
      ...pathDirs.map(d => join(d, 'node_modules', '@anthropic-ai', 'claude-code', 'bin')),
    ]
    : [];

  const cliDirs = [
    ...pathDirs,
    join(home, '.local', 'bin'),
    join(home, '.claude', 'local'),
    ...(win
      ? [...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'claude')] : []), ...npmNativeDirs]
      : ['/opt/homebrew/bin', '/usr/local/bin', join(home, '.volta', 'bin'), ...nvmDirs]),
  ];

  for (const d of cliDirs) {
    const candidate = join(d, binName);
    if (isFile(candidate)) return candidate;
  }

  return win ? findWindowsDesktopClaude(env) : platform === 'darwin' ? findDesktopClaude(home) : null;
}

export const shellPath = (p: string, platform = process.platform): string =>
  platform === 'win32' ? `& '${p.replace(/'/g, `''`)}'` : /^[\w./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;

export const runInTerminal = (exe: string, args: string, platform = process.platform): string =>
  `在${platform === 'win32' ? ' PowerShell ' : '终端'}里运行 ${shellPath(exe, platform)} ${args}`;

// Parse `claude auth status` JSON output. Returns undefined for older CLIs
// that do not support `auth status`.
export function parseClaudeAuthStatus(out: string): 'subscription' | 'apiKey' | 'none' | undefined {
  const start = out.indexOf('{'), end = out.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  let s: { loggedIn?: unknown; authMethod?: unknown };
  try { s = JSON.parse(out.slice(start, end + 1)); } catch { return undefined; }
  if (typeof s.loggedIn !== 'boolean') return undefined;
  if (!s.loggedIn) return 'none';
  return s.authMethod === 'claude.ai' || s.authMethod === 'oauth_token' ? 'subscription' : 'apiKey';
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    if (!existsSync(file)) return null;
    const v = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function hasEnvAuth(env: Record<string, string | undefined>, home: string): boolean {
  const hasKey = (m: Record<string, unknown>) =>
    ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX'].some(k => {
      const val = m[k] ?? Object.entries(m).find(([ek]) => ek.toUpperCase() === k)?.[1];
      return typeof val === 'string' && val.trim().length > 0 && val.trim() !== '0' && val.trim().toLowerCase() !== 'false';
    });
  if (hasKey(env)) return true;
  const cfgDir = env.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const settings = readJson(join(cfgDir, 'settings.json'));
  const sEnv = settings?.env;
  return !!(sEnv && typeof sEnv === 'object' && hasKey(sEnv as Record<string, unknown>));
}

function readClaudeConfig(env: NodeJS.ProcessEnv, home: string): Record<string, unknown> | null {
  const dir = env.CLAUDE_CONFIG_DIR;
  for (const f of [dir && join(dir, '.claude.json'), join(home, '.claude.json')]) {
    if (!f) continue;
    const parsed = readJson(f);
    if (parsed) return parsed;
  }
  return null;
}

function cleanAuthEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return agentEnv('claude-code', base) as NodeJS.ProcessEnv;
}

const execText = (exe: string, args: string[], env: NodeJS.ProcessEnv, ms = 8000) =>
  new Promise<{ ok: boolean; stdout: string }>(res => {
    execFile(exe, args, { timeout: ms, env, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => res({ ok: !err, stdout: String(stdout ?? '') }));
  });

export interface ClaudeProbe {
  installed: boolean;
  exe: string | null;
  version?: string;
  login?: 'subscription' | 'apiKey' | 'none';
  desktop: boolean;
  thirdParty: boolean;
  reason?: string;
}

export async function probeClaude(opts: FindClaudeOpts = {}): Promise<ClaudeProbe> {
  const env = opts.env ?? process.env;
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const exe = findClaude({ ...opts, env, platform, home });
  if (!exe) {
    return { installed: false, exe: null, desktop: false, thirdParty: false, reason: '没有安装 Claude Code（请安装 claude CLI 或 Claude 桌面版）' };
  }
  const desktopExe = platform === 'win32' ? findWindowsDesktopClaude(env) : platform === 'darwin' ? findDesktopClaude(home) : null;
  const desktop = exe === desktopExe;
  const thirdParty = isThirdPartyClaude(exe);
  const cleanEnv = cleanAuthEnv(env);

  const [verRes, authRes] = await Promise.all([
    execText(exe, ['--version'], cleanEnv),
    execText(exe, ['auth', 'status'], cleanEnv),
  ]);
  const version = verRes.ok ? verRes.stdout.trim().split(/\s+/)[0] : undefined;
  let login = parseClaudeAuthStatus(authRes.stdout);
  if (login === 'none' || login === undefined) {
    if (hasEnvAuth(cleanEnv, home)) login = 'apiKey';
    else if (login === undefined) {
      const cfg = readClaudeConfig(env, home);
      login = cfg?.oauthAccount ? 'subscription' : cfg ? 'none' : undefined;
    }
  }

  let reason: string | undefined;
  if (login === 'none') {
    if (desktop && thirdParty) {
      const settingsPath = join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), 'settings.json');
      reason = `找到了 Claude 桌面版自带的 Claude Code，但桌面版配的 API 网关不会交给别的应用。在 ${settingsPath} 的 env 里填入 ANTHROPIC_BASE_URL 和 ANTHROPIC_AUTH_TOKEN 后刷新`;
    } else if (desktop) {
      reason = `Claude Code 还没登录：${runInTerminal(exe, 'auth login', platform)} 登录一次后刷新`;
    } else {
      reason = 'Claude Code 还没登录：在终端运行 claude auth login 登录一次后刷新';
    }
  }

  return { installed: true, exe, version, login, desktop, thirdParty, reason };
}

export interface ClaudeModelRow {
  value: string;
  resolvedModel?: string;
  displayName?: string;
  description?: string;
  supportsEffort?: boolean;
  supportedEffortLevels?: string[];
}

// Convert a canonical Claude wire model id to AgentChat's short member-safe id:
//   claude-opus-5-5[1M]         -> claude-opus-5.5
//   claude-haiku-4-5-20251001   -> claude-haiku-4.5
//   arn:aws:bedrock:...:inference-profile/us.anthropic.claude-sonnet-4-6-v1:0 -> claude-sonnet-4.6
export function claudeModelId(raw: string): string {
  const noCtx = raw.trim().replace(/\[[^\]]*\]$/, '').trim();
  const tail = noCtx.includes('/') ? (noCtx.split('/').filter(Boolean).pop() ?? noCtx) : noCtx;
  const unprefixed = tail.replace(/^(?:[a-z0-9-]+\.)?anthropic\./i, '').replace(/-v\d+:\d+$/i, '');
  const noDate = unprefixed.replace(/-20\d{6}$/, '');
  const dotted = noDate.replace(/-(\d+)-(\d+)$/, '-$1.$2');
  const clean = dotted.replace(/[\s@]+/g, '-').slice(0, 32);
  if (!clean) return '';
  return isReservedName(clean) ? `claude-${clean}`.slice(0, 32) : clean;
}

// Turn `query().supportedModels()` rows into deduplicated AgentChat AgentModels.
export function normalizeClaudeModels(rows: ClaudeModelRow[]): AgentModel[] {
  const valid = rows.filter(r => r && typeof r.value === 'string' && r.value.trim());
  if (!valid.length) return [];

  const nonDefaultIds = new Set(
    valid
      .filter(r => r.value.trim() !== 'default')
      .map(r => claudeModelId(r.resolvedModel || r.value).toLowerCase()),
  );

  const out: AgentModel[] = [];
  const seen = new Set<string>();
  for (const r of valid) {
    const val = r.value.trim();
    const raw = (r.resolvedModel || val).trim();
    const id = claudeModelId(raw);
    if (!id) continue;
    const key = id.toLowerCase();
    // Skip "default" when another named row already resolves to the same model.
    if (val === 'default' && nonDefaultIds.has(key)) continue;
    if (seen.has(key)) continue;
    seen.add(key);

    const efforts = r.supportsEffort === false
      ? []
      : r.supportedEffortLevels?.length
        ? [...r.supportedEffortLevels]
        : [...CLAUDE_EFFORTS];
    const defaultEffort = !efforts.length
      ? ''
      : /opus|fable/i.test(id) && efforts.includes('high')
        ? 'high'
        : efforts.includes('medium')
          ? 'medium'
          : efforts[Math.floor((efforts.length - 1) / 2)] ?? '';
    const note = /\[1m\]/i.test(raw) ? '1M 上下文' : undefined;

    out.push({
      id,
      model: val === 'default' ? '' : raw,
      runtime: 'claude-code',
      provider: 'Anthropic',
      client: 'Claude Code',
      efforts,
      defaultEffort,
      ...(note ? { note } : {}),
    });
  }
  return out;
}

// Ask the local Claude Code executable which models this account can use.
// Opens an idle session, reads supportedModels(), and closes immediately without
// sending any prompt or spending tokens.
export async function listClaudeModels(exe: string, timeoutMs = 20_000): Promise<AgentModel[]> {
  let release = () => {};
  const idle = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise<void>(r => { release = r; });
  })();
  const q = query({
    prompt: idle,
    options: {
      cwd: tmpdir(),
      pathToClaudeCodeExecutable: exe,
      // Read user settings only (never project/local inside shared tmpdir) and
      // disable user MCP servers so probing models never spawns external servers.
      settingSources: ['user'],
      strictMcpConfig: true,
      mcpServers: {},
      env: agentEnv('claude-code'),
    },
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    const rows = await Promise.race([
      q.supportedModels(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Claude Code 查询模型列表超时')), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return normalizeClaudeModels(rows);
  } finally {
    clearTimeout(timer);
    release();
    try { q.close(); } catch { /* process already exited */ }
  }
}
