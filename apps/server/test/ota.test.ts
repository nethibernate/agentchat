import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import {
  activateBundle, bundleDirOf, compareSemver, markBundleBrokenAndRollback,
  markBundleHealthy, parseFeedManifest, readActiveState, REQUIRED_BUNDLE_FILES,
  selectBootBundle, sha256Hex, SHELL_VERSION, stageVerifiedBundle,
  unzipBundleBounded, validateDownloadUrl,
} from '../../desktop/src/ota-core.ts';

const mkTmp = () => mkdtempSync(join(tmpdir(), 'agentchat-ota-'));

function makeValidBundleZip(version: string, minShellVersion = SHELL_VERSION, extra: Record<string, string> = {}): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const rel of REQUIRED_BUNDLE_FILES) {
    entries[rel] = strToU8(rel === 'manifest.json'
      ? JSON.stringify({ version, minShellVersion, builtAt: new Date().toISOString() })
      : `/* ${rel} v${version} */`);
  }
  for (const [k, v] of Object.entries(extra)) entries[k] = strToU8(v);
  return zipSync(entries);
}

test('compareSemver orders numeric segments and prereleases accurately', () => {
  assert.ok(compareSemver('0.3.1', '0.3.0') > 0);
  assert.ok(compareSemver('0.10.0', '0.3.9') > 0);
  assert.ok(compareSemver('1.0.0', '0.99.99') > 0);
  assert.ok(compareSemver('0.3.0', '0.3.0-beta.1') > 0);
  assert.ok(compareSemver('0.3.0-beta.2', '0.3.0-beta.1') > 0);
  assert.equal(compareSemver('v0.3.0', '0.3.0'), 0);
  assert.ok(compareSemver('0.2.6', '0.3.0') < 0);
});

test('stageVerifiedBundle verifies SHA-256, rejects tampered/incomplete/traversal zips, and extracts cleanly', () => {
  const dir = mkTmp();
  const zip = makeValidBundleZip('0.3.1');
  const hash = sha256Hex(zip);

  // 1. Wrong SHA-256 must be rejected before extraction.
  assert.throws(() => stageVerifiedBundle({
    zipBytes: zip,
    expectedSha256: '0'.repeat(64),
    expectedVersion: '0.3.1',
    shellVersion: SHELL_VERSION,
    updatesDir: dir,
  }), /SHA-256/);

  // 2. Path traversal inside zip must be rejected.
  const evilZip = zipSync({ '../escape.txt': strToU8('pwned') });
  assert.throws(() => unzipBundleBounded(evilZip), /不安全路径/);

  // 3. Incompatible minShellVersion must be rejected.
  const futureZip = makeValidBundleZip('0.4.0', SHELL_VERSION + 1);
  assert.throws(() => stageVerifiedBundle({
    zipBytes: futureZip,
    expectedSha256: sha256Hex(futureZip),
    expectedVersion: '0.4.0',
    shellVersion: SHELL_VERSION,
    updatesDir: dir,
  }), /不完整或与当前外壳版本不兼容/);

  // 4. Valid bundle extracts atomically into bundles/<version>/.
  const staged = stageVerifiedBundle({
    zipBytes: zip,
    expectedSha256: hash,
    expectedVersion: '0.3.1',
    shellVersion: SHELL_VERSION,
    updatesDir: dir,
  });
  assert.equal(staged.manifest.version, '0.3.1');
  assert.equal(staged.dir, bundleDirOf(dir, '0.3.1'));
  assert.ok(existsSync(join(staged.dir, 'main.cjs')));
  assert.ok(existsSync(join(staged.dir, 'web', 'index.html')));
});

test('selectBootBundle handles activation, healthy confirmation, crash-loop rollback, and newer installer override', () => {
  const dir = mkTmp();
  const z31 = makeValidBundleZip('0.3.1');
  const z32 = makeValidBundleZip('0.3.2');
  stageVerifiedBundle({ zipBytes: z31, expectedSha256: sha256Hex(z31), expectedVersion: '0.3.1', shellVersion: SHELL_VERSION, updatesDir: dir });
  stageVerifiedBundle({ zipBytes: z32, expectedSha256: sha256Hex(z32), expectedVersion: '0.3.2', shellVersion: SHELL_VERSION, updatesDir: dir });

  // Initially no active OTA → boots bundled copy.
  assert.deepEqual(selectBootBundle(dir, '0.3.0', SHELL_VERSION), { mode: 'bundled' });

  // Activate 0.3.1 → first boot increments bootAttempts to 1, then markBundleHealthy confirms it.
  activateBundle(dir, '0.3.1', null);
  const b1 = selectBootBundle(dir, '0.3.0', SHELL_VERSION);
  assert.equal(b1.mode, 'bundle');
  assert.equal(b1.version, '0.3.1');
  assert.equal(readActiveState(dir).bootAttempts, 1);
  assert.equal(readActiveState(dir).healthy, false);

  markBundleHealthy(dir, '0.3.1');
  assert.equal(readActiveState(dir).healthy, true);
  assert.equal(readActiveState(dir).bootAttempts, 0);

  // `extraKeep` prevents the 5s startup health timer from pruning a newly staged update (0.3.2)
  // while older unreferenced bundles (0.3.0) are cleaned up.
  const z30 = makeValidBundleZip('0.3.0');
  const z32b = makeValidBundleZip('0.3.2');
  stageVerifiedBundle({ zipBytes: z30, expectedSha256: sha256Hex(z30), expectedVersion: '0.3.0', shellVersion: SHELL_VERSION, updatesDir: dir });
  stageVerifiedBundle({ zipBytes: z32b, expectedSha256: sha256Hex(z32b), expectedVersion: '0.3.2', shellVersion: SHELL_VERSION, updatesDir: dir });
  markBundleHealthy(dir, '0.3.1', ['0.3.2']);
  assert.ok(existsSync(bundleDirOf(dir, '0.3.2')), 'newly staged update must not be pruned by 5s health timer');
  assert.equal(existsSync(bundleDirOf(dir, '0.3.0')), false, 'stale unreferenced bundle should be pruned');

  // Activate 0.3.2 (previous = 0.3.1), simulate 2 startup crashes without markBundleHealthy → auto-rollback to 0.3.1!
  activateBundle(dir, '0.3.2', '0.3.1');
  assert.equal(selectBootBundle(dir, '0.3.0', SHELL_VERSION).mode, 'bundle'); // attempt 1
  assert.equal(selectBootBundle(dir, '0.3.0', SHELL_VERSION).mode, 'bundle'); // attempt 2
  const rolled = selectBootBundle(dir, '0.3.0', SHELL_VERSION);
  assert.equal(rolled.mode, 'bundle');
  assert.equal(rolled.version, '0.3.1');
  assert.equal(rolled.rolledBackFrom, '0.3.2');
  assert.ok(readActiveState(dir).broken.includes('0.3.2'));

  // Synchronous require() crash on 0.3.1 falls all the way back to bundled copy.
  const synced = markBundleBrokenAndRollback(dir, '0.3.1', '0.3.0', SHELL_VERSION);
  assert.equal(synced.mode, 'bundled');
  assert.equal(synced.rolledBackFrom, '0.3.1');

  // If user later installs a newer full installer (0.3.5), older active OTA (0.3.1) is automatically retired.
  activateBundle(dir, '0.3.1', null);
  markBundleHealthy(dir, '0.3.1');
  const newerInstaller = selectBootBundle(dir, '0.3.5', SHELL_VERSION);
  assert.equal(newerInstaller.mode, 'bundled');
  assert.equal(readActiveState(dir).active, null);
});

test('validateDownloadUrl & parseFeedManifest enforce strict protocol, host, and schema boundaries', () => {
  // Default GitHub feed allows GitHub HTTPS hosts and rejects arbitrary hosts / loopback / http.
  assert.equal(
    validateDownloadUrl('https://github.com/nethibernate/agentchat/releases/download/v0.3.1/agentchat-bundle-0.3.1.zip', { isBundle: true }).hostname,
    'github.com',
  );
  assert.equal(
    validateDownloadUrl('https://objects.githubusercontent.com/some/asset.zip', { isBundle: true }).hostname,
    'objects.githubusercontent.com',
  );
  assert.throws(() => validateDownloadUrl('https://evil.example/bundle.zip', { isBundle: true }), /不受信任/);
  assert.throws(() => validateDownloadUrl('https://evil.example/latest.json', { isBundle: false }), /不受信任/);
  assert.throws(() => validateDownloadUrl('https://127.0.0.1:8787/bundle.zip', { isBundle: true }), /回环/);
  assert.throws(() => validateDownloadUrl('https://[::ffff:127.0.0.1]:8443/secret', { customFeedUrl: 'https://ota.company.com/latest.json' }), /回环/);
  assert.throws(() => validateDownloadUrl('https://sub.localhost:8443/secret', { customFeedUrl: 'https://ota.company.com/latest.json' }), /回环/);
  assert.throws(() => validateDownloadUrl('https://localhost.:8443/secret', { customFeedUrl: 'https://ota.company.com/latest.json' }), /回环/);
  assert.throws(() => validateDownloadUrl('https://[::]:8443/secret', { customFeedUrl: 'https://ota.company.com/latest.json' }), /回环/);
  assert.throws(() => validateDownloadUrl('http://github.com/a.zip', { isBundle: true }), /http/);
  assert.throws(() => validateDownloadUrl('file:///C:/Windows/win.ini'), /http\(s\)/);

  // Explicit custom LAN HTTP feed allows HTTP ONLY on that exact origin, supports relative bundle resolution, and rejects HTTP redirects elsewhere.
  const lanFeed = 'http://192.168.1.10:8080/ota/latest.json';
  assert.equal(validateDownloadUrl(new URL('./agentchat-bundle-0.3.1.zip', lanFeed).href, { customFeedUrl: lanFeed, isBundle: true }).href, 'http://192.168.1.10:8080/ota/agentchat-bundle-0.3.1.zip');
  assert.equal(validateDownloadUrl('http://192.168.1.10:8080/ota/agentchat-bundle-0.3.1.zip', { customFeedUrl: lanFeed, isBundle: true }).hostname, '192.168.1.10');
  assert.throws(() => validateDownloadUrl('http://127.0.0.1:8787/api/setup', { customFeedUrl: lanFeed, isBundle: true }), /仅自定义更新源本身/);

  // Non-loopback custom HTTPS feed must still block redirects to loopback HTTPS services.
  const corpFeed = 'https://ota.company.com/latest.json';
  assert.equal(validateDownloadUrl('https://cdn.company.com/agentchat-bundle-0.3.1.zip', { customFeedUrl: corpFeed, isBundle: true }).hostname, 'cdn.company.com');
  assert.throws(() => validateDownloadUrl('https://127.0.0.1:8443/secret', { customFeedUrl: corpFeed, isBundle: true }), /回环/);
  assert.throws(() => validateDownloadUrl('https://localhost:8443/secret', { customFeedUrl: corpFeed, isBundle: true }), /回环/);

  // parseFeedManifest validates version, sha256, and strips non-https releasePage.
  const parsed = parseFeedManifest({
    version: 'v0.3.1',
    minShellVersion: 1,
    notes: '- 优化体验',
    releasePage: 'javascript:alert(1)',
    bundle: { url: 'https://github.com/nethibernate/agentchat/releases/download/v0.3.1/a.zip', sha256: 'a'.repeat(64), size: 2048 },
  });
  assert.equal(parsed.version, '0.3.1');
  assert.equal(parsed.releasePage, undefined);
  assert.equal(parsed.bundle?.size, 2048);

  // Corrupt active.json does not break boot selection.
  const dir = mkTmp();
  writeFileSync(join(dir, 'active.json'), '{not-json');
  assert.deepEqual(selectBootBundle(dir, '0.3.0', SHELL_VERSION), { mode: 'bundled' });
});
