// The app ships the Claude CLI for each CPU it is built for, but npm installs
// only this computer's. Fetch the others, at the version the SDK wants.
//
//   node scripts/claude-cli.mjs win32 x64 arm64
//   node scripts/claude-cli.mjs darwin arm64 x64

import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const scope = join(root, 'node_modules', '@anthropic-ai');
const [platform, ...archs] = process.argv.slice(2);
if (!platform || !archs.length) throw new Error('usage: claude-cli.mjs <win32|darwin> <arch>...');

const version = JSON.parse(readFileSync(join(scope, 'claude-agent-sdk', 'package.json'), 'utf8')).version;
const exe = platform === 'win32' ? 'claude.exe' : 'claude';
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

for (const arch of archs) {
  const name = `claude-agent-sdk-${platform}-${arch}`;
  const dir = join(scope, name);
  const bin = join(dir, exe);
  if (!existsSync(bin)) {
    console.log(`fetching @anthropic-ai/${name}@${version}`);
    mkdirSync(dir, { recursive: true });
    const tgz = execFileSync(npm, ['pack', `@anthropic-ai/${name}@${version}`, '--silent', '--pack-destination', dir], {
      encoding: 'utf8', shell: process.platform === 'win32',
    }).trim().split(/\r?\n/).pop();
    // Relative name, run inside the folder: GNU tar reads "D:\..." as host:path.
    execFileSync('tar', ['-xzf', tgz, '--strip-components=1'], { cwd: dir });
    rmSync(join(dir, tgz));
  }
  if (!existsSync(bin)) throw new Error(`${name} has no ${exe}`);
  if (platform !== 'win32') chmodSync(bin, 0o755);
  console.log(`claude CLI ready: ${name}`);
}
