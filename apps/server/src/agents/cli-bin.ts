import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { envKey } from './env.ts';

// Discover local AI CLI executables beyond whatever minimal PATH an Electron
// desktop shortcut or macOS .app happened to inherit. Mirrors claude-bin.ts's
// multi-location discovery for Antigravity (agy), Codex, and Kiro.

export type CliName = 'agy' | 'codex' | 'kiro-cli';

const isWin = () => process.platform === 'win32';

function isExecutable(p: string, win: boolean): boolean {
  try {
    const st = statSync(p);
    if (!st.isFile()) return false;
    if (win) return true;
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function cmpSemverDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map(n => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return b.localeCompare(a);
}

function nvmBins(home: string): string[] {
  const base = join(home, '.nvm', 'versions', 'node');
  try {
    return readdirSync(base)
      .sort(cmpSemverDesc)
      .slice(0, 6)
      .map(v => join(base, v, 'bin'));
  } catch {
    return [];
  }
}

export interface FindCliOptions {
  env?: Record<string, string | undefined>;
  home?: string;
  extraPaths?: string[];
  platform?: NodeJS.Platform;
}

export function findCli(name: CliName, opts: FindCliOptions = {}): string | null {
  const env = opts.env ?? process.env;
  const win = (opts.platform ?? process.platform) === 'win32';
  const home = opts.home ?? homedir();
  const candidates: string[] = [];

  const pushDir = (dir: string | undefined, exts: string[]) => {
    if (!dir) return;
    if (name === 'codex' && win && /[\\/]WindowsApps[\\/]?$/i.test(dir)) return;
    for (const ext of exts) candidates.push(join(dir, `${name}${ext}`));
  };

  // 1. Extra test / override paths first.
  for (const p of opts.extraPaths ?? []) candidates.push(p);

  // 2. Search PATH using the caller's environment (e.g. agentEnv('acp') / agentEnv('codex')).
  const pathVal = env[envKey(env, 'PATH')] ?? '';
  const exts = win ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathVal.split(win ? ';' : delimiter).map(s => s.trim()).filter(Boolean)) {
    pushDir(dir, exts);
  }

  // 3. Well-known per-tool installation directories (for GUI launches missing shell PATH).
  const localApp = env[envKey(env, 'LOCALAPPDATA')] ?? (win ? join(home, 'AppData', 'Local') : '');
  const appData = env[envKey(env, 'APPDATA')] ?? (win ? join(home, 'AppData', 'Roaming') : '');
  if (win) {
    const wingetLinks = join(localApp, 'Microsoft', 'WinGet', 'Links');
    const npmGlobal = join(appData, 'npm');
    if (name === 'agy') {
      pushDir(join(localApp, 'agy', 'bin'), ['.exe', '.cmd']);
      pushDir(join(localApp, 'Programs', 'Antigravity', 'bin'), ['.exe', '.cmd']);
      pushDir(join(localApp, 'Programs', 'Antigravity', 'resources', 'app', 'bin'), ['.exe', '.cmd']);
      pushDir(wingetLinks, ['.exe', '.cmd']);
      pushDir(npmGlobal, ['.cmd', '.exe']);
      pushDir(join(home, '.agy', 'bin'), ['.exe', '.cmd']);
      pushDir(join(home, '.local', 'bin'), ['.exe', '.cmd']);
    } else if (name === 'codex') {
      pushDir(npmGlobal, ['.cmd', '.exe']);
      pushDir(join(localApp, 'Programs', 'codex'), ['.exe', '.cmd']);
      pushDir(wingetLinks, ['.exe', '.cmd']);
      pushDir(join(home, '.npm-global'), ['.cmd', '.exe']);
      pushDir(join(home, '.local', 'bin'), ['.exe', '.cmd']);
    } else if (name === 'kiro-cli') {
      pushDir(join(localApp, 'kiro', 'bin'), ['.exe', '.cmd']);
      pushDir(join(localApp, 'Programs', 'Kiro', 'bin'), ['.exe', '.cmd']);
      pushDir(wingetLinks, ['.exe', '.cmd']);
      pushDir(npmGlobal, ['.cmd', '.exe']);
      pushDir(join(home, '.local', 'bin'), ['.exe', '.cmd']);
    }
  } else {
    const common = [join(home, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin'];
    if (name === 'agy') {
      for (const d of [join(home, '.agy', 'bin'), ...common, '/Applications/Antigravity.app/Contents/Resources/app/bin']) pushDir(d, ['']);
    } else if (name === 'codex') {
      for (const d of [...common, join(home, '.npm-global', 'bin'), ...nvmBins(home)]) pushDir(d, ['']);
    } else if (name === 'kiro-cli') {
      for (const d of [join(home, '.kiro', 'bin'), ...common]) pushDir(d, ['']);
    }
  }

  const seen = new Set<string>();
  for (const p of candidates) {
    const key = win ? p.toLowerCase() : p;
    if (seen.has(key)) continue;
    seen.add(key);
    if (existsSync(p) && isExecutable(p, win)) return p;
  }
  return null;
}

// Whether a command on Windows must be executed through cmd.exe (.cmd/.bat or bare name).
export function winNeedsShell(command: string): boolean {
  if (!isWin()) return false;
  return !/\.exe$/i.test(command);
}

// Quote a command path containing spaces when launching via Windows shell=true
// (e.g. C:\Users\First Last\AppData\Roaming\npm\codex.cmd).
export function shellSafeCommand(command: string, useShell: boolean): string {
  if (!useShell || !isWin()) return command;
  if (!/\s/.test(command) || /^".*"$/.test(command)) return command;
  return `"${command}"`;
}
