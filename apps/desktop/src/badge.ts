import { nativeImage, type NativeImage } from 'electron';

// The taskbar overlay when something waits for this person: a red dot,
// drawn here so the app ships no extra image files.

let cached: NativeImage | null = null;

export function badgeImage(): NativeImage {
  if (cached) return cached;
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      // Edge softened over one pixel; a thin white ring keeps it visible on red icons.
      const a = Math.max(0, Math.min(1, c + 0.5 - d));
      const ring = d > c - 3;
      const i = (y * size + x) * 4;               // BGRA, premultiplied
      const [r, g, b] = ring ? [255, 255, 255] : [229, 57, 53];
      buf[i] = Math.round(b * a); buf[i + 1] = Math.round(g * a); buf[i + 2] = Math.round(r * a); buf[i + 3] = Math.round(255 * a);
    }
  }
  cached = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  return cached;
}
