// Bundles the desktop app into apps/desktop/build:
//   main.cjs, preload.cjs   Electron's main process and the page bridge
//   server.mjs, node.mjs    the AgentChat server and the node, as in apps/server
//   join.html/js, icon.png, icon.ico
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';

const here = dirname(fileURLToPath(import.meta.url));
const desk = join(here, '..');
const root = join(desk, '../..');
const out = join(desk, 'build');
const version = JSON.parse(readFileSync(join(desk, 'package.json'), 'utf8')).version;
mkdirSync(out, { recursive: true });

const common = { bundle: true, minify: true, platform: 'node', target: 'node22', sourcemap: 'linked', logLevel: 'warning', legalComments: 'none' };

await build({
  ...common, format: 'cjs', external: ['electron'],
  entryPoints: {
    boot: join(desk, 'src/boot.ts'),
    main: join(desk, 'src/main.ts'),
    preload: join(desk, 'src/preload.ts'),
  },
  outdir: out, outExtension: { '.js': '.cjs' },
  define: { 'process.env.AGENTCHAT_DESKTOP_VERSION': JSON.stringify(version) },
});

// The server's dependencies include CommonJS packages: give the ES bundle a require.
await build({
  ...common, format: 'esm', external: ['node:*', 'electron'],
  entryPoints: { server: join(root, 'apps/server/src/index.ts'), node: join(root, 'apps/server/src/node/main.ts') },
  outdir: out, outExtension: { '.js': '.mjs' },
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});

for (const f of ['join.html', 'join.js']) copyFileSync(join(desk, 'src', f), join(out, f));

// ---- icon: a speech bubble with three dots on a blue rounded square ----

function icon(size) {
  const px = Buffer.alloc(size * size * 4);
  const s = size / 256;
  const roundRect = (x, y, cx, cy, hw, hh, r) => {
    const qx = Math.abs(x - cx) - hw + r, qy = Math.abs(y - cy) - hh + r;
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
  };
  const cover = d => Math.max(0, Math.min(1, 0.5 - d / Math.max(s, 0.5)));
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x + 0.5) / s, v = (y + 0.5) / s;   // in 256-unit space
      const bg = cover(roundRect(u, v, 128, 128, 120, 120, 56));
      // Bubble body plus a tail at the bottom left.
      const body = roundRect(u, v, 128, 116, 76, 54, 30);
      const tail = Math.max(-(v - 150), Math.max(u - 120, -(u - 74)) , (u - 74) * 0.9 + (v - 200) * 0.6);
      const bubble = cover(Math.min(body, tail));
      const dot = Math.min(...[88, 128, 168].map(cx => Math.hypot(u - cx, v - 116) - 13));
      const ink = bubble * (1 - cover(dot));
      // Blue gradient top-left to bottom-right.
      const t = (u + v) / 512;
      const blue = [0x6d + (0x4a - 0x6d) * t, 0x8c + (0x63 - 0x8c) * t, 0xff + (0xe6 - 0xff) * t];
      const i = (y * size + x) * 4;
      for (let k = 0; k < 3; k++) px[i + k] = Math.round(blue[k] * (1 - ink) + 255 * ink);
      px[i + 3] = Math.round(255 * bg);
    }
  }
  return png(size, px);
}

function png(size, rgba) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = b => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// An .ico holding PNG images (Windows Vista and later read these).
function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(([size, data], i) => {
    const e = 6 + 16 * i;
    head[e] = size >= 256 ? 0 : size; head[e + 1] = size >= 256 ? 0 : size;
    head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6);
    head.writeUInt32LE(data.length, e + 8); head.writeUInt32LE(offset, e + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map(([, d]) => d)]);
}

const sizes = [16, 24, 32, 48, 64, 128, 256].map(n => [n, icon(n)]);
writeFileSync(join(out, 'icon.png'), sizes.find(([n]) => n === 256)[1]);
writeFileSync(join(out, 'icon.ico'), ico(sizes));
// macOS wants a large one; electron-builder turns it into icon.icns.
writeFileSync(join(out, 'icon-mac.png'), icon(1024));
console.log(`bundled desktop app v${version} into ${out}`);
