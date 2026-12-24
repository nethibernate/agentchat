import { createRequire } from 'node:module';
import { join } from 'node:path';
import { app } from 'electron';
import { markBundleBrokenAndRollback, selectBootBundle, SHELL_VERSION } from './ota-core.ts';
import { usePortableData } from './portable.ts';

// Ultra-thin fixed bootloader baked into the Electron installer shell.
// Runs before `main.cjs`:
//   1. Resolves portable data dir (`usePortableData`) first so `userData` is final.
//   2. Selects the latest verified OTA bundle in `userData/updates/bundles/<ver>/`
//      if newer than the installer's built-in copy and compatible with SHELL_VERSION.
//   3. Automatically rolls back if a new OTA bundle fails during startup (never bricks).
//   4. Delegates execution to the selected `main.cjs` with AGENTCHAT_BUNDLE_DIR set.

usePortableData();

const BUNDLED_VERSION = process.env.AGENTCHAT_DESKTOP_VERSION ?? '0.0.0';
process.env.AGENTCHAT_BUNDLED_VERSION = BUNDLED_VERSION;
process.env.AGENTCHAT_SHELL_VERSION = String(SHELL_VERSION);
// Clear any inherited rollback banner from a previous relaunched process.
delete process.env.AGENTCHAT_ROLLED_BACK_FROM;

const loadModule = createRequire(__filename);
const updatesDir = join(app.getPath('userData'), 'updates');
const loadBundled = () => {
  delete process.env.AGENTCHAT_BUNDLE_DIR;
  loadModule(join(__dirname, 'main.cjs'));
};

const relaunchCleanFallback = () => {
  // Relaunch in a fresh process after persisting rollback state so any partial
  // ipcMain.handle registrations made before the crash never collide on fallback.
  app.releaseSingleInstanceLock();
  const cleanArgs = process.argv.slice(1).filter(a => a !== '--hidden' && a !== '--ota-fallback' && !a.startsWith('agentchat://'));
  app.relaunch({ args: [...cleanArgs, '--ota-fallback'] });
  app.exit(0);
};

if (!app.isPackaged || process.env.AGENTCHAT_DISABLE_OTA === '1') {
  loadBundled();
} else {
  const choice = selectBootBundle(updatesDir, BUNDLED_VERSION, SHELL_VERSION);
  if (choice.rolledBackFrom) process.env.AGENTCHAT_ROLLED_BACK_FROM = choice.rolledBackFrom;
  if (choice.mode === 'bundle') {
    process.env.AGENTCHAT_BUNDLE_DIR = choice.dir;
    try {
      loadModule(join(choice.dir, 'main.cjs'));
    } catch (err) {
      console.error(`[ota] failed to boot bundle v${choice.version}, rolling back:`, err);
      markBundleBrokenAndRollback(updatesDir, choice.version, BUNDLED_VERSION, SHELL_VERSION);
      if (!process.argv.includes('--ota-fallback')) {
        relaunchCleanFallback();
      } else {
        process.env.AGENTCHAT_ROLLED_BACK_FROM = choice.version;
        loadBundled();
      }
    }
  } else {
    loadBundled();
  }
}
