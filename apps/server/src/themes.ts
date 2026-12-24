import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { strFromU8 } from 'fflate';
import { z } from 'zod';
import { THEME_LAYOUT_VALUES, type ThemeChoice, type ThemeInfo, type ThemeManifest } from '@agentchat/shared';
import { unzipBounded, ZipError } from './zip.ts';

// Themes: folders with theme.json + theme.css (+ fonts and images). No code.
//   builtin    apps/web/themes/<id>/          ship with AgentChat, read-only
//   installed  ~/.agentchat/themes/<id>/       the creator installs these from a .zip
// An installed theme with a built-in theme's id replaces it.
//
// theme.css is checked before it is installed and again every time it is
// served: it may not load anything from elsewhere (no @import, no url() that
// leaves the theme folder), so a theme cannot report what is on screen.

export const BUILTIN_THEMES_DIR = process.env.AGENTCHAT_THEMES_DIR ?? fileURLToPath(new URL('../../web/themes', import.meta.url));

export const THEME_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_ZIP = 4 * 1024 * 1024;
const MAX_UNZIPPED = 16 * 1024 * 1024;
const MAX_FILES = 64;
const MAX_CSS = 512 * 1024;
const ALLOWED_EXT = new Set(['.json', '.css', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.woff2', '.woff', '.ttf', '.otf', '.md', '.txt']);

export const MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

const slot = <T extends readonly [string, ...string[]]>(values: T) => z.enum(values);
const hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, '颜色要写成 #RRGGBB');
const manifestSchema = z.object({
  id: z.string().regex(THEME_ID, 'id 只能用小写字母、数字和 -，最多 40 个字符'),
  name: z.string().trim().min(1).max(40),
  version: z.string().trim().min(1).max(20),
  author: z.string().trim().max(60).default(''),
  description: z.string().trim().max(200).default(''),
  scheme: z.enum(['light', 'dark']).default('light'),
  modes: z.array(z.enum(['light', 'dark'])).min(1).max(2).optional(),
  layout: z.object({
    groupList: slot(THEME_LAYOUT_VALUES.groupList),
    groupHeader: slot(THEME_LAYOUT_VALUES.groupHeader),
    messages: slot(THEME_LAYOUT_VALUES.messages),
    attention: z.array(slot(THEME_LAYOUT_VALUES.attention)).min(1).max(5),
    inspector: slot(THEME_LAYOUT_VALUES.inspector),
    tasks: slot(THEME_LAYOUT_VALUES.tasks),
    statusBar: z.boolean().default(false),
  }),
  options: z.array(z.object({
    id: z.string().regex(/^[a-z][a-z0-9-]{0,19}$/, '选项 id 只能用小写字母、数字和 -'),
    label: z.string().trim().min(1).max(20),
    choices: z.array(z.object({ value: z.string().regex(/^[a-z0-9-]{1,20}$/), label: z.string().trim().min(1).max(20) })).min(2).max(8),
    default: z.string(),
  }).refine(o => o.choices.some(c => c.value === o.default), { message: '选项的默认值必须是其中一个选择' })).max(6).default([]),
  preview: z.string().regex(/^[\w.-]+\.(png|jpe?g|webp|svg)$/).optional(),
  swatch: z.tuple([hex, hex, hex, hex, hex]).optional(),
  swatches: z.object({ light: z.tuple([hex, hex, hex, hex, hex]).optional(), dark: z.tuple([hex, hex, hex, hex, hex]).optional() }).optional(),
});

export function parseManifest(text: string): ThemeManifest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ThemeError('theme.json 不是有效的 JSON'); }
  const r = manifestSchema.safeParse(raw);
  if (!r.success) throw new ThemeError(`theme.json：${r.error.issues.map(i => `${i.path.join('.') || '(根)'} ${i.message}`).join('；')}`);
  const m = r.data;
  // The theme's own mode is always one it has colors for.
  const modes = [...new Set([m.scheme, ...(m.modes ?? [])])].sort((a, b) => (a === m.scheme ? -1 : b === m.scheme ? 1 : 0));
  return { ...m, modes } as ThemeManifest;
}

export class ThemeError extends Error {}

// What theme.css may not contain. Each hit names the line.
const CSS_RULES: { re: RegExp; why: string }[] = [
  { re: /@import\b/i, why: '不能用 @import 加载其他样式' },
  { re: /\bexpression\s*\(/i, why: '不能用 expression()' },
  { re: /\bbehavior\s*:/i, why: '不能用 behavior' },
  { re: /-moz-binding/i, why: '不能用 -moz-binding' },
  { re: /\bjavascript\s*:/i, why: '不能包含 javascript:' },
  { re: /@namespace\b/i, why: '不能用 @namespace' },
];

// url(...) may only name a file inside the theme folder (or be a data: image).
function checkUrl(u: string): string | null {
  const v = u.trim().replace(/^['"]|['"]$/g, '').trim();
  if (/^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(v)) return null;
  if (/^data:font\//i.test(v)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//')) return `url(${v}) 指向外部，主题只能用自己目录里的文件`;
  if (v.startsWith('/') || v.startsWith('\\')) return `url(${v}) 不能用绝对路径，写主题目录里的相对路径`;
  if (v.split(/[\\/]/).includes('..')) return `url(${v}) 不能用 ..`;
  if (v.includes('\\')) return `url(${v}) 不能包含反斜杠`;
  return null;
}

export function checkCss(css: string): string[] {
  const problems: string[] = [];
  const add = (msg: string) => { if (!problems.includes(msg)) problems.push(msg); };
  if (css.length > MAX_CSS) add(`theme.css 太大（最多 ${MAX_CSS / 1024} KB）`);
  // Comments are checked like everything else: a "/*" inside a string would
  // otherwise let a comment-stripper hide live CSS. Keep URLs out of comments.
  css.split('\n').forEach((line, i) => {
    for (const r of CSS_RULES) if (r.re.test(line)) add(`第 ${i + 1} 行：${r.why}`);
    // CSS escapes (\75 rl, \69mport …) could hide a forbidden word; themes have no reason to escape letters.
    if (/\\[0-9a-f]{1,6}|\\[a-z]/i.test(line.replace(/content\s*:\s*(['"])(?:\\.|(?!\1).)*\1/gi, ''))) {
      add(`第 ${i + 1} 行：不能用反斜杠转义（content 里的除外）`);
    }
    // A string that names a URL outside url(), e.g. image-set("https://…") or a custom property holding one.
    if (/(['"])\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(line.replace(/url\s*\([^)]*\)/gi, ''))) {
      add(`第 ${i + 1} 行：不能引用外部地址`);
    }
  });
  // url(...) over the whole text: it may span lines.
  for (const m of css.matchAll(/url\s*\(([^)]*)\)/gi)) {
    const why = checkUrl(m[1]!);
    if (why) add(`第 ${css.slice(0, m.index!).split('\n').length} 行：${why}`);
  }
  return problems;
}

type Found = { info: ThemeInfo; dir: string };

export class ThemeLibrary {
  constructor(
    private builtinDir = BUILTIN_THEMES_DIR,
    private installDir = join(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'), 'themes'),
  ) {}

  private scan(root: string, source: ThemeInfo['source']): Found[] {
    if (!existsSync(root)) return [];
    const out: Found[] = [];
    for (const id of readdirSync(root)) {
      const dir = join(root, id);
      try {
        if (!THEME_ID.test(id) || !statSync(dir).isDirectory()) continue;
        const m = parseManifest(readFileSync(join(dir, 'theme.json'), 'utf8'));
        if (m.id !== id) continue;
        out.push({ info: { ...m, source }, dir });
      } catch { /* a broken theme is left out of the list */ }
    }
    return out;
  }

  private all(): Map<string, Found> {
    const map = new Map<string, Found>();
    for (const f of this.scan(this.builtinDir, 'builtin')) map.set(f.info.id, f);
    for (const f of this.scan(this.installDir, 'installed')) map.set(f.info.id, f);
    return map;
  }

  list(): ThemeInfo[] {
    const order = ['harbor', 'messenger', 'dispatch', 'daylight', 'nightshift'];
    return [...this.all().values()].map(f => f.info)
      .sort((a, b) => (order.indexOf(a.id) + 1 || 99) - (order.indexOf(b.id) + 1 || 99) || a.name.localeCompare(b.name));
  }

  get(id: string): ThemeInfo | null { return this.all().get(id)?.info ?? null; }

  // Keep a stored choice valid: unknown themes fall back, unknown options take their default.
  resolve(choice: ThemeChoice | null, fallback: ThemeChoice): ThemeChoice {
    const pick = (c: ThemeChoice | null) => (c && this.get(c.id) ? c : null);
    const c = pick(choice) ?? pick(fallback) ?? (this.list()[0] ? { id: this.list()[0]!.id, options: {} } : fallback);
    const t = this.get(c.id);
    if (!t) return c;
    return { id: c.id, options: Object.fromEntries(t.options.map(o => [o.id, o.choices.some(x => x.value === c.options?.[o.id]) ? c.options[o.id]! : o.default])) };
  }

  validChoice(choice: ThemeChoice): string | null {
    const t = this.get(choice.id);
    if (!t) return `没有主题「${choice.id}」`;
    for (const [k, v] of Object.entries(choice.options ?? {})) {
      const o = t.options.find(x => x.id === k);
      if (!o) return `主题「${t.name}」没有选项「${k}」`;
      if (!o.choices.some(c => c.value === v)) return `「${o.label}」不能选 ${v}`;
    }
    return null;
  }

  // A file in a theme folder, for GET /themes/:id/*. CSS is checked again.
  file(id: string, path: string): { body: Buffer | string; type: string } | null {
    const f = this.all().get(id);
    if (!f) return null;
    const rel = normalize(path).replace(/^([\\/])+/, '');
    if (!rel || rel.split(/[\\/]/).includes('..')) return null;
    const ext = extname(rel).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return null;
    const full = join(f.dir, rel);
    if (!full.startsWith(f.dir + sep) || !existsSync(full) || !statSync(full).isFile()) return null;
    if (ext === '.css') {
      const css = readFileSync(full, 'utf8');
      const problems = checkCss(css);
      return { body: problems.length ? `/* 这个主题的样式没有通过检查：\n${problems.join('\n').replace(/\*\//g, '* /')}\n*/` : css, type: MIME[ext]! };
    }
    return { body: readFileSync(full), type: MIME[ext]! };
  }

  // Unpack a .zip: theme.json and theme.css at the top (or inside one folder).
  inspectZip(bytes: Uint8Array): { manifest: ThemeManifest; files: Record<string, Uint8Array> } {
    if (bytes.length > MAX_ZIP) throw new ThemeError(`主题包太大（最多 ${MAX_ZIP / 1024 / 1024} MB）`);
    let entries: Record<string, Uint8Array>;
    try {
      entries = unzipBounded(bytes, { maxEntries: MAX_FILES * 4, maxBytes: MAX_UNZIPPED, label: '主题' });
    } catch (e) {
      throw new ThemeError(e instanceof ZipError ? e.message : '不是有效的 zip 文件');
    }
    const paths = Object.keys(entries).map(p => p.replace(/\\/g, '/')).filter(p => !p.endsWith('/') && !/(^|\/)(__MACOSX|\.DS_Store)/.test(p));
    // Everything inside one folder (how most people zip a folder): strip it.
    const tops = new Set(paths.map(p => p.split('/')[0]));
    const prefix = !paths.includes('theme.json') && tops.size === 1 && paths.every(p => p.includes('/')) ? `${[...tops][0]}/` : '';
    const files: Record<string, Uint8Array> = {};
    for (const [raw, data] of Object.entries(entries)) {
      const p = raw.replace(/\\/g, '/');
      if (p.endsWith('/') || /(^|\/)(__MACOSX|\.DS_Store)/.test(p)) continue;
      const rel = p.slice(prefix.length);
      if (!rel || rel.startsWith('/') || rel.split('/').some(s => s === '..' || s === '')) throw new ThemeError(`包里有不允许的路径：${p}`);
      const ext = extname(rel).toLowerCase();
      if (!ALLOWED_EXT.has(ext)) throw new ThemeError(`主题里不能有 ${ext || '没有扩展名的'} 文件（${rel}）：只能有样式、图片和字体`);
      files[rel] = data;
    }
    if (Object.keys(files).length > MAX_FILES) throw new ThemeError(`文件太多（最多 ${MAX_FILES} 个）`);
    if (!files['theme.json']) throw new ThemeError('包里没有 theme.json');
    if (!files['theme.css']) throw new ThemeError('包里没有 theme.css');
    const manifest = parseManifest(strFromU8(files['theme.json']));
    for (const [rel, data] of Object.entries(files)) {
      if (!rel.endsWith('.css')) continue;
      const problems = checkCss(strFromU8(data));
      if (problems.length) throw new ThemeError(`${rel} 没有通过检查：\n${problems.slice(0, 10).join('\n')}`);
    }
    if (manifest.preview && !files[manifest.preview]) throw new ThemeError(`theme.json 里的预览图 ${manifest.preview} 不在包里`);
    return { manifest, files };
  }

  exists(id: string): ThemeInfo['source'] | null { return this.get(id)?.source ?? null; }

  install(bytes: Uint8Array, overwrite = false): ThemeInfo {
    const { manifest, files } = this.inspectZip(bytes);
    const target = join(this.installDir, manifest.id);
    if (existsSync(target) && !overwrite) throw new ThemeError(`已经安装过「${manifest.id}」，要覆盖请确认`);
    // Write next to it, then swap, so a failed install leaves the old theme in place.
    const tmp = `${target}.installing-${Date.now()}`;
    for (const [rel, data] of Object.entries(files)) {
      const full = join(tmp, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, data);
    }
    if (existsSync(target)) rmSync(target, { recursive: true, force: true });
    mkdirSync(this.installDir, { recursive: true });
    renameSync(tmp, target);
    return { ...manifest, source: 'installed' };
  }

  remove(id: string): void {
    if (!THEME_ID.test(id)) throw new ThemeError('主题 id 不对');
    const dir = join(this.installDir, id);
    if (!existsSync(dir)) throw new ThemeError(this.get(id)?.source === 'builtin' ? '内置主题不能删除' : `没有安装「${id}」`);
    rmSync(dir, { recursive: true, force: true });
  }
}
