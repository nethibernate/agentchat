import { FOLDER_COLORS, type FolderColor, type GroupFolder } from '@agentchat/shared';

export const FOLDER_COLOR_LABELS: Record<FolderColor, string> = {
  blue: '海蓝',
  amber: '琥珀',
  green: '松绿',
  purple: '暮紫',
  rose: '玫红',
  teal: '青碧',
};

export const FOLDER_EMOJIS = ['', '👑', '🏰', '⚔️', '🚀', '🔧', '🐛', '📦', '🎨', '🎮', '📁', '⚡'] as const;

function hashName(name: string): number {
  let h = 2166136261;
  for (const ch of name.trim().toLowerCase()) {
    h ^= ch.codePointAt(0) ?? 0;
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function isFolderColor(v: string | null | undefined): v is FolderColor {
  return !!v && (FOLDER_COLORS as readonly string[]).includes(v);
}

// Assign a deterministic distinct color to every folder. Explicit choices are
// respected; folders without a chosen color pick the first unused palette entry
// starting from their name hash so same-prefix siblings (kingrush / kingdomtd)
// naturally get visually distinct colors.
export function assignFolderColors(folders: Pick<GroupFolder, 'id' | 'name' | 'color'>[]): Map<string, FolderColor> {
  const out = new Map<string, FolderColor>();
  const used = new Set<FolderColor>();
  for (const f of folders) {
    if (isFolderColor(f.color)) {
      out.set(f.id, f.color);
      used.add(f.color);
    }
  }
  for (const f of folders) {
    if (out.has(f.id)) continue;
    const start = hashName(f.name || f.id) % FOLDER_COLORS.length;
    let picked: FolderColor = FOLDER_COLORS[start]!;
    if (used.size < FOLDER_COLORS.length) {
      for (let i = 0; i < FOLDER_COLORS.length; i++) {
        const cand = FOLDER_COLORS[(start + i) % FOLDER_COLORS.length]!;
        if (!used.has(cand)) { picked = cand; break; }
      }
    }
    out.set(f.id, picked);
    used.add(picked);
  }
  return out;
}

const isCjk = (ch: string) => /[\u3400-\u9fff\uf900-\ufaff]/u.test(ch);
const isAsciiAlnum = (ch: string) => /^[a-z0-9]$/i.test(ch);

function formatPair(first: string, second: string): string {
  const f = isAsciiAlnum(first) ? first.toUpperCase() : first;
  if (!second) return f;
  const s = isAsciiAlnum(first) && isAsciiAlnum(second) ? second.toLowerCase() : second;
  return f + s;
}

// Compute a concise 2-character badge for each folder (used in collapsed rail mode
// and folder preview). Automatically disambiguates same-prefix folders:
//   - "kingrush" & "kingdomtd"  -> "Kr" & "Kd"
//   - "king-tools"              -> "KT"
//   - "核心功能" & "核心排查"   -> "核功" & "核排"
export function computeFolderCodes(folders: Pick<GroupFolder, 'id' | 'name'>[]): Map<string, string> {
  const raw = new Map<string, string>();
  const charsById = new Map<string, string[]>();

  for (const f of folders) {
    const trimmed = f.name.trim();
    const compact = trimmed.replace(/[\s\-_./]+/gu, '');
    const chars = Array.from(compact || trimmed);
    charsById.set(f.id, chars);
    if (!chars.length) {
      raw.set(f.id, '?');
      continue;
    }
    if (isCjk(chars[0]!)) {
      raw.set(f.id, chars.slice(0, 2).join(''));
    } else {
      const parts = trimmed.split(/[\s\-_./]+|(?=[A-Z])/u).filter(Boolean);
      if (parts.length >= 2) {
        const a = Array.from(parts[0]!)[0] ?? chars[0]!;
        const b = Array.from(parts[1]!)[0] ?? '';
        raw.set(f.id, (a + b).toUpperCase());
      } else {
        raw.set(f.id, formatPair(chars[0]!, chars[1] ?? ''));
      }
    }
  }

  for (let pass = 0; pass < 4; pass++) {
    const byCode = new Map<string, Pick<GroupFolder, 'id' | 'name'>[]>();
    for (const f of folders) {
      const key = (raw.get(f.id) ?? '').toLowerCase();
      byCode.set(key, [...(byCode.get(key) ?? []), f]);
    }
    let changed = false;
    for (const list of byCode.values()) {
      if (list.length < 2) continue;
      const charLists = list.map(f => charsById.get(f.id) ?? []);
      const maxLen = Math.max(...charLists.map(c => c.length));
      const startIdx = pass === 0 ? 0 : 1;
      let found = -1;
      for (let i = startIdx; i < maxLen; i++) {
        const vals = new Set(charLists.map(c => (c[i] ?? '').toLowerCase()));
        if (vals.size > 1) {
          const candidateCodes = new Set(list.map((_f, idx) => {
            const cs = charLists[idx]!;
            const first = cs[0] ?? '?';
            const second = cs[i] ?? cs[cs.length - 1] ?? '';
            return formatPair(first, second).toLowerCase();
          }));
          if (candidateCodes.size > 1) { found = i; break; }
        }
      }
      if (found < 0) continue;
      for (let idx = 0; idx < list.length; idx++) {
        const f = list[idx]!;
        const cs = charLists[idx]!;
        const first = cs[0] ?? '?';
        const second = cs[found] ?? cs[cs.length - 1] ?? '';
        const next = formatPair(first, second);
        if (next !== raw.get(f.id)) {
          raw.set(f.id, next);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return raw;
}
