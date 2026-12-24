import { app } from 'electron';
import { join, resolve } from 'node:path';

// Where things are:
//   1. When booted from a verified OTA bundle (`AGENTCHAT_BUNDLE_DIR`), every
//      app script and static asset comes from that versioned bundle folder.
//   2. Otherwise, packaged builds read from the installer's resources folder
//      and dev runs read directly from the workspace repository.

const bundleDir = process.env.AGENTCHAT_BUNDLE_DIR || '';
const root = resolve(__dirname, '../../..');           // apps/desktop/build -> repo root
const res = (packaged: string, dev: string) =>
  bundleDir ? join(bundleDir, packaged)
    : app.isPackaged ? join(process.resourcesPath, packaged)
    : join(root, dev);
const code = (name: string) => (bundleDir ? join(bundleDir, name) : join(__dirname, name));

export const paths = {
  bundleDir,
  serverScript: code('server.mjs'),
  nodeScript: code('node.mjs'),
  preload: code('preload.cjs'),
  joinPage: code('join.html'),
  icon: code('icon.png'),
  web: res('web', 'apps/web/dist'),
  themes: res('themes', 'apps/web/themes'),
  builtin: res('builtin', 'apps/server/builtin'),
  data: () => app.getPath('userData'),
};
