import { app } from 'electron';
import { accessSync, constants, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The Windows portable build (a zip: unpack and run) keeps its database,
// settings and nodes in a "data" folder beside AgentChat.exe, so the folder
// can be moved or deleted as a whole. The installer leaves an uninstaller next
// to the exe; the zip has none, and that is how the two are told apart.
//
// On macOS the portable zip holds the .app itself. Its data stays in
// ~/Library/Application Support: an app opened from a download may run from a
// random read-only copy (App Translocation), so "beside the app" is not stable.

export let portable = false;

export function usePortableData() {
  if (process.platform !== 'win32' || !app.isPackaged) return;
  const dir = dirname(process.execPath);
  if (existsSync(join(dir, 'Uninstall AgentChat.exe'))) return;   // NSIS names it after productName
  const data = join(dir, 'data');
  try {
    mkdirSync(data, { recursive: true });
    accessSync(data, constants.W_OK);
  } catch {
    // Unpacked somewhere read-only (say, Program Files): use the usual place.
    return;
  }
  app.setPath('userData', data);
  portable = true;
}
