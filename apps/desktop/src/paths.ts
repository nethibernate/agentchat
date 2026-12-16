import { app } from 'electron';
import { join, resolve } from 'node:path';

// Where things are: next to the repository while developing, in the
// installer's resources folder once packaged.

const root = resolve(__dirname, '../../..');           // apps/desktop/build -> repo root
const res = (packaged: string, dev: string) => (app.isPackaged ? join(process.resourcesPath, packaged) : join(root, dev));

export const paths = {
  serverScript: join(__dirname, 'server.mjs'),
  nodeScript: join(__dirname, 'node.mjs'),
  preload: join(__dirname, 'preload.cjs'),
  joinPage: join(__dirname, 'join.html'),
  icon: join(__dirname, 'icon.png'),
  web: res('web', 'apps/web/dist'),
  themes: res('themes', 'apps/web/themes'),
  builtin: res('builtin', 'apps/server/builtin'),
  data: () => app.getPath('userData'),
};
