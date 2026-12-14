import { app } from 'electron';
import { existsSync } from 'node:fs';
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
  // The Claude Agent SDK's own CLI. The bundled SDK cannot find it next to itself.
  claudeExe: (() => {
    const p = res('bin/claude.exe', 'node_modules/@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe');
    return existsSync(p) ? p : undefined;
  })(),
  data: () => app.getPath('userData'),
};
