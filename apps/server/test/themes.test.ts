import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { strToU8, zipSync } from 'fflate';
import { startServer, Client } from './helpers.ts';
import { checkCss } from '../src/themes.ts';

// Themes: the built-in ones are listed, everyone picks their own look, only
// the creator sets the default and installs themes, and theme CSS may not
// load anything from elsewhere.

let srv: Awaited<ReturnType<typeof startServer>>;
let owner: Client;
let bob: Client;

before(async () => {
  srv = await startServer();
  owner = srv.client();
  await owner.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
  const { code } = (await owner.req('POST', '/api/invites')).data;
  bob = srv.client();
  assert.equal((await bob.req('POST', `/api/invites/${code}/redeem`, { name: 'bob', password: 'password123' })).status, 200);
});
after(async () => { await srv.app.close(); });

const manifest = (over: Record<string, unknown> = {}) => ({
  id: 'mint', name: '薄荷', version: '1.0.0', author: 'someone', description: '', scheme: 'light',
  layout: { groupList: 'conversations', groupHeader: 'crew', messages: 'bubbles', attention: ['crew', 'inbox'], inspector: 'tabs', tasks: 'lanes', statusBar: false },
  options: [], ...over,
});
const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])))).toString('base64');
const install = (c: Client, files: Record<string, string>, extra: Record<string, unknown> = {}) =>
  c.req('POST', '/api/themes/install', { name: 'theme.zip', data: zip(files), ...extra });

test('the five built-in themes are listed, harbor with a dark crew bar is the default', async () => {
  const r = await bob.req('GET', '/api/themes');
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.themes.map((t: any) => t.id), ['harbor', 'messenger', 'dispatch', 'daylight', 'nightshift']);
  assert.ok(r.data.themes.every((t: any) => t.source === 'builtin'));
  assert.deepEqual(r.data.default, { id: 'harbor', options: { band: 'dark' } });
  // Public: the login screen is themed too.
  assert.equal((await srv.client().req('GET', '/api/themes')).status, 200);
});

test('each person picks their own theme; /api/me returns it; a bad pick is refused', async () => {
  assert.equal((await bob.req('GET', '/api/me')).data.user.theme, null);
  let r = await bob.req('PUT', '/api/me/theme', { theme: { id: 'harbor', options: { band: 'light' } } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.effective, { id: 'harbor', options: { band: 'light' } });
  assert.deepEqual((await bob.req('GET', '/api/me')).data.user.theme, { id: 'harbor', options: { band: 'light' } });
  assert.equal((await owner.req('GET', '/api/me')).data.user.theme, null);   // alice is untouched

  assert.equal((await bob.req('PUT', '/api/me/theme', { theme: { id: 'nope', options: {} } })).status, 400);
  assert.equal((await bob.req('PUT', '/api/me/theme', { theme: { id: 'harbor', options: { band: 'pink' } } })).status, 400);
  assert.equal((await bob.req('PUT', '/api/me/theme', { theme: { id: 'harbor', options: { size: 'big' } } })).status, 400);
  r = await bob.req('PUT', '/api/me/theme', { theme: null });   // back to the default
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.effective, { id: 'harbor', options: { band: 'dark' } });
});

test('only the creator sets the default theme', async () => {
  assert.equal((await bob.req('PUT', '/api/themes/default', { id: 'daylight', options: {} })).status, 403);
  assert.equal((await owner.req('PUT', '/api/themes/default', { id: 'daylight', options: {} })).status, 200);
  assert.equal((await bob.req('GET', '/api/themes')).data.default.id, 'daylight');
  assert.deepEqual((await bob.req('GET', '/api/me/theme')).data.effective, { id: 'daylight', options: {} });
  await owner.req('PUT', '/api/themes/default', { id: 'harbor', options: { band: 'dark' } });
});

test('theme files are served with a strict CSP; paths cannot leave the theme folder', async () => {
  const res = await fetch(`${srv.base}/themes/harbor/theme.json`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['..%2F..%2Fpackage.json', '..%2f..%2f..%2fapps%2fserver%2fpackage.json', '%2e%2e/%2e%2e/package.json', 'nope.css', 'theme.js']) {
    assert.equal((await fetch(`${srv.base}/themes/harbor/${p}`)).status, 404, p);
  }
  assert.equal((await fetch(`${srv.base}/themes/nope/theme.css`)).status, 404);
});

test('the CSS check refuses anything that loads from elsewhere', () => {
  const bad: [string, RegExp][] = [
    ['@import url(https://evil.example/x.css);', /@import/],
    ['.a { background: url(https://evil.example/p.png) }', /外部/],
    ['.a { background: url("//evil.example/p.png") }', /外部/],
    ['.a { background: url(/etc/passwd) }', /绝对路径/],
    ['.a { background: url(../../secret.png) }', /\.\./],
    ['.a { background: url(\n  https://evil.example/p.png\n) }', /外部/],
    ['.a { background: \\75 rl(https://evil.example) }', /转义/],
    ['.a { background-image: image-set("https://evil.example/a.png" 1x) }', /外部/],
    ['.a { width: expression(alert(1)) }', /expression/],
    ['.a { behavior: url(x.htc) }', /behavior/],
    // A "/*" inside a string must not hide live CSS from the check, so comments are checked too.
    ['.a::before { content: "/*" } .b { background: url(https://evil.example/p.png) } /* */', /外部/],
    ['/* @import url(https://x) */ .a { color: red }', /@import/],
  ];
  for (const [css, why] of bad) {
    const p = checkCss(css);
    assert.ok(p.some(x => why.test(x)), `${css} → ${JSON.stringify(p)}`);
  }
  const ok = [
    '.a { background: url(fonts/a.woff2) }',
    ".a { background: url('img/bg.png') }",
    '.a { background: url(data:image/png;base64,AAAA) }',
    '/* 主色和背景 */ .a { color: red }',
    '.a::before { content: "\\2014" }',
    '@font-face { font-family: X; src: url(fonts/x.woff2) format("woff2"); }',
  ];
  for (const css of ok) assert.deepEqual(checkCss(css), [], css);
});

test('only the creator installs a theme; it is checked, listed, picked, and removed', async () => {
  const files = { 'theme.json': JSON.stringify(manifest()), 'theme.css': ':root { --ac-accent: #10a37f; }' };
  assert.equal((await install(bob, files)).status, 403);

  const dry = await install(owner, files, { dryRun: true });
  assert.equal(dry.status, 200);
  assert.equal(dry.data.theme.id, 'mint');
  assert.equal(dry.data.exists, null);
  assert.ok(!(await bob.req('GET', '/api/themes')).data.themes.some((t: any) => t.id === 'mint'));

  const r = await install(owner, files);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await bob.req('GET', '/api/themes')).data.themes.find((t: any) => t.id === 'mint').source, 'installed');
  assert.equal(await (await fetch(`${srv.base}/themes/mint/theme.css`)).text(), files['theme.css']);
  assert.equal((await bob.req('PUT', '/api/me/theme', { theme: { id: 'mint', options: {} } })).status, 200);

  assert.equal((await install(owner, files)).status, 400);                       // already there
  assert.equal((await install(owner, files, { overwrite: true })).status, 200);

  assert.equal((await bob.req('DELETE', '/api/themes/mint')).status, 403);
  assert.equal((await owner.req('DELETE', '/api/themes/harbor')).status, 400);  // built in
  assert.equal((await owner.req('DELETE', '/api/themes/mint')).status, 200);
  // bob's pick is gone with it: he gets the default.
  assert.equal((await bob.req('GET', '/api/me/theme')).data.effective.id, 'harbor');
});

test('a zip inside one folder installs; bad packages are refused with the reason', async () => {
  const r = await install(owner, { 'mint/theme.json': JSON.stringify(manifest()), 'mint/theme.css': '.x{}' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  await owner.req('DELETE', '/api/themes/mint');

  const cases: [Record<string, string>, RegExp][] = [
    [{ 'theme.css': '.x{}' }, /没有 theme\.json/],
    [{ 'theme.json': JSON.stringify(manifest()) }, /没有 theme\.css/],
    [{ 'theme.json': '{nope', 'theme.css': '' }, /不是有效的 JSON/],
    [{ 'theme.json': JSON.stringify(manifest({ id: 'Bad Id' })), 'theme.css': '' }, /id/],
    [{ 'theme.json': JSON.stringify(manifest({ layout: { ...manifest().layout, groupList: 'carousel' } })), 'theme.css': '' }, /groupList/],
    [{ 'theme.json': JSON.stringify(manifest({ options: [{ id: 'x', label: 'X', default: 'c', choices: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }] })), 'theme.css': '' }, /默认值/],
    [{ 'theme.json': JSON.stringify(manifest()), 'theme.css': '@import url(https://evil.example/a.css);' }, /@import/],
    [{ 'theme.json': JSON.stringify(manifest()), 'theme.css': '', 'extra.css': '.a{background:url(https://e.x/a.png)}' }, /extra\.css/],
    [{ 'theme.json': JSON.stringify(manifest()), 'theme.css': '', 'steal.js': 'fetch("x")' }, /\.js/],
    [{ 'theme.json': JSON.stringify(manifest()), 'theme.css': '', 'page.html': '<script>' }, /\.html/],
    [{ 'theme.json': JSON.stringify(manifest({ preview: 'shot.png' })), 'theme.css': '' }, /预览图/],
  ];
  for (const [files, why] of cases) {
    const res = await install(owner, files);
    assert.equal(res.status, 400, JSON.stringify(files));
    assert.match(res.data.error, why);
  }
  assert.equal((await owner.req('POST', '/api/themes/install', { name: 'theme.tar', data: 'AAAA' })).status, 400);
});

test('an installed theme with a built-in id replaces it; removing brings the built-in back', async () => {
  const r = await install(owner, { 'theme.json': JSON.stringify(manifest({ id: 'daylight', name: '我的明窗' })), 'theme.css': '.mine{}' });
  assert.equal(r.status, 200);
  let t = (await bob.req('GET', '/api/themes')).data.themes.find((x: any) => x.id === 'daylight');
  assert.equal(t.name, '我的明窗');
  assert.equal(t.source, 'installed');
  assert.equal((await owner.req('DELETE', '/api/themes/daylight')).status, 200);
  t = (await bob.req('GET', '/api/themes')).data.themes.find((x: any) => x.id === 'daylight');
  assert.equal(t.source, 'builtin');
});

test('each person picks light, dark or system for every theme; it comes back with /api/me', async () => {
  assert.equal((await bob.req('GET', '/api/me')).data.user.colorMode, 'system');   // the default
  assert.equal((await bob.req('PUT', '/api/me/color-mode', { mode: 'dark' })).status, 200);
  assert.equal((await bob.req('GET', '/api/me')).data.user.colorMode, 'dark');
  assert.equal((await bob.req('GET', '/api/me/theme')).data.colorMode, 'dark');
  assert.equal((await owner.req('GET', '/api/me')).data.user.colorMode, 'system'); // alice is untouched
  assert.equal((await bob.req('PUT', '/api/me/color-mode', { mode: 'sepia' })).status, 400);
  assert.equal((await srv.client().req('PUT', '/api/me/color-mode', { mode: 'dark' })).status, 401);
  assert.equal((await bob.req('PUT', '/api/me/color-mode', { mode: 'system' })).status, 200);
});

test('themes say which color modes they have; the built-in ones have both', async () => {
  const { themes } = (await bob.req('GET', '/api/themes')).data;
  for (const t of themes) assert.deepEqual([...t.modes].sort(), ['dark', 'light'], t.id);
  // The theme's own mode comes first, so it is the fallback.
  assert.equal(themes.find((t: any) => t.id === 'nightshift').modes[0], 'dark');
  assert.equal(themes.find((t: any) => t.id === 'harbor').modes[0], 'light');

  // A theme that names no modes has only its own.
  const r = await install(owner, { 'theme.json': JSON.stringify(manifest({ id: 'onlydark', scheme: 'dark' })), 'theme.css': '' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.theme.modes, ['dark']);
  assert.equal((await install(owner, { 'theme.json': JSON.stringify(manifest({ id: 'badmode', modes: ['sepia'] })), 'theme.css': '' })).status, 400);
  await owner.req('DELETE', '/api/themes/onlydark');
});

test('a zip bomb (small compressed size, huge uncompressed payload) is refused', async () => {
  // 18 MB of zeroes compresses to ~18 KB but exceeds the 16 MB decompressed cap.
  const bomb = new Uint8Array(18 * 1024 * 1024);
  const bytes = zipSync({
    'theme.json': strToU8(JSON.stringify(manifest({ id: 'bomb' }))),
    'theme.css': strToU8(':root {}'),
    'huge.txt': bomb,
  });
  assert.ok(bytes.length < 100 * 1024, 'compressed payload fits well under the 4 MB zip limit');
  const r = await owner.req('POST', '/api/themes/install', { name: 'bomb.zip', data: Buffer.from(bytes).toString('base64') });
  assert.equal(r.status, 400);
  assert.match(r.data.error, /解压后太大/);

  // Forged zip headers (uncompressedSize overwritten to 0) are still caught during streaming inflate.
  const forged = new Uint8Array(bytes);
  for (let i = 0; i + 30 < forged.length; i++) {
    // Local file header PK\x03\x04 (uncompressed size at +22..+25) and Central Directory PK\x01\x02 (at +24..+27).
    if (forged[i] === 0x50 && forged[i + 1] === 0x4b && forged[i + 2] === 0x03 && forged[i + 3] === 0x04) {
      forged.fill(0, i + 22, i + 26);
    } else if (forged[i] === 0x50 && forged[i + 1] === 0x4b && forged[i + 2] === 0x01 && forged[i + 3] === 0x02) {
      forged.fill(0, i + 24, i + 28);
    }
  }
  const r2 = await owner.req('POST', '/api/themes/install', { name: 'forged.zip', data: Buffer.from(forged).toString('base64') });
  assert.equal(r2.status, 400);
  assert.match(r2.data.error, /解压后太大/);
});
