import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { paths } from './paths.ts';

// The app's own settings, in its user-data folder: the collaboration spaces
// this person joined (other people's Hubs) and which one was open last.

export interface Space { origin: string; name: string; autoPairOff?: boolean }
export interface Settings { spaces: Space[]; last: string | null }  // last: an origin, null = this computer

const file = () => join(paths.data(), 'spaces.json');

export function readJson<T>(f: string, fallback: T): T {
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) as T : fallback; } catch { return fallback; }
}

// Written whole and then renamed, so a crash never leaves half a file. The
// node file holds a token: only this user may read it (where the OS honours modes).
export function writeJson(f: string, v: unknown) {
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f + '.tmp', JSON.stringify(v, null, 2), { mode: 0o600 });
  renameSync(f + '.tmp', f);
}

export const settings = {
  get: (): Settings => ({ spaces: [], last: null, ...readJson<Partial<Settings>>(file(), {}) }),
  save: (s: Settings) => writeJson(file(), s),
  add(origin: string): Settings {
    const s = settings.get();
    if (!s.spaces.some(x => x.origin === origin)) s.spaces.push({ origin, name: new URL(origin).host });
    s.last = origin;
    settings.save(s);
    return s;
  },
  setAutoPairOff(origin: string, off: boolean): Settings {
    const s = settings.get();
    s.spaces = s.spaces.map(x => (x.origin === origin ? { ...x, autoPairOff: off } : x));
    settings.save(s);
    return s;
  },
  remove(origin: string): Settings {
    const s = settings.get();
    s.spaces = s.spaces.filter(x => x.origin !== origin);
    if (s.last === origin) s.last = null;
    settings.save(s);
    return s;
  },
};

// What the person typed, as a URL: "192.168.1.20:8787" and "chat.example.com"
// mean http(s) on that host. null for anything that is not http(s).
export function hubUrl(raw: string): URL | null {
  const s = raw.trim();
  if (!s) return null;
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u : null;
  } catch { return null; }
}

// Only http(s) Hubs; the origin is all that is kept.
export function hubOrigin(raw: string): string | null {
  return hubUrl(raw)?.origin ?? null;
}
