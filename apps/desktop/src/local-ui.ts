import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { Session } from 'electron';

// Node-first desktop UI server: Electron intercepts requests to any joined
// AgentChat server (local OR remote Hub) and serves ALL UI HTML/JS/CSS and
// local themes straight from THIS computer's own bundled assets and
// ~/.agentchat/themes. Only pure data APIs (/api/*) and external URLs reach
// the network. Remote Hubs NEVER deliver frontend HTML, JS, or CSS to a node.

const THEME_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
const THEME_CSP = "default-src 'none'; style-src 'self'; img-src 'self' data:; font-src 'self' data:";

const WEB_MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const THEME_MIME: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const STATIC_ASSET_EXTS = new Set([
  '.js', '.mjs', '.css', '.map', '.png', '.jpg', '.jpeg', '.webp', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.otf', '.json', '.wasm', '.txt', '.xml', '.webmanifest',
]);

const MAX_CSS = 512 * 1024;
const CSS_RULES: { re: RegExp; why: string }[] = [
  { re: /@import\b/i, why: '不能用 @import 加载其他样式' },
  { re: /\bexpression\s*\(/i, why: '不能用 expression()' },
  { re: /\bbehavior\s*:/i, why: '不能用 behavior' },
  { re: /-moz-binding/i, why: '不能用 -moz-binding' },
  { re: /\bjavascript\s*:/i, why: '不能包含 javascript:' },
  { re: /@namespace\b/i, why: '不能用 @namespace' },
];

function checkCssUrl(u: string): string | null {
  const v = u.trim().replace(/^['"]|['"]$/g, '').trim();
  if (/^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(v)) return null;
  if (/^data:font\//i.test(v)) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(v) || v.startsWith('//')) return `url(${v}) 指向外部`;
  if (v.startsWith('/') || v.startsWith('\\')) return `url(${v}) 不能用绝对路径`;
  if (v.split(/[\\/]/).includes('..')) return `url(${v}) 不能用 ..`;
  if (v.includes('\\')) return `url(${v}) 不能包含反斜杠`;
  return null;
}

function checkThemeCss(css: string): string[] {
  const problems: string[] = [];
  const add = (msg: string) => { if (!problems.includes(msg)) problems.push(msg); };
  if (css.length > MAX_CSS) add(`theme.css 太大（最多 ${MAX_CSS / 1024} KB）`);
  css.split('\n').forEach((line, i) => {
    for (const r of CSS_RULES) if (r.re.test(line)) add(`第 ${i + 1} 行：${r.why}`);
    if (/\\[0-9a-f]{1,6}|\\[a-z]/i.test(line.replace(/content\s*:\s*(['"])(?:\\.|(?!\1).)*\1/gi, ''))) {
      add(`第 ${i + 1} 行：不能用反斜杠转义`);
    }
    if (/(['"])\s*(?:[a-z][a-z0-9+.-]*:\/\/|\/\/)/i.test(line.replace(/url\s*\([^)]*\)/gi, ''))) {
      add(`第 ${i + 1} 行：不能引用外部地址`);
    }
  });
  for (const m of css.matchAll(/url\s*\(([^)]*)\)/gi)) {
    const why = checkCssUrl(m[1]!);
    if (why) add(`第 ${css.slice(0, m.index!).split('\n').length} 行：${why}`);
  }
  return problems;
}

function insideRoot(root: string, candidate: string): boolean {
  try {
    const realRoot = realpathSync(root);
    const realTarget = realpathSync(candidate);
    const a = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
    const b = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
    const prefix = a.endsWith(sep) ? a : a + sep;
    return b === a || b.startsWith(prefix);
  } catch {
    return false;
  }
}

export interface ResolvedWebAsset {
  file: string;
  mime: string;
  isHtml: boolean;
  immutable: boolean;
}

export function resolveWebAsset(webDir: string, rawPathname: string): ResolvedWebAsset | 'bad-request' | 'missing-bundle' | null {
  let pathname: string;
  try { pathname = decodeURIComponent(rawPathname); } catch { return 'bad-request'; }
  if (pathname.includes('\0') || pathname.includes('\\')) return 'bad-request';
  const segments = pathname.split('/');
  if (segments.some(s => s === '..')) return 'bad-request';

  const webRoot = resolve(webDir);
  const indexFile = join(webRoot, 'index.html');
  if (!existsSync(indexFile)) return 'missing-bundle';

  const rel = pathname.replace(/^\/+/, '');
  if (rel) {
    const candidate = resolve(webRoot, rel);
    if (candidate.startsWith(webRoot + sep) && existsSync(candidate)) {
      try {
        if (statSync(candidate).isFile() && insideRoot(webRoot, candidate)) {
          const ext = extname(candidate).toLowerCase();
          return {
            file: candidate,
            mime: WEB_MIME[ext] ?? 'application/octet-stream',
            isHtml: ext === '.html',
            immutable: pathname.startsWith('/assets/'),
          };
        }
      } catch { /* fall through */ }
    }
    // Never mask missing hashed bundles or static files with index.html.
    const ext = extname(rel).toLowerCase();
    if (pathname.startsWith('/assets/') || STATIC_ASSET_EXTS.has(ext)) return null;
  }

  return { file: indexFile, mime: 'text/html; charset=utf-8', isHtml: true, immutable: false };
}

export interface ResolvedThemeFile {
  body: Buffer | string;
  mime: string;
}

function isValidThemeManifest(raw: unknown, expectedId: string): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  if (m.id !== expectedId) return false;
  if (typeof m.name !== 'string' || !m.name.trim() || m.name.trim().length > 40) return false;
  if (typeof m.version !== 'string' || !m.version.trim() || m.version.trim().length > 20) return false;
  const l = m.layout as Record<string, unknown> | undefined;
  if (!l || typeof l !== 'object' || Array.isArray(l)) return false;
  if (
    typeof l.groupList !== 'string' || typeof l.groupHeader !== 'string' || typeof l.messages !== 'string'
    || typeof l.inspector !== 'string' || typeof l.tasks !== 'string'
    || !Array.isArray(l.attention) || l.attention.length === 0
  ) return false;
  return true;
}

function findThemeDir(builtinThemesDir: string, installThemesDir: string, id: string): string | null {
  // Installed ~/.agentchat/themes/<id> overrides bundled themes/<id>, matching ThemeLibrary.scan().
  // Lock onto the first directory with a valid theme.json whose id matches — never mix files across roots.
  for (const root of [installThemesDir, builtinThemesDir]) {
    if (!root) continue;
    const themeDir = resolve(root, id);
    if (!existsSync(themeDir)) continue;
    try {
      if (!statSync(themeDir).isDirectory()) continue;
      const manifestFile = join(themeDir, 'theme.json');
      if (!existsSync(manifestFile) || !statSync(manifestFile).isFile()) continue;
      if (!insideRoot(themeDir, manifestFile)) continue;
      const parsed = JSON.parse(readFileSync(manifestFile, 'utf8'));
      if (!isValidThemeManifest(parsed, id)) continue;
      return themeDir;
    } catch { /* broken theme dir is ignored, matching ThemeLibrary.scan() */ }
  }
  return null;
}

export function resolveLocalThemeFile(
  builtinThemesDir: string,
  installThemesDir: string,
  id: string,
  rawRelPath: string,
): ResolvedThemeFile | null {
  if (!THEME_ID.test(id)) return null;
  let decoded: string;
  try { decoded = decodeURIComponent(rawRelPath); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const rel = normalize(decoded).replace(/^([\\/])+/, '');
  if (!rel || rel.split(/[\\/]/).includes('..')) return null;
  const ext = extname(rel).toLowerCase();
  const mime = THEME_MIME[ext];
  if (!mime) return null;

  const themeDir = findThemeDir(builtinThemesDir, installThemesDir, id);
  if (!themeDir) return null;
  try {
    const full = resolve(themeDir, rel);
    const prefix = themeDir.endsWith(sep) ? themeDir : themeDir + sep;
    if (!full.startsWith(prefix) || !existsSync(full) || !statSync(full).isFile()) return null;
    if (!insideRoot(themeDir, full)) return null;
    if (ext === '.css') {
      const css = readFileSync(full, 'utf8');
      const problems = checkThemeCss(css);
      return {
        body: problems.length ? `/* 这个主题的样式没有通过检查：\n${problems.join('\n').replace(/\*\//g, '* /')}\n*/` : css,
        mime,
      };
    }
    return { body: readFileSync(full), mime };
  } catch {
    return null;
  }
}

export function htmlCspForHost(host: string): string {
  const safeHost = /^[a-zA-Z0-9._:\-[\]]+$/.test(host) ? host : '';
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self' data:",
    "img-src * data: blob:",
    safeHost ? `connect-src 'self' ws://${safeHost} wss://${safeHost}` : "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ');
}

export interface LocalUiOptions {
  webDir: string;
  builtinThemesDir: string;
  installThemesDir?: string;
  isOurOrigin: (origin: string) => boolean;
  passthrough: (req: Request, opts?: { noRedirect?: boolean }) => Promise<Response>;
}

const REDIRECT_BLOCKED = () => new Response(
  JSON.stringify({ error: '拒绝了服务器返回的重定向响应' }),
  { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } },
);

export function defaultInstallThemesDir(): string {
  return join(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'), 'themes');
}

export function createLocalUiHandler(opts: LocalUiOptions): (req: Request) => Promise<Response> {
  const installDir = opts.installThemesDir ?? defaultInstallThemesDir();

  return async (req: Request): Promise<Response> => {
    let u: URL;
    try { u = new URL(req.url); } catch { return opts.passthrough(req); }

    // Requests to external origins (e.g. markdown images) pass through untouched.
    if (!opts.isOurOrigin(u.origin)) return opts.passthrough(req);
    // Pure data APIs pass through, but NEVER follow 30x redirects: AgentChat APIs
    // never redirect, and following 30x in the main process would bypass browser
    // SOP/CSRF checks against loopback or other ports on the same host.
    if (u.pathname === '/api' || u.pathname.startsWith('/api/')) {
      try {
        const res = await opts.passthrough(req, { noRedirect: true });
        if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400 && res.status !== 304)) {
          return REDIRECT_BLOCKED();
        }
        return res;
      } catch (e) {
        if (/redirect/i.test(String((e as Error)?.message ?? e))) return REDIRECT_BLOCKED();
        throw e;
      }
    }

    const method = req.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }

    // Local themes: served strictly from THIS computer (~/.agentchat/themes + bundled themes).
    if (u.pathname.startsWith('/themes/')) {
      const rest = u.pathname.slice('/themes/'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0) return new Response('Not Found', { status: 404 });
      const id = rest.slice(0, slash);
      const rel = rest.slice(slash + 1);
      const hit = resolveLocalThemeFile(opts.builtinThemesDir, installDir, id, rel);
      if (!hit) return new Response('Not Found', { status: 404 });
      return new Response(method === 'HEAD' ? null : (typeof hit.body === 'string' ? hit.body : new Uint8Array(hit.body)), {
        status: 200,
        headers: {
          'content-type': hit.mime,
          'content-security-policy': THEME_CSP,
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-cache',
        },
      });
    }

    // Frontend shell & static assets: ALWAYS served from THIS computer's bundled webDir.
    const asset = resolveWebAsset(opts.webDir, u.pathname);
    if (asset === 'bad-request') return new Response('Bad Request', { status: 400 });
    if (asset === 'missing-bundle') {
      return new Response('AgentChat web bundle missing: please run npm run build -w @agentchat/web', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    if (!asset) return new Response('Not Found', { status: 404 });

    const headers: Record<string, string> = {
      'content-type': asset.mime,
      'x-content-type-options': 'nosniff',
      'cache-control': asset.isHtml
        ? 'no-store'
        : asset.immutable
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
    };
    if (asset.isHtml) headers['content-security-policy'] = htmlCspForHost(u.host);
    const body = method === 'HEAD' ? null : new Uint8Array(readFileSync(asset.file));
    return new Response(body, { status: 200, headers });
  };
}

export function installLocalUi(
  ses: Session,
  opts: Omit<LocalUiOptions, 'passthrough'>,
): void {
  const handler = createLocalUiHandler({
    ...opts,
    passthrough: (req, pOpts) => ses.fetch(req, {
      ...(pOpts?.noRedirect ? { redirect: 'error' } : {}),
      bypassCustomProtocolHandlers: true,
    }),
  });
  ses.protocol.handle('http', handler);
  ses.protocol.handle('https', handler);
}
