import type { ServerEvent } from '@agentchat/shared';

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
