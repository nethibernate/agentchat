import { join } from 'node:path';
import { app, net, shell } from 'electron';
import type { UpdateStatus } from '@agentchat/shared';
import { readJson, writeJson } from './config.ts';
import {
  activateBundle, bundleDirOf, compareSemver, DEFAULT_FEED_URL,
  markBundleHealthy, MAX_BUNDLE_ZIP_BYTES, MAX_FEED_BYTES,
  parseFeedManifest, readActiveState, SHELL_VERSION, stageVerifiedBundle,
  validateBundleDir, validateDownloadUrl, type OtaFeedManifest,
} from './ota-core.ts';
import { paths } from './paths.ts';
import { portable } from './portable.ts';

// Desktop incremental OTA updater:
//   - Polls `latest.json` (GitHub Releases or a user-configured mirror/LAN URL)
//   - Silently downloads and SHA-256 verifies the ~2 MB cross-platform bundle zip
//   - Extracts safely into `userData/updates/bundles/<version>/`
//   - Switches `active.json` and relaunches cleanly when the user clicks reload
//     (or activates automatically on normal app exit)

const DEFAULT_RELEASES_PAGE = 'https://github.com/nethibernate/agentchat/releases';
const INITIAL_CHECK_DELAY_MS = 15_000;
const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
const HEALTHY_DELAY_MS = 5_000;
const MAX_REDIRECTS = 5;

interface UpdaterConfig {
  feedUrl?: string;
  autoDownload?: boolean;
  skippedVersion?: string;
}

const configFile = () => join(paths.data(), 'updater.json');
const updatesDir = () => join(paths.data(), 'updates');

function readConfig(): Required<Pick<UpdaterConfig, 'feedUrl' | 'autoDownload'>> & { skippedVersion?: string } {
  const raw = readJson<UpdaterConfig>(configFile(), {});
  return {
    feedUrl: typeof raw.feedUrl === 'string' ? raw.feedUrl.trim() : '',
    autoDownload: raw.autoDownload !== false,
    ...(typeof raw.skippedVersion === 'string' ? { skippedVersion: raw.skippedVersion } : {}),
  };
}

function saveConfig(patch: Partial<UpdaterConfig>) {
  const cur = readJson<UpdaterConfig>(configFile(), {});
  const next: UpdaterConfig = { ...cur, ...patch };
  if (!next.feedUrl) delete next.feedUrl;
  if (!next.skippedVersion) delete next.skippedVersion;
  writeJson(configFile(), next);
}

// Fetch bytes with strict per-hop URL validation, manual redirect following
// (max 5 hops, zero cookies sent), timeout, cancellation, and size capping.
async function safeFetchBytes(
  initialUrl: string,
  opts: {
    customFeedUrl?: string;
    isBundle?: boolean;
    maxBytes: number;
    timeoutMs: number;
    signal?: AbortSignal;
    onProgress?: (loaded: number, total?: number) => void;
  },
): Promise<Uint8Array> {
  let currentUrl = validateDownloadUrl(initialUrl, { customFeedUrl: opts.customFeedUrl, isBundle: opts.isBundle }).href;
  const timeoutCtrl = new AbortController();
  const timer = setTimeout(() => timeoutCtrl.abort(new Error('下载超时，请检查网络或配置镜像地址')), opts.timeoutMs);
  const onAbort = () => timeoutCtrl.abort(opts.signal?.reason ?? new Error('已取消'));
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    let res: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const r = await net.fetch(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        cache: 'no-store',
        credentials: 'omit',
        bypassCustomProtocolHandlers: true,
        signal: timeoutCtrl.signal,
      });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location');
        if (!loc) throw new Error(`服务器返回了无效重定向（HTTP ${r.status}）`);
        if (hop === MAX_REDIRECTS) throw new Error('重定向次数过多');
        const nextUrl = new URL(loc, currentUrl).href;
        currentUrl = validateDownloadUrl(nextUrl, { customFeedUrl: opts.customFeedUrl, isBundle: opts.isBundle }).href;
        continue;
      }
      res = r;
      break;
    }
    if (!res) throw new Error('未收到服务器响应');
    if (!res.ok) throw new Error(`服务器返回 HTTP ${res.status}`);

    const lenHeader = Number(res.headers.get('content-length') ?? 0);
    const total = Number.isFinite(lenHeader) && lenHeader > 0 ? lenHeader : undefined;
    if (total && total > opts.maxBytes) {
      throw new Error(`文件体积超过上限（${Math.round(opts.maxBytes / 1024 / 1024)} MB）`);
    }

    if (!res.body) {
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > opts.maxBytes) throw new Error('文件体积超过上限');
      opts.onProgress?.(buf.length, buf.length);
      return buf;
    }

    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    let lastEmit = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;
      loaded += value.length;
      if (loaded > opts.maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`文件体积超过上限（${Math.round(opts.maxBytes / 1024 / 1024)} MB）`);
      }
      chunks.push(value);
      const now = Date.now();
      if (opts.onProgress && (now - lastEmit >= 120 || (total && loaded >= total))) {
        lastEmit = now;
        opts.onProgress(loaded, total);
      }
    }
    const out = new Uint8Array(loaded);
    let off = 0;
    for (const c of chunks) { out.set(c, off); off += c.length; }
    opts.onProgress?.(loaded, total ?? loaded);
    return out;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

export class DesktopUpdater {
  private currentVersion = process.env.AGENTCHAT_DESKTOP_VERSION ?? '0.0.0';
  private bundledVersion = process.env.AGENTCHAT_BUNDLED_VERSION ?? this.currentVersion;
  private shellVersion = Number(process.env.AGENTCHAT_SHELL_VERSION || SHELL_VERSION) || SHELL_VERSION;
  private usingOta = !!paths.bundleDir;
  private supported = app.isPackaged || process.env.AGENTCHAT_ENABLE_OTA_DEV === '1';

  private statusState: UpdateStatus;
  private lastFeed: OtaFeedManifest | null = null;
  private readyBackup: UpdateStatus | null = null;
  private downloadCtrl: AbortController | null = null;
  private listeners = new Set<(s: UpdateStatus) => void>();
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private periodicTimer: ReturnType<typeof setInterval> | null = null;
  private healthyTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    const cfg = readConfig();
    const rolledBackFrom = process.env.AGENTCHAT_ROLLED_BACK_FROM || undefined;
    this.statusState = {
      supported: this.supported,
      currentVersion: this.currentVersion,
      bundledVersion: this.bundledVersion,
      shellVersion: this.shellVersion,
      usingOta: this.usingOta,
      portable,
      phase: 'idle',
      ...(rolledBackFrom ? { rolledBackFrom } : {}),
      feedUrl: cfg.feedUrl,
      defaultFeedUrl: DEFAULT_FEED_URL,
      autoDownload: cfg.autoDownload,
    };
  }

  status(): UpdateStatus {
    return { ...this.statusState };
  }

  onChange(fn: (s: UpdateStatus) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(patch: Partial<UpdateStatus>) {
    this.statusState = { ...this.statusState, ...patch };
    const snap = this.status();
    for (const fn of this.listeners) {
      try { fn(snap); } catch { /* ignore listener errors */ }
    }
  }

  start() {
    if (!this.supported) return;
    // Mark current OTA bundle healthy after surviving 5 seconds of startup.
    // Preserve any newly downloaded/staged version so early manual checks aren't pruned.
    this.healthyTimer = setTimeout(() => {
      this.healthyTimer = null;
      try {
        const extra = [this.statusState.availableVersion, this.readyBackup?.availableVersion, this.lastFeed?.version].filter((x): x is string => !!x);
        markBundleHealthy(updatesDir(), this.currentVersion, extra);
      } catch { /* ignore */ }
    }, HEALTHY_DELAY_MS);
    this.healthyTimer.unref?.();

    // Background silent checks: 15s after launch, then every 4 hours.
    this.initialTimer = setTimeout(() => {
      this.initialTimer = null;
      void this.check(false);
    }, INITIAL_CHECK_DELAY_MS);
    this.initialTimer.unref?.();

    this.periodicTimer = setInterval(() => {
      void this.check(false);
    }, CHECK_INTERVAL_MS);
    this.periodicTimer.unref?.();
  }

  stop() {
    if (this.initialTimer) { clearTimeout(this.initialTimer); this.initialTimer = null; }
    if (this.periodicTimer) { clearInterval(this.periodicTimer); this.periodicTimer = null; }
    if (this.healthyTimer) { clearTimeout(this.healthyTimer); this.healthyTimer = null; }
    this.downloadCtrl?.abort();
    this.downloadCtrl = null;
  }

  // If a verified OTA update is ready when the user quits normally, queue it
  // in active.json so the next launch automatically boots the new version.
  prepareQuitActivation() {
    if (!this.supported || this.statusState.phase !== 'ready' || !this.statusState.availableVersion) return;
    const ver = this.statusState.availableVersion;
    if (!validateBundleDir(bundleDirOf(updatesDir(), ver), ver, this.shellVersion)) return;
    try {
      activateBundle(updatesDir(), ver, this.usingOta ? this.currentVersion : null);
    } catch { /* ignore on quit */ }
  }

  async check(manual = true): Promise<UpdateStatus> {
    if (!this.supported) {
      if (manual) this.emit({ phase: 'up-to-date', checkedAt: Date.now(), error: undefined });
      return this.status();
    }
    if (this.statusState.phase === 'checking' || this.statusState.phase === 'downloading') {
      return this.status();
    }
    const cfg = readConfig();
    const feedUrl = cfg.feedUrl || DEFAULT_FEED_URL;
    const customFeedUrl = cfg.feedUrl || undefined;
    // Remember any already verified & staged update so a background check that
    // encounters transient network failure never wipes the user's ready state.
    const prevReady = this.statusState.phase === 'ready'
      && this.statusState.availableVersion
      && validateBundleDir(bundleDirOf(updatesDir(), this.statusState.availableVersion), this.statusState.availableVersion, this.shellVersion)
      ? { ...this.statusState }
      : null;

    if (!prevReady || manual) {
      this.emit({
        phase: 'checking',
        error: undefined,
        feedUrl: cfg.feedUrl,
        autoDownload: cfg.autoDownload,
      });
    }

    try {
      const bytes = await safeFetchBytes(feedUrl, {
        customFeedUrl,
        isBundle: false,
        maxBytes: MAX_FEED_BYTES,
        timeoutMs: 15_000,
      });
      const text = new TextDecoder('utf-8').decode(bytes);
      let raw: unknown;
      try { raw = JSON.parse(text); } catch { throw new Error('更新清单不是有效的 JSON'); }
      const feed = parseFeedManifest(raw);
      const checkedAt = Date.now();
      this.lastFeed = feed;

      if (compareSemver(feed.version, this.currentVersion) <= 0) {
        this.emit({
          phase: 'up-to-date',
          checkedAt,
          availableVersion: undefined,
          notes: undefined,
          releaseDate: undefined,
          releasePage: feed.releasePage,
          progress: undefined,
          downloadedBytes: undefined,
          totalBytes: undefined,
          error: undefined,
        });
        return this.status();
      }

      // Respect "skip this version" on automatic background checks.
      if (!manual && cfg.skippedVersion === feed.version) {
        this.emit(prevReady ? { ...prevReady, checkedAt } : { phase: 'idle', checkedAt, error: undefined });
        return this.status();
      }

      // Never auto-loop on a version that previously crashed on this machine.
      const activeSt = readActiveState(updatesDir());
      if (activeSt.broken.includes(feed.version)) {
        if (!manual) {
          this.emit(prevReady ? { ...prevReady, checkedAt } : { phase: 'idle', checkedAt, error: undefined });
          return this.status();
        }
        this.emit({
          phase: 'error',
          checkedAt,
          availableVersion: feed.version,
          notes: feed.notes,
          releaseDate: feed.releaseDate,
          releasePage: feed.releasePage,
          error: `v${feed.version} 此前在本机启动失败并已自动回退，建议等待下一个修复版本或下载完整安装包。`,
        });
        return this.status();
      }

      // Shell incompatible or feed does not carry an OTA bundle → direct to full installer.
      if (feed.minShellVersion > this.shellVersion || !feed.bundle) {
        this.emit({
          phase: 'shell-required',
          checkedAt,
          availableVersion: feed.version,
          notes: feed.notes,
          releaseDate: feed.releaseDate,
          releasePage: feed.releasePage ?? DEFAULT_RELEASES_PAGE,
          progress: undefined,
          error: undefined,
        });
        return this.status();
      }

      // Already downloaded and verified on disk? Ready immediately!
      const already = validateBundleDir(bundleDirOf(updatesDir(), feed.version), feed.version, this.shellVersion);
      if (already) {
        this.emit({
          phase: 'ready',
          checkedAt,
          availableVersion: feed.version,
          notes: feed.notes,
          releaseDate: feed.releaseDate,
          releasePage: feed.releasePage,
          progress: 100,
          totalBytes: feed.bundle.size,
          downloadedBytes: feed.bundle.size,
          error: undefined,
        });
        this.readyBackup = this.status();
        return this.status();
      }

      this.emit({
        phase: 'available',
        checkedAt,
        availableVersion: feed.version,
        notes: feed.notes,
        releaseDate: feed.releaseDate,
        releasePage: feed.releasePage,
        totalBytes: feed.bundle.size,
        downloadedBytes: 0,
        progress: 0,
        error: undefined,
      });

      if (cfg.autoDownload) {
        void this.download(!manual);
      }
      return this.status();
    } catch (e) {
      const msg = (e as Error)?.message || '检查更新失败';
      // Silent background failures do not nag or wipe an already-verified ready bundle.
      if (!manual) {
        this.emit(prevReady ? { ...prevReady, checkedAt: Date.now() } : { phase: 'idle', checkedAt: Date.now() });
      } else {
        this.emit({ phase: 'error', checkedAt: Date.now(), error: msg });
      }
      return this.status();
    }
  }

  async download(silent = false): Promise<UpdateStatus> {
    if (!this.supported) return this.status();
    const feed = this.lastFeed;
    if (!feed?.bundle || feed.minShellVersion > this.shellVersion) {
      return this.check(true);
    }
    if (this.statusState.phase === 'downloading' || this.statusState.phase === 'ready') {
      return this.status();
    }
    const cfg = readConfig();
    const ctrl = new AbortController();
    this.downloadCtrl = ctrl;
    this.emit({
      phase: 'downloading',
      availableVersion: feed.version,
      notes: feed.notes,
      releaseDate: feed.releaseDate,
      releasePage: feed.releasePage,
      progress: 0,
      downloadedBytes: 0,
      totalBytes: feed.bundle.size,
      error: undefined,
    });

    try {
      const bytes = await safeFetchBytes(feed.bundle.url, {
        customFeedUrl: cfg.feedUrl || undefined,
        isBundle: true,
        maxBytes: MAX_BUNDLE_ZIP_BYTES,
        timeoutMs: 120_000,
        signal: ctrl.signal,
        onProgress: (loaded, total) => {
          const denom = total ?? feed.bundle?.size;
          const pct = denom && denom > 0 ? Math.min(99, Math.round((loaded / denom) * 100)) : 0;
          this.emit({
            downloadedBytes: loaded,
            ...(denom ? { totalBytes: denom } : {}),
            progress: pct,
          });
        },
      });
      if (ctrl.signal.aborted) {
        this.emit({ phase: 'available', progress: 0, downloadedBytes: 0 });
        return this.status();
      }
      stageVerifiedBundle({
        zipBytes: bytes,
        expectedSha256: feed.bundle.sha256,
        expectedVersion: feed.version,
        shellVersion: this.shellVersion,
        updatesDir: updatesDir(),
      });
      this.emit({
        phase: 'ready',
        progress: 100,
        downloadedBytes: bytes.length,
        totalBytes: bytes.length,
        error: undefined,
      });
      this.readyBackup = this.status();
      return this.status();
    } catch (e) {
      const fallbackReady = this.readyBackup
        && this.readyBackup.availableVersion
        && validateBundleDir(bundleDirOf(updatesDir(), this.readyBackup.availableVersion), this.readyBackup.availableVersion, this.shellVersion)
        ? this.readyBackup
        : null;
      if (ctrl.signal.aborted) {
        this.emit(fallbackReady ? { ...fallbackReady } : { phase: 'available', progress: 0, downloadedBytes: 0, error: undefined });
      } else if (silent && fallbackReady) {
        // Keep previously verified ready bundle surfaced when a silent newer-version
        // download fails mid-flight (e.g. laptop went offline).
        this.emit({ ...fallbackReady, checkedAt: Date.now() });
      } else {
        this.emit({ phase: 'error', error: (e as Error)?.message || '下载更新失败' });
      }
      return this.status();
    } finally {
      if (this.downloadCtrl === ctrl) this.downloadCtrl = null;
    }
  }

  cancel(): UpdateStatus {
    this.downloadCtrl?.abort();
    return this.status();
  }

  skip(version?: string): UpdateStatus {
    const target = (version ?? this.statusState.availableVersion ?? '').trim();
    if (target) saveConfig({ skippedVersion: target });
    if (!target || this.readyBackup?.availableVersion === target) this.readyBackup = null;
    this.downloadCtrl?.abort();
    this.emit({
      phase: 'idle',
      availableVersion: undefined,
      notes: undefined,
      releaseDate: undefined,
      progress: undefined,
      downloadedBytes: undefined,
      totalBytes: undefined,
      error: undefined,
    });
    return this.status();
  }

  setConfig(input: { feedUrl?: string; autoDownload?: boolean }): UpdateStatus {
    const prev = readConfig();
    const patch: Partial<UpdaterConfig> = {};
    let feedChanged = false;
    if (typeof input.feedUrl === 'string') {
      const trimmed = input.feedUrl.trim();
      if (trimmed) {
        if (trimmed.length > 500 || /\s/.test(trimmed)) throw new Error('更新源地址格式不正确');
        let u: URL;
        try { u = new URL(trimmed); } catch { throw new Error('更新源不是有效的 http(s) 地址'); }
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('更新源只支持 http 或 https 协议');
        patch.feedUrl = u.href;
      } else {
        patch.feedUrl = '';
      }
      feedChanged = patch.feedUrl !== prev.feedUrl;
    }
    if (typeof input.autoDownload === 'boolean') {
      patch.autoDownload = input.autoDownload;
    }
    saveConfig(patch);
    const next = readConfig();
    if (feedChanged) {
      // Never reuse a cached manifest or in-flight download from a previous feed source.
      this.downloadCtrl?.abort();
      this.lastFeed = null;
      const resetPhase = ['available', 'downloading', 'error', 'up-to-date', 'shell-required'].includes(this.statusState.phase);
      this.emit({
        feedUrl: next.feedUrl,
        autoDownload: next.autoDownload,
        error: undefined,
        ...(resetPhase ? {
          phase: 'idle',
          availableVersion: undefined,
          notes: undefined,
          releaseDate: undefined,
          releasePage: undefined,
          progress: undefined,
          downloadedBytes: undefined,
          totalBytes: undefined,
        } : {}),
      });
    } else {
      this.emit({ feedUrl: next.feedUrl, autoDownload: next.autoDownload, error: undefined });
    }
    return this.status();
  }

  openReleasePage() {
    const url = this.statusState.releasePage && /^https:\/\//i.test(this.statusState.releasePage)
      ? this.statusState.releasePage
      : DEFAULT_RELEASES_PAGE;
    void shell.openExternal(url);
  }

  async installAndRelaunch(relaunchFn: () => Promise<void> | void): Promise<void> {
    if (!this.supported) throw new Error('开发模式下不支持应用内热更新');
    if (this.statusState.phase !== 'ready' || !this.statusState.availableVersion) {
      throw new Error('更新包尚未就绪');
    }
    const ver = this.statusState.availableVersion;
    const valid = validateBundleDir(bundleDirOf(updatesDir(), ver), ver, this.shellVersion);
    if (!valid) {
      this.emit({ phase: 'error', error: '本地缓存的更新包已失效，请重新检查并下载' });
      throw new Error('本地缓存的更新包已失效，请重新检查并下载');
    }
    activateBundle(updatesDir(), ver, this.usingOta ? this.currentVersion : null);
    saveConfig({ skippedVersion: undefined });
    await relaunchFn();
  }
}
