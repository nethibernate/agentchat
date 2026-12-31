import type { GroupFileInfo, ServerEvent } from '@agentchat/shared';

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// Fired when the server no longer accepts this browser's session (account
// disabled, password reset elsewhere, signed out from another device).
export const SIGNED_OUT = 'agentchat:signed-out';
const signedOut = () => window.dispatchEvent(new Event(SIGNED_OUT));

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && path !== '/api/me' && path !== '/api/login') signedOut();
    throw new ApiError(res.status, data.error ?? `请求失败 (${res.status})`);
  }
  return data as T;
}

// Decode raw bytes of a Markdown attachment: supports UTF-8 (with or without
// BOM), UTF-16LE/BE (e.g. Windows PowerShell Out-File), and GBK/GB18030
// (Windows ANSI editors), while rejecting binary files renamed to `.md`.
export function decodeMarkdownBytes(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (bytes.length === 0) return '';
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes).replace(/^\uFEFF/, '');
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes).replace(/^\uFEFF/, '');
  }
  const probe = Math.min(bytes.length, 8192);
  for (let i = 0; i < probe; i++) {
    if (bytes[i] === 0x00) {
      throw new Error('该文件包含二进制内容，无法作为 Markdown 文本预览，请下载查看');
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('gb18030').decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      return new TextDecoder('utf-8').decode(bytes).replace(/^\uFEFF/, '');
    }
  }
}

// Fetch a group file attachment as decoded text (used for in-app Markdown preview).
export async function fetchGroupFileText(groupId: string, fileId: string, signal?: AbortSignal): Promise<string> {
  const url = `/api/groups/${encodeURIComponent(groupId)}/files/${encodeURIComponent(fileId)}`;
  const res = await fetch(url, { credentials: 'same-origin', signal });
  if (!res.ok) {
    if (res.status === 401) signedOut();
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, (data as { error?: string }).error ?? `读取文件失败 (${res.status})`);
  }
  return decodeMarkdownBytes(await res.arrayBuffer());
}

// Stream a raw file upload to the Hub with progress callbacks and cancellation (supports up to 50 MB).
export function uploadGroupFile(
  groupId: string,
  file: File,
  name: string,
  onProgress?: (pct: number) => void,
  signal?: AbortSignal,
): Promise<GroupFileInfo> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ApiError(0, '上传已取消'));
      return;
    }
    const xhr = new XMLHttpRequest();
    const onAbort = () => xhr.abort();
    const cleanup = () => signal?.removeEventListener('abort', onAbort);
    signal?.addEventListener('abort', onAbort, { once: true });
    const url = `/api/groups/${encodeURIComponent(groupId)}/files?name=${encodeURIComponent(name || file.name || 'file')}`;
    xhr.open('POST', url, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('content-type', 'application/octet-stream');
    xhr.upload.onprogress = ev => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
      }
    };
    xhr.onerror = () => { cleanup(); reject(new ApiError(0, '上传失败，请检查网络连接')); };
    xhr.onabort = () => { cleanup(); reject(new ApiError(0, '上传已取消')); };
    xhr.onload = () => {
      cleanup();
      let data: any = {};
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300 && data?.file) {
        onProgress?.(100);
        resolve(data.file as GroupFileInfo);
        return;
      }
      if (xhr.status === 401) signedOut();
      reject(new ApiError(xhr.status, data?.error ?? `上传失败 (${xhr.status})`));
    };
    xhr.send(file);
  });
}

// Reconnecting WebSocket. Calls onOpen after every (re)connect so the caller
// can refetch anything it may have missed while disconnected.
export function connect(onEvent: (e: ServerEvent) => void, onStatus: (online: boolean) => void, onOpen: () => void) {
  let ws: WebSocket | null = null;
  let stopped = false;
  let delay = 500;
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/ws`);
    ws.onopen = () => { delay = 500; onStatus(true); onOpen(); };
    ws.onmessage = ev => onEvent(JSON.parse(ev.data) as ServerEvent);
    ws.onclose = ev => {
      onStatus(false);
      // 4401: the server signed this session out; reconnecting cannot help.
      if (ev.code === 4401) { stopped = true; signedOut(); return; }
      if (!stopped) setTimeout(open, (delay = Math.min(delay * 2, 10000)));
    };
  };
  open();
  return () => { stopped = true; ws?.close(); };
}
