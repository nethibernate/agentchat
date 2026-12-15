import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

// An app started from Finder or the Dock gets launchd's bare PATH
// (/usr/bin:/bin:/usr/sbin:/sbin), so git from Homebrew, codex, kiro-cli and agy
// would all look missing. Ask the person's login shell for its PATH once, at
// startup; the local server and the nodes inherit it.

export function useLoginShellPath() {
  if (process.platform !== 'darwin') return;
  const shell = process.env.SHELL || '/bin/zsh';
  let fromShell = '';
  try {
    // -i and -l: read the same rc files as a Terminal window. The markers keep
    // anything those files print out of the answer.
    const out = execFileSync(shell, ['-ilc', 'printf "__AC_PATH__%s__AC_PATH__" "$PATH"'], {
      encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TERM: 'dumb' },
    });
    fromShell = /__AC_PATH__(.*?)__AC_PATH__/s.exec(out)?.[1] ?? '';
  } catch { /* a slow or broken rc file: fall back to the usual places */ }
  const usual = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', join(homedir(), '.local/bin'), join(homedir(), '.npm-global/bin')];
  const parts = [...fromShell.split(delimiter), ...(process.env.PATH ?? '').split(delimiter), ...usual].filter(Boolean);
  process.env.PATH = [...new Set(parts)].join(delimiter);
}
