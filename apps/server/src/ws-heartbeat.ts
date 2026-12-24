import type { WebSocket } from 'ws';

// Periodic WebSocket ping/pong keepalive so half-open TCP drops (sleep, Wi-Fi
// switches, NAT idle timeouts) are detected and cleaned up instead of hanging.
export const DEFAULT_HEARTBEAT_MS = 30_000;

export function attachHeartbeat(ws: WebSocket, intervalMs = DEFAULT_HEARTBEAT_MS): () => void {
  if (intervalMs <= 0 || typeof ws.ping !== 'function') return () => {};
  let alive = true;
  const markAlive = () => { alive = true; };
  ws.on('pong', markAlive);
  ws.on('ping', markAlive);
  ws.on('message', markAlive);

  const timer = setInterval(() => {
    if (ws.readyState !== ws.OPEN) {
      clearInterval(timer);
      return;
    }
    if (!alive) {
      clearInterval(timer);
      ws.terminate();
      return;
    }
    alive = false;
    try { ws.ping(); } catch { clearInterval(timer); ws.terminate(); }
  }, intervalMs);
  timer.unref?.();

  const stop = () => {
    clearInterval(timer);
    ws.off('pong', markAlive);
    ws.off('ping', markAlive);
    ws.off('message', markAlive);
    ws.off('close', stop);
  };
  ws.on('close', stop);
  return stop;
}
