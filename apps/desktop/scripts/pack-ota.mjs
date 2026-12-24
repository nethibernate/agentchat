// Packs the cross-platform ~2 MB OTA incremental bundle zip + latest.json manifest
// from apps/desktop/build + apps/web/dist + apps/web/themes + apps/server/builtin.
//
// Usage:
//   node scripts/pack-ota.mjs [--out dist] [--repo owner/repo] [--tag v0.3.0] [--base-url https://...] [--notes-file notes.txt]

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, zipSync } from 'fflate';

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, '..');
const root = join(desk, '../..');
const buildDir = join(desk, 'build');
const pkg = JSON.parse(readFileSync(join(desk, 'package.json'), 'utf8'));
const version = pkg.version;

// Keep SHELL_VERSION in lockstep with apps/desktop/src/ota-core.ts.
const otaCoreSrc = readFileSync(join(desk, 'src/ota-core.ts'), 'utf8');
const shellMatch = /export const SHELL_VERSION\s*=\s*(\d+)/.exec(otaCoreSrc);
if (!shellMatch) throw new Error('Could not read SHELL_VERSION from src/ota-core.ts');
const minShellVersion = Number(shellMatch[1]);

const argv = process.argv.slice(2);
const arg = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined;
};

const outDir = join(desk, arg('--out') ?? 'dist');
const repo = arg('--repo') ?? process.env.GITHUB_REPOSITORY ?? 'nethibernate/agentchat';
const refName = process.env.GITHUB_REF_NAME;
const tag = arg('--tag') ?? (refName && /^v\d/.test(refName) ? refName : `v${version}`);
const baseUrl = (arg('--base-url') ?? `https://github.com/${repo}/releases/download/${tag}`).replace(/\/+$/, '');
const notesFile = arg('--notes-file') ?? process.env.OTA_NOTES_FILE;
const notes = notesFile && existsSync(notesFile)
  ? readFileSync(notesFile, 'utf8').trim()
  : (arg('--notes') ?? '');

const BUNDLE_TOP_FILES = ['main.cjs', 'preload.cjs', 'server.mjs', 'node.mjs', 'join.html', 'join.js', 'icon.png'];
const entries = {};

for (const name of BUNDLE_TOP_FILES) {
  const full = join(buildDir, name);
  if (!existsSync(full)) throw new Error(`Missing build artifact: ${full}. Run npm run bundle -w @agentchat/desktop first.`);
  entries[name] = new Uint8Array(readFileSync(full));
}

function addTree(srcRoot, prefix) {
  if (!existsSync(srcRoot)) throw new Error(`Missing resource dir: ${srcRoot}. Run npm run build first.`);
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = relative(srcRoot, full).replace(/\\/g, '/');
        if (rel.endsWith('.map') || name === '.DS_Store' || name === 'Thumbs.db') continue;
        entries[`${prefix}/${rel}`] = new Uint8Array(readFileSync(full));
      }
    }
  };
  walk(srcRoot);
}

addTree(join(root, 'apps/web/dist'), 'web');
addTree(join(root, 'apps/web/themes'), 'themes');
addTree(join(root, 'apps/server/builtin'), 'builtin');

const builtAt = new Date().toISOString();
entries['manifest.json'] = strToU8(JSON.stringify({
  version,
  minShellVersion,
  builtAt,
}, null, 2));

if (!entries['web/index.html']) throw new Error('Missing web/index.html — run npm run build first');

const zipBytes = zipSync(entries, { level: 9 });
const sha256 = createHash('sha256').update(zipBytes).digest('hex');
const zipName = `agentchat-bundle-${version}.zip`;

mkdirSync(outDir, { recursive: true });
const zipPath = join(outDir, zipName);
writeFileSync(zipPath, zipBytes);

const latest = {
  version,
  releaseDate: builtAt,
  minShellVersion,
  ...(notes ? { notes } : {}),
  bundle: {
    url: `${baseUrl}/${zipName}`,
    sha256,
    size: zipBytes.length,
  },
  releasePage: `https://github.com/${repo}/releases/tag/${tag}`,
};
const latestPath = join(outDir, 'latest.json');
writeFileSync(latestPath, JSON.stringify(latest, null, 2) + '\n');

console.log(`packed OTA bundle ${zipName} (${(zipBytes.length / 1024 / 1024).toFixed(2)} MB, ${Object.keys(entries).length} files, sha256=${sha256.slice(0, 12)}…)`);
console.log(`wrote ${latestPath}`);
