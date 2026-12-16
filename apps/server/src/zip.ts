import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

export class ZipError extends Error {}

export interface UnzipLimits {
  maxEntries: number;
  maxBytes: number;
  label?: string;
}

// Stream-decompresses a .zip while counting *actual* inflated bytes on every
// chunk. Even if an archive forges originalSize = 0 in its headers, inflation
// aborts immediately once real output exceeds maxBytes.
export function unzipBounded(bytes: Uint8Array, limits: UnzipLimits): Record<string, Uint8Array> {
  const sig = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
  if (!sig) throw new ZipError('不是有效的 zip 文件');
  const out: Record<string, Uint8Array> = {};
  const label = limits.label ?? '压缩包';
  const maxMb = Math.round(limits.maxBytes / 1024 / 1024);
  let entries = 0;
  let totalBytes = 0;
  let failure: Error | null = null;

  const uz = new Unzip();
  uz.register(UnzipInflate);
  uz.register(UnzipPassThrough);
  uz.onfile = file => {
    if (failure) return;
    if (++entries > limits.maxEntries) {
      failure = new ZipError(`${label}包含的条目太多（最多 ${limits.maxEntries} 个）`);
      throw failure;
    }
    if (file.compression !== 0 && file.compression !== 8) {
      failure = new ZipError(`${label}使用了不支持的 zip 压缩方式（仅支持标准 store / deflate）`);
      throw failure;
    }
    if ((file.originalSize ?? 0) > limits.maxBytes) {
      failure = new ZipError(`${label}解压后太大（最多 ${maxMb} MB）`);
      throw failure;
    }
    const chunks: Uint8Array[] = [];
    let fileBytes = 0;
    file.ondata = (err, data, final) => {
      if (failure) return;
      if (err) {
        failure = new ZipError('不是有效的 zip 文件');
        throw failure;
      }
      fileBytes += data.byteLength;
      totalBytes += data.byteLength;
      if (totalBytes > limits.maxBytes) {
        failure = new ZipError(`${label}解压后太大（最多 ${maxMb} MB）`);
        chunks.length = 0;
        throw failure;
      }
      if (data.byteLength) chunks.push(data);
      if (final) {
        const merged = new Uint8Array(fileBytes);
        let off = 0;
        for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
        out[file.name] = merged;
      }
    };
    file.start();
  };

  try {
    uz.push(bytes, true);
  } catch (e) {
    if (failure) throw failure;
    if (e instanceof ZipError) throw e;
    throw new ZipError('不是有效的 zip 文件');
  }
  if (failure) throw failure;
  if (entries === 0 && !(bytes[2] === 0x05 && bytes[3] === 0x06)) {
    throw new ZipError('不是有效的 zip 文件');
  }
  return out;
}
