// Environment for the programs AgentChat starts: AI runtimes, the commands an
// API model runs, and AgentChat's own git calls.
//
// Everything an AI runs can read its environment (`env`, `printenv`), so the
// API keys AgentChat itself uses must not be in it. Each place that reads a key
// from the environment registers the variable's name here; agentEnv() drops
// those names, minus what a runtime needs for its own login.
//
// This is one layer only: an agent may still read files that hold keys (e.g.
// ~/.codex/auth.json) with a shell command. File tools are kept out of
// AgentChat's data folder separately (AgentWorkspaces.autoDecide).

export type EnvKind =
  | 'claude-code'  // Claude Code: keeps its own login (ANTHROPIC_*, CLAUDE*); scrubs them from its Bash itself
  | 'codex'        // codex app-server: keeps keys (custom providers read them); its commands get them removed by shell_environment_policy
  | 'acp'          // ACP agents (Kiro): own login in their home folder
  | 'command'      // commands an API model runs
  | 'git';         // AgentChat's own git calls

const secrets = new Set<string>();

const norm = (k: string) => (process.platform === 'win32' ? k.toUpperCase() : k);

// A variable that holds a key AgentChat uses (e.g. DEEPSEEK_API_KEY).
export function registerSecret(name: string | undefined): void {
  if (name) secrets.add(norm(name));
}

// Logins of the runtimes themselves: only the runtime that owns one keeps it.
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']) registerSecret(k);

// For runtimes that filter their own commands' environment (Codex).
export function secretNames(): string[] {
  return [...secrets];
}

const KEEP: Record<EnvKind, (k: string) => boolean> = {
  'claude-code': k => /^(ANTHROPIC_|CLAUDE)/.test(k),
  codex: k => secrets.has(k),
  acp: () => false,
  command: () => false,
  git: () => false,
};

// The variable's own spelling in `env` (Windows names are case-insensitive:
// a copy of process.env may hold "Path", and adding "PATH" would make two).
export function envKey(env: Record<string, string | undefined>, name: string): string {
  if (process.platform !== 'win32') return name;
  return Object.keys(env).find(k => k.toUpperCase() === name.toUpperCase()) ?? name;
}

export function agentEnv(kind: EnvKind, base: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...base };
  // Started from inside a Claude Code session: its CLAUDE*/ANTHROPIC_* belong
  // to that host session (they make a child think auth is handled for it).
  // Drop them so a child uses the user's own login, as `claude` in a terminal would.
  if (base.CLAUDECODE) {
    for (const k of Object.keys(env)) if (/^(CLAUDE|ANTHROPIC_)/i.test(k)) delete env[k];
  }
  const keep = KEEP[kind];
  for (const k of Object.keys(env)) {
    const n = norm(k);
    if (keep(n)) continue;
    if (secrets.has(n) || /^AGENTCHAT_/i.test(k)) delete env[k];
  }
  // Python's default encoding on a Chinese Windows is GBK; scripts printing
  // UTF-8 would garble or crash.
  env.PYTHONUTF8 = '1';
  if (kind === 'claude-code') {
    // Drop host-managed desktop/CLI markers so child Claude Code processes use
    // the user's own login and ~/.claude/settings.json credentials consistently.
    for (const drop of ['CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST']) {
      delete env[envKey(env, drop)];
    }
    env.CLAUDE_AGENT_SDK_CLIENT_APP = 'agentchat/0.1';
    // Claude Code removes its own credentials from the environment of the
    // commands it runs (Bash, hooks).
    env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB = '1';
  }
  if (kind === 'codex' && process.platform === 'win32') {
    // Store-installed programs (pwsh, python3, winget) live in WindowsApps as
    // app-execution aliases, which fail inside Codex's sandbox. Without them
    // Codex falls back to the regular installs.
    const p = envKey(env, 'PATH');
    if (env[p]) env[p] = env[p]!.split(';').filter(d => !/[\\/]WindowsApps[\\/]?$/i.test(d)).join(';');
  }
  return env;
}
