import { createHash, timingSafeEqual } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { Unzip, UnzipInflate } from 'fflate';

// Pure-Node core for AgentChat's thin-shell + ~2 MB cross-platform OTA bundle
// updater. Shared between the tiny fixed bootloader (`boot.cjs`) and the main
// process updater (`updater.ts`), and 100% unit-testable without Electron.

export const SHELL_VERSION = 1;
export const DEFAULT_FEED_URL = 'https://github.com/nethibernate/agentchat/releases/latest/download/latest.json';

export const SAFE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
export const REQUIRED_BUNDLE_FILES = [
  'manifest.json',
  'main.cjs',
  'preload.cjs',
  'server.mjs',
  'node.mjs',
  'join.html',
  'join.js',
  'icon.png',
  'web/index.html',
] as const;

export const MAX_FEED_BYTES = 256 * 1024;
export const MAX_BUNDLE_ZIP_BYTES = 25 * 1024 * 1024;
export const MAX_BUNDLE_UNZIPPED_BYTES = 48 * 1024 * 1024;
export const MAX_BUNDLE_FILES = 600;
export const MAX_BOOT_ATTEMPTS = 2;

export interface BundleManifest {
  version: string;
  minShellVersion: number;
  builtAt?: string;
  sha256?: string;
}

export interface OtaFeedManifest {
  version: string;
  releaseDate?: string;
  minShellVersion: number;
  notes?: string;
  releasePage?: string;
  bundle?: {
    url: string;
    sha256: string;
    size?: number;
  };
}

export interface OtaActiveState {
  active: string | null;
  previous: string | null;
  healthy: boolean;
  bootAttempts: number;
  broken: string[];
  rolledBackFrom?: string;
}

export function compareSemver(a: string, b: string): number {
  const parse = (s: string) => {
    const clean = s.trim().replace(/^v/i, '');
    const [core, pre] = clean.split('-', 2);
    const nums = (core ?? '').split('.').map(n => (/^\d+$/.test(n) ? Number(n) : -1));
    if (nums.length < 3 || nums.some(n => n < 0)) return null;
    return { nums: [nums[0]!, nums[1]!, nums[2]!], pre: pre ? pre.split('.') : [] };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i]! !== pb.nums[i]!) return pa.nums[i]! - pb.nums[i]!;
  }
  if (!pa.pre.length && !pb.pre.length) return 0;
  if (!pa.pre.length) return 1;
  if (!pb.pre.length) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xn = /^\d+$/.test(x) ? Number(x) : null;
    const yn = /^\d+$/.test(y) ? Number(y) : null;
    if (xn !== null && yn !== null) {
      if (xn !== yn) return xn - yn;
    } else if (xn !== null) {
      return -1;
    } else if (yn !== null) {
      return 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

export function sha256Hex(bytes: Uint8Array | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function equalSha256(actualHex: string, expectedHex: string): boolean {
  const a = actualHex.trim().toLowerCase();
  const b = expectedHex.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(a) || !/^[0-9a-f]{64}$/.test(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

const activeFile = (updatesDir: string) => join(updatesDir, 'active.json');
export const bundlesDir = (updatesDir: string) => join(updatesDir, 'bundles');
export const bundleDirOf = (updatesDir: string, version: string) => join(bundlesDir(updatesDir), version);

export function readActiveState(updatesDir: string): OtaActiveState {
  const empty: OtaActiveState = { active: null, previous: null, healthy: true, bootAttempts: 0, broken: [] };
  const f = activeFile(updatesDir);
  if (!existsSync(f)) return empty;
  try {
    const raw = JSON.parse(readFileSync(f, 'utf8')) as Partial<OtaActiveState> | null;
    if (!raw || typeof raw !== 'object') return empty;
    return {
      active: typeof raw.active === 'string' && SAFE_VERSION.test(raw.active) ? raw.active : null,
      previous: typeof raw.previous === 'string' && SAFE_VERSION.test(raw.previous) ? raw.previous : null,
      healthy: raw.healthy !== false,
      bootAttempts: typeof raw.bootAttempts === 'number' && Number.isFinite(raw.bootAttempts) ? Math.max(0, Math.floor(raw.bootAttempts)) : 0,
      broken: Array.isArray(raw.broken) ? raw.broken.filter((v): v is string => typeof v === 'string' && SAFE_VERSION.test(v)).slice(-20) : [],
      ...(typeof raw.rolledBackFrom === 'string' && SAFE_VERSION.test(raw.rolledBackFrom) ? { rolledBackFrom: raw.rolledBackFrom } : {}),
    };
  } catch {
    return empty;
  }
}

export function writeActiveState(updatesDir: string, state: OtaActiveState): void {
  const f = activeFile(updatesDir);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f + '.tmp', JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(f + '.tmp', f);
}

function isInside(root: string, target: string): boolean {
  try {
    const r = realpathSync(root);
    const t = realpathSync(target);
    const a = process.platform === 'win32' ? r.toLowerCase() : r;
    const b = process.platform === 'win32' ? t.toLowerCase() : t;
    const prefix = a.endsWith(sep) ? a : a + sep;
    return b === a || b.startsWith(prefix);
  } catch {
    return false;
  }
}

export function validateBundleDir(dir: string, expectedVersion: string, shellVersion: number): BundleManifest | null {
  if (!SAFE_VERSION.test(expectedVersion) || !existsSync(dir)) return null;
  try {
    if (!statSync(dir).isDirectory()) return null;
    for (const rel of REQUIRED_BUNDLE_FILES) {
      const full = resolve(dir, rel);
      if (!existsSync(full) || !statSync(full).isFile() || !isInside(dir, full)) return null;
    }
    const raw = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as Partial<BundleManifest>;
    if (!raw || typeof raw !== 'object') return null;
    if (raw.version !== expectedVersion) return null;
    if (typeof raw.minShellVersion !== 'number' || !Number.isInteger(raw.minShellVersion) || raw.minShellVersion < 1) return null;
    if (raw.minShellVersion > shellVersion) return null;
    return {
      version: raw.version,
      minShellVersion: raw.minShellVersion,
      ...(typeof raw.builtAt === 'string' ? { builtAt: raw.builtAt } : {}),
    };
  } catch {
    return null;
  }
}

export type BootChoice =
  | { mode: 'bundled'; rolledBackFrom?: string }
  | { mode: 'bundle'; version: string; dir: string; rolledBackFrom?: string };

// Called once by the tiny bootloader (`boot.cjs`) before requiring `main.cjs`.
// Enforces version ordering (newer installer always overrides older OTA),
// shell compatibility, file integrity, and automatic crash-loop rollback.
export function selectBootBundle(
  updatesDir: string,
  bundledVersion: string,
  shellVersion: number,
): BootChoice {
  const st = readActiveState(updatesDir);
  if (!st.active) return { mode: 'bundled', ...(st.rolledBackFrom ? { rolledBackFrom: st.rolledBackFrom } : {}) };

  const tryVersion = (ver: string | null): string | null => {
    if (!ver || !SAFE_VERSION.test(ver)) return null;
    if (st.broken.includes(ver)) return null;
    if (SAFE_VERSION.test(bundledVersion) && compareSemver(ver, bundledVersion) <= 0) return null;
    const dir = bundleDirOf(updatesDir, ver);
    return validateBundleDir(dir, ver, shellVersion) ? dir : null;
  };

  // User installed a newer full installer package: gracefully retire older OTA state.
  if (SAFE_VERSION.test(bundledVersion) && compareSemver(st.active, bundledVersion) <= 0) {
    writeActiveState(updatesDir, { ...st, active: null, previous: null, healthy: true, bootAttempts: 0, rolledBackFrom: undefined });
    return { mode: 'bundled' };
  }

  const activeDir = tryVersion(st.active);
  const needsRollback = !activeDir || (!st.healthy && st.bootAttempts >= MAX_BOOT_ATTEMPTS);

  if (needsRollback) {
    const failed = st.active;
    const broken = st.broken.includes(failed) ? st.broken : [...st.broken, failed].slice(-20);
    const prevDir = tryVersion(st.previous);
    const nextState: OtaActiveState = {
      active: prevDir ? st.previous : null,
      previous: null,
      healthy: true,
      bootAttempts: 0,
      broken,
      rolledBackFrom: failed,
    };
    writeActiveState(updatesDir, nextState);
    if (prevDir && nextState.active) {
      return { mode: 'bundle', version: nextState.active, dir: prevDir, rolledBackFrom: failed };
    }
    return { mode: 'bundled', rolledBackFrom: failed };
  }

  if (!st.healthy) {
    writeActiveState(updatesDir, { ...st, bootAttempts: st.bootAttempts + 1 });
  }
  return { mode: 'bundle', version: st.active, dir: activeDir!, ...(st.rolledBackFrom ? { rolledBackFrom: st.rolledBackFrom } : {}) };
}

// Called by `boot.cjs` if requiring the OTA `main.cjs` throws synchronously.
export function markBundleBrokenAndRollback(
  updatesDir: string,
  failedVersion: string,
  bundledVersion: string,
  shellVersion: number,
): BootChoice {
  const st = readActiveState(updatesDir);
  const broken = st.broken.includes(failedVersion) ? st.broken : [...st.broken, failedVersion].slice(-20);
  const next: OtaActiveState = {
    ...st,
    active: st.active === failedVersion ? null : st.active,
    healthy: true,
    bootAttempts: 0,
    broken,
    rolledBackFrom: failedVersion,
  };
  if (st.previous && st.previous !== failedVersion && !broken.includes(st.previous)) {
    const prevDir = bundleDirOf(updatesDir, st.previous);
    if (
      (!SAFE_VERSION.test(bundledVersion) || compareSemver(st.previous, bundledVersion) > 0)
      && validateBundleDir(prevDir, st.previous, shellVersion)
    ) {
      next.active = st.previous;
      next.previous = null;
      writeActiveState(updatesDir, next);
      return { mode: 'bundle', version: next.active, dir: prevDir, rolledBackFrom: failedVersion };
    }
  }
  writeActiveState(updatesDir, next);
  return { mode: 'bundled', rolledBackFrom: failedVersion };
}

// Called by `main.ts` once the app has booted cleanly and stayed healthy.
// `extraKeep` preserves any newly staged/downloading update version so the 5s
// startup timer never prunes a bundle the user just downloaded.
export function markBundleHealthy(updatesDir: string, runningVersion: string, extraKeep: Iterable<string> = []): void {
  const st = readActiveState(updatesDir);
  let dirty = false;
  if (st.active === runningVersion && (!st.healthy || st.bootAttempts > 0)) {
    st.healthy = true;
    st.bootAttempts = 0;
    dirty = true;
  }
  if (st.rolledBackFrom) {
    delete st.rolledBackFrom;
    dirty = true;
  }
  if (dirty) writeActiveState(updatesDir, st);
  const keep = new Set<string>([st.active, st.previous, runningVersion].filter((x): x is string => !!x));
  for (const v of extraKeep) if (v && SAFE_VERSION.test(v)) keep.add(v);
  pruneOldBundles(updatesDir, keep);
}

export function activateBundle(updatesDir: string, version: string, currentRunningActive: string | null): void {
  if (!SAFE_VERSION.test(version)) throw new Error('无效的版本号');
  const st = readActiveState(updatesDir);
  const prev = currentRunningActive && currentRunningActive !== version ? currentRunningActive
    : (st.active && st.active !== version && st.healthy ? st.active : st.previous);
  writeActiveState(updatesDir, {
    active: version,
    previous: prev && prev !== version ? prev : null,
    healthy: false,
    bootAttempts: 0,
    broken: st.broken.filter(v => v !== version),
  });
}

export function pruneOldBundles(updatesDir: string, keep: Set<string>): void {
  const root = bundlesDir(updatesDir);
  if (!existsSync(root)) return;
  try {
    for (const name of readdirSync(root)) {
      if (keep.has(name)) continue;
      // Leave active staging folders younger than 10 minutes alone.
      const full = join(root, name);
      if (name.startsWith('.staging-')) {
        try {
          if (Date.now() - statSync(full).mtimeMs < 10 * 60_000) continue;
        } catch { continue; }
      }
      rmSync(full, { recursive: true, force: true });
    }
  } catch { /* best effort cleanup */ }
}

// Streaming bounded zip extraction (defends against Zip Bombs, path traversal,
// and unsupported compression methods).
export function unzipBundleBounded(bytes: Uint8Array): Record<string, Uint8Array> {
  if (bytes.length < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b || (bytes[2] !== 0x03 && bytes[2] !== 0x05)) {
    throw new Error('更新包不是有效的 zip 文件');
  }
  const out: Record<string, Uint8Array> = {};
  let count = 0;
  let total = 0;
  let err: Error | null = null;

  const uz = new Unzip(file => {
    if (err) return;
    if (file.compression !== 0 && file.compression !== 8) {
      err = new Error(`更新包包含不支持的压缩格式（${file.compression}）`);
      return;
    }
    const rawName = file.name.replace(/\\/g, '/');
    if (rawName.endsWith('/')) return;
    const parts = rawName.split('/');
    if (!rawName || rawName.startsWith('/') || rawName.includes('\0') || parts.some(p => p === '' || p === '.' || p === '..')) {
      err = new Error(`更新包包含不安全路径：${file.name}`);
      return;
    }
    if (++count > MAX_BUNDLE_FILES) {
      err = new Error(`更新包文件过多（最多 ${MAX_BUNDLE_FILES} 个）`);
      return;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (e, chunk, final) => {
      if (err) return;
      if (e) { err = new Error(`更新包损坏：${e.message}`); return; }
      if (chunk.length) {
        total += chunk.length;
        size += chunk.length;
        if (total > MAX_BUNDLE_UNZIPPED_BYTES) {
          err = new Error(`更新包解压后超过上限（最多 ${Math.round(MAX_BUNDLE_UNZIPPED_BYTES / 1024 / 1024)} MB）`);
          return;
        }
        chunks.push(chunk);
      }
      if (final) {
        const buf = new Uint8Array(size);
        let off = 0;
        for (const c of chunks) { buf.set(c, off); off += c.length; }
        out[rawName] = buf;
      }
    };
    file.start();
  });
  uz.register(UnzipInflate);
  try {
    uz.push(bytes, true);
  } catch (e) {
    if (!err) err = new Error(`更新包解压失败：${(e as Error).message}`);
  }
  if (err) throw err;
  if (count === 0) throw new Error('更新包为空');
  return out;
}

function sleepSync(ms: number) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch { /* SharedArrayBuffer unavailable */ }
}

// Resilient atomic folder swap: retries brief EPERM/EBUSY/EACCES locks (common
// on Windows right after writing .cjs/.mjs under antivirus real-time scan) and
// falls back to recursive copy + cleanup if rename still fails.
function moveDirResilient(src: string, dest: string) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
      renameSync(src, dest);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (attempt < 3 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        sleepSync(80 * (attempt + 1));
        continue;
      }
      if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES' || code === 'EXDEV') {
        if (existsSync(dest)) rmSync(dest, { recursive: true, force: true });
        cpSync(src, dest, { recursive: true, force: true });
        rmSync(src, { recursive: true, force: true });
        return;
      }
      throw e;
    }
  }
}

// Verify SHA-256, safely extract into a staging folder, validate manifest &
// required files, then atomically place into `updates/bundles/<version>/`.
export function stageVerifiedBundle(opts: {
  zipBytes: Uint8Array;
  expectedSha256: string;
  expectedVersion: string;
  shellVersion: number;
  updatesDir: string;
}): { dir: string; manifest: BundleManifest } {
  if (!SAFE_VERSION.test(opts.expectedVersion)) throw new Error(`无效的目标版本号：${opts.expectedVersion}`);
  if (opts.zipBytes.length > MAX_BUNDLE_ZIP_BYTES) {
    throw new Error(`增量更新包体积超过上限（${Math.round(MAX_BUNDLE_ZIP_BYTES / 1024 / 1024)} MB）`);
  }
  const actualHash = sha256Hex(opts.zipBytes);
  if (!equalSha256(actualHash, opts.expectedSha256)) {
    throw new Error('更新包 SHA-256 校验失败，文件可能损坏或被篡改');
  }
  const files = unzipBundleBounded(opts.zipBytes);
  const root = bundlesDir(opts.updatesDir);
  mkdirSync(root, { recursive: true });
  const staging = join(root, `.staging-${opts.expectedVersion}-${Date.now()}`);
  mkdirSync(staging, { recursive: true });
  try {
    for (const [rel, data] of Object.entries(files)) {
      const full = resolve(staging, rel);
      const prefix = staging.endsWith(sep) ? staging : staging + sep;
      if (!full.startsWith(prefix)) throw new Error(`更新包包含越界路径：${rel}`);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
    }
    const manifest = validateBundleDir(staging, opts.expectedVersion, opts.shellVersion);
    if (!manifest) throw new Error('更新包内容不完整或与当前外壳版本不兼容');

    const dest = bundleDirOf(opts.updatesDir, opts.expectedVersion);
    moveDirResilient(staging, dest);
    return { dir: dest, manifest };
  } catch (e) {
    rmSync(staging, { recursive: true, force: true });
    throw e;
  }
}

export function parseFeedManifest(raw: unknown): OtaFeedManifest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('更新清单格式无效');
  const r = raw as Record<string, unknown>;
  const version = typeof r.version === 'string' ? r.version.trim().replace(/^v/i, '') : '';
  if (!SAFE_VERSION.test(version)) throw new Error('更新清单缺少有效版本号');
  const minShellVersion = typeof r.minShellVersion === 'number' && Number.isInteger(r.minShellVersion) && r.minShellVersion >= 1
    ? r.minShellVersion
    : 1;
  const notes = typeof r.notes === 'string' ? r.notes.slice(0, 8000) : undefined;
  const releaseDate = typeof r.releaseDate === 'string' ? r.releaseDate.slice(0, 64) : undefined;
  const releasePage = typeof r.releasePage === 'string' && /^https:\/\//i.test(r.releasePage.trim())
    ? r.releasePage.trim().slice(0, 500)
    : undefined;

  let bundle: OtaFeedManifest['bundle'];
  if (r.bundle && typeof r.bundle === 'object' && !Array.isArray(r.bundle)) {
    const b = r.bundle as Record<string, unknown>;
    const url = typeof b.url === 'string' ? b.url.trim() : '';
    const sha256 = typeof b.sha256 === 'string' ? b.sha256.trim().toLowerCase() : '';
    const size = typeof b.size === 'number' && Number.isFinite(b.size) && b.size > 0 ? Math.floor(b.size) : undefined;
    if (url && /^[0-9a-f]{64}$/.test(sha256)) {
      bundle = { url, sha256, ...(size ? { size } : {}) };
    }
  }
  return { version, minShellVersion, ...(notes ? { notes } : {}), ...(releaseDate ? { releaseDate } : {}), ...(releasePage ? { releasePage } : {}), ...(bundle ? { bundle } : {}) };
}

const normalizeHost = (hostname: string) => hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');

const isGithubAssetHost = (host: string) => {
  const h = normalizeHost(host);
  return h === 'github.com' || h.endsWith('.githubusercontent.com');
};

export function isLoopbackHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  return h === 'localhost'
    || h.endsWith('.localhost')
    || h === '::1'
    || h === '::'
    || h === '0.0.0.0'
    || /^127\./.test(h)
    || /^::ffff:(?:7f[0-9a-f]{2}:|127\.)/i.test(h);
}

// Validate a feed or bundle download URL:
//   - Always requires http(s)://
//   - Default GitHub feed allows ONLY https:// on GitHub hosts (both feed & bundle, no loopback)
//   - Custom feed allows https:// (or http:// ONLY on the custom feed's own origin),
//     and blocks loopback targets unless the custom feed itself is explicitly on loopback.
export function validateDownloadUrl(rawUrl: string, opts: { customFeedUrl?: string; isBundle?: boolean } = {}): URL {
  let u: URL;
  try { u = new URL(rawUrl); } catch { throw new Error('下载地址无效'); }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('只支持 http(s) 更新地址');
  let customUrl: URL | null = null;
  if (opts.customFeedUrl) {
    try { customUrl = new URL(opts.customFeedUrl); } catch { customUrl = null; }
  }
  const customOrigin = customUrl?.origin ?? null;
  const customIsLoopback = !!customUrl && isLoopbackHost(customUrl.hostname);

  if (u.protocol === 'http:') {
    if (!customOrigin || u.origin !== customOrigin) {
      throw new Error('仅自定义更新源本身允许使用 http 协议，其他跳转必须使用 https');
    }
    return u;
  }
  // https://
  if (isLoopbackHost(u.hostname) && !customIsLoopback) {
    throw new Error('拒绝访问本机回环地址');
  }
  if (!customOrigin && !isGithubAssetHost(u.hostname)) {
    throw new Error(`不受信任的更新下载地址：${u.hostname}`);
  }
  return u;
}
