import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, createReadStream, createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { FILE_LIMITS, safeMirrorFileName, sanitizeFileName, type Member, type User } from '@agentchat/shared';
import type { Hub } from './hub.ts';
import { HttpError, type Store } from './store.ts';

// Lossless chat file attachment storage and HTTP relay:
//   - Uploaded bytes live under `<dataDir>/group-files-store/<groupId>/<fileId>`
//     (in `protectedPaths`, never directly writable/readable by AI tools).
//   - AgentChat NEVER parses uploaded files (Office/PDF/etc.); it stores exact
//     bytes and mirrors them read-only to executing AI computers on demand.
//   - Only magic-byte-verified raster images (PNG/JPEG/GIF/WebP) may be served
//     `inline` for chat thumbnails; all other types (including HTML/SVG) always
//     download as `attachment` with `X-Content-Type-Options: nosniff`.

const SAFE_ID = /^[a-zA-Z0-9_-]{4,64}$/;

export function groupFilesStoreDir(dataDir: string, groupId: string): string {
  if (!SAFE_ID.test(groupId)) throw new HttpError(400, '群组标识无效');
  return join(dataDir, 'group-files-store', groupId);
}

export function groupFileBlobPath(dataDir: string, groupId: string, fileId: string): string {
  if (!SAFE_ID.test(fileId)) throw new HttpError(400, '文件标识无效');
  return join(groupFilesStoreDir(dataDir, groupId), fileId);
}

// Remove a file that may have read-only (0o444) permissions (Windows requires
// restoring write mode before unlink/rm succeeds). Never follow symlinks.
export function rmFileWritable(p: string): void {
  try {
    const st = lstatSync(p);
    if (!st.isSymbolicLink()) chmodSync(p, 0o666);
  } catch { /* ignore */ }
  try { rmSync(p, { force: true }); } catch { /* ignore */ }
}

export function rmDirWritable(dir: string): void {
  let st;
  try { st = lstatSync(dir); } catch { return; }
  if (st.isSymbolicLink()) {
    try { rmSync(dir, { force: true }); } catch { /* ignore */ }
    return;
  }
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) {
        try { rmSync(p, { force: true }); } catch { /* ignore */ }
      } else if (e.isDirectory()) {
        rmDirWritable(p);
      } else {
        rmFileWritable(p);
      }
    }
  } catch { /* ignore */ }
  try { chmodSync(dir, 0o777); } catch { /* ignore */ }
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

export function removeGroupFileStorage(dataDir: string, groupId: string): void {
  if (!SAFE_ID.test(groupId)) return;
  rmDirWritable(join(dataDir, 'group-files-store', groupId));
  rmDirWritable(join(dataDir, 'group-files', groupId));
}

// Garbage-collect unattached upload drafts (`message_id IS NULL`) older than
// `maxAgeMs` (e.g. user uploaded a file and closed the browser without sending).
export function pruneOrphanGroupFiles(dataDir: string, store: Store, maxAgeMs = 24 * 60 * 60 * 1000): number {
  const stale = store.pruneOrphanGroupFiles(Date.now() - maxAgeMs);
  for (const r of stale) {
    try { rmFileWritable(groupFileBlobPath(dataDir, r.groupId, r.id)); } catch { /* ignore */ }
  }
  return stale.length;
}

// Verify genuine raster image formats by leading magic bytes (never trust
// client Content-Type or filename extension alone; never treat SVG as image).
export function detectSafeRasterImage(head: Buffer): { mime: string; isImage: true } | null {
  if (head.length >= 8
    && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47
    && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) {
    return { mime: 'image/png', isImage: true };
  }
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { mime: 'image/jpeg', isImage: true };
  }
  if (head.length >= 6) {
    const s = head.subarray(0, 6).toString('ascii');
    if (s === 'GIF87a' || s === 'GIF89a') return { mime: 'image/gif', isImage: true };
  }
  if (head.length >= 12
    && head.subarray(0, 4).toString('ascii') === 'RIFF'
    && head.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { mime: 'image/webp', isImage: true };
  }
  return null;
}

const EXT_MIME: Record<string, string> = {
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

function classifyUploadedFile(name: string, head: Buffer): { mime: string; isImage: boolean } {
  const img = detectSafeRasterImage(head);
  if (img) return img;
  const ext = extname(name).toLowerCase();
  return { mime: EXT_MIME[ext] ?? 'application/octet-stream', isImage: false };
}

function contentDisposition(mode: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file';
  const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${mode}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export interface FileRouteCtx {
  dataDir: string;
  store: Store;
  hub: Hub;
  requireUser: (req: FastifyRequest) => User;
  requireMember: (groupId: string, user: User) => Member;
  isGroupAdmin: (groupId: string, user: User) => boolean;
  userOf: (userId: string) => { disabled: boolean } | undefined;
}

export function registerFileRoutes(app: FastifyInstance, ctx: FileRouteCtx) {
  const { dataDir, store, hub, requireUser, requireMember, isGroupAdmin, userOf } = ctx;
  let lastPrunedAt = Date.now();
  try { pruneOrphanGroupFiles(dataDir, store); } catch { /* ignore startup gc errors */ }
  const maybePruneOrphans = () => {
    const now = Date.now();
    if (now - lastPrunedAt < 10 * 60 * 1000) return;
    lastPrunedAt = now;
    try { pruneOrphanGroupFiles(dataDir, store); } catch { /* ignore */ }
  };

  // Scoped streaming upload plugin so arbitrary binary Content-Types stream
  // straight to disk without buffering 50 MB in RAM or touching JSON routes.
  void app.register(async scoped => {
    scoped.removeAllContentTypeParsers();
    scoped.addContentTypeParser('*', (_req, payload, done) => done(null, payload));

    scoped.post('/api/groups/:id/files', async req => {
      maybePruneOrphans();
      const user = requireUser(req);
      const { id } = z.object({ id: z.string() }).parse(req.params);
      const sender = requireMember(id, user);
      const q = z.object({ name: z.string().min(1).max(400) }).parse(req.query);
      const cleanName = sanitizeFileName(q.name);

      const cl = Number(req.headers['content-length']);
      if (Number.isFinite(cl) && cl > FILE_LIMITS.maxBytes) {
        throw new HttpError(413, `文件超过 ${Math.round(FILE_LIMITS.maxBytes / (1024 * 1024))} MB 上限`);
      }

      const dir = groupFilesStoreDir(dataDir, id);
      mkdirSync(dir, { recursive: true });
      const fileId = randomBytes(12).toString('hex');
      const tmpPath = join(dir, `.tmp_${randomUUID()}`);
      const finalPath = groupFileBlobPath(dataDir, id, fileId);

      const payload = req.body as NodeJS.ReadableStream;
      const hash = createHash('sha256');
      const headChunks: Buffer[] = [];
      let headLen = 0;
      let total = 0;
      let overflow = false;

      const ws = createWriteStream(tmpPath);
      const cleanup = () => { try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ } };

      try {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            ws.destroy();
            reject(err);
          };
          ws.on('error', fail);
          ws.on('finish', () => {
            if (settled) return;
            settled = true;
            resolve();
          });
          payload.on('error', fail);
          payload.on('aborted', () => fail(new HttpError(400, '上传已中断')));
          payload.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > FILE_LIMITS.maxBytes) {
              overflow = true;
              fail(new HttpError(413, `文件超过 ${Math.round(FILE_LIMITS.maxBytes / (1024 * 1024))} MB 上限`));
              return;
            }
            hash.update(buf);
            if (headLen < 16) {
              const need = Math.min(16 - headLen, buf.length);
              headChunks.push(buf.subarray(0, need));
              headLen += need;
            }
            if (!ws.write(buf)) {
              payload.pause();
              ws.once('drain', () => { if (!settled) payload.resume(); });
            }
          });
          payload.on('end', () => {
            if (!settled) ws.end();
          });
        });
      } catch (err) {
        cleanup();
        if (overflow) throw new HttpError(413, `文件超过 ${Math.round(FILE_LIMITS.maxBytes / (1024 * 1024))} MB 上限`);
        throw err;
      }

      const head = headChunks.length ? Buffer.concat(headChunks, headLen) : Buffer.alloc(0);
      const { mime, isImage } = classifyUploadedFile(cleanName, head);
      const sha256 = hash.digest('hex');
      const diskName = safeMirrorFileName(fileId, cleanName);

      try {
        renameSync(tmpPath, finalPath);
        const file = store.createGroupFile({
          id: fileId,
          groupId: id,
          uploaderUserId: user.id,
          uploadedBy: sender.name,
          name: cleanName,
          mime,
          size: total,
          sha256,
          isImage,
          diskName,
        });
        return { file };
      } catch (err) {
        cleanup();
        try { if (existsSync(finalPath)) unlinkSync(finalPath); } catch { /* ignore */ }
        throw err;
      }
    });
  });

  app.get('/api/groups/:id/files', async req => {
    const user = requireUser(req);
    const { id } = z.object({ id: z.string() }).parse(req.params);
    requireMember(id, user);
    return { files: store.listGroupFiles(id) };
  });

  app.get('/api/groups/:id/files/:fileId', async (req, reply) => {
    const user = requireUser(req);
    const { id, fileId } = z.object({ id: z.string(), fileId: z.string() }).parse(req.params);
    requireMember(id, user);
    const q = z.object({ inline: z.string().optional() }).parse(req.query);
    const rec = store.getGroupFile(id, fileId);
    if (!rec) throw new HttpError(404, '文件不存在或已删除');
    // Unattached drafts are only readable by their own uploader.
    if (rec.messageId === null && rec.uploaderUserId !== user.id) {
      throw new HttpError(404, '文件不存在或已删除');
    }
    const blob = groupFileBlobPath(dataDir, id, rec.id);
    if (!existsSync(blob)) throw new HttpError(404, '文件内容已丢失');
    const allowInline = (q.inline === '1' || q.inline === 'true') && rec.isImage;
    reply
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'private, max-age=31536000, immutable')
      .header('content-length', String(rec.size))
      .header('content-type', allowInline ? rec.mime : 'application/octet-stream')
      .header('content-disposition', contentDisposition(allowInline ? 'inline' : 'attachment', rec.name));
    return reply.send(createReadStream(blob));
  });

  app.delete('/api/groups/:id/files/:fileId', async req => {
    const user = requireUser(req);
    const { id, fileId } = z.object({ id: z.string(), fileId: z.string() }).parse(req.params);
    const q = z.object({ draft: z.string().optional() }).parse(req.query);
    requireMember(id, user);
    const rec = store.getGroupFile(id, fileId);
    if (!rec) throw new HttpError(404, '文件不存在');
    const canDelete = rec.uploaderUserId === user.id || (rec.messageId !== null && isGroupAdmin(id, user));
    if (!canDelete) throw new HttpError(403, '只有上传者或群管理员可以删除这个文件');
    // `?draft=1` is used by Composer auto-cleanup (group switch / cancel / unmount)
    // so an in-flight send race can NEVER accidentally delete a committed attachment.
    if ((q.draft === '1' || q.draft === 'true') && rec.messageId !== null) {
      return { ok: true, skipped: true };
    }
    store.deleteGroupFile(id, fileId);
    const blob = groupFileBlobPath(dataDir, id, rec.id);
    rmFileWritable(blob);
    // Also remove Hub-local mirrored read-only copy immediately (and drop the
    // mirror folder if this was the last file in the group).
    if (SAFE_ID.test(id)) {
      const mirrorDir = join(dataDir, 'group-files', id);
      if (rec.diskName && !rec.diskName.includes('/') && !rec.diskName.includes('\\')) {
        rmFileWritable(join(mirrorDir, rec.diskName));
      }
      try {
        if (existsSync(mirrorDir) && readdirSync(mirrorDir).length === 0) rmDirWritable(mirrorDir);
      } catch { /* ignore */ }
    }
    if (rec.messageId !== null) hub.groupChanged(id);
    return { ok: true, group: rec.messageId !== null ? store.getGroup(id, user.id) : undefined };
  });

  // Least-privilege binary download endpoint for paired remote computer nodes:
  // authenticates with the node's Bearer token and verifies the node actually
  // hosts an AI member in this group before streaming raw file bytes.
  app.get('/api/node/groups/:id/files/:fileId', async (req, reply) => {
    const authHeader = String(req.headers.authorization ?? '');
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const node = token ? store.nodeForToken(token) : null;
    if (!node) throw new HttpError(401, '节点未授权');
    if (userOf(node.userId)?.disabled) throw new HttpError(403, '账号已停用');
    const { id, fileId } = z.object({ id: z.string(), fileId: z.string() }).parse(req.params);
    if (!store.nodeHostsGroup(node.id, id)) throw new HttpError(403, '该节点不在这个群聊中');
    const rec = store.getGroupFile(id, fileId);
    if (!rec || rec.messageId === null) throw new HttpError(404, '文件不存在');
    const blob = groupFileBlobPath(dataDir, id, rec.id);
    if (!existsSync(blob)) throw new HttpError(404, '文件内容已丢失');
    reply
      .header('x-content-type-options', 'nosniff')
      .header('x-file-sha256', rec.sha256)
      .header('content-length', String(rec.size))
      .header('content-type', 'application/octet-stream');
    return reply.send(createReadStream(blob));
  });
}
