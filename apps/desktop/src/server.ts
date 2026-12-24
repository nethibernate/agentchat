import { utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'node:path';
import { paths } from './paths.ts';

// This computer's own AgentChat: the same server as `npm start`, in a
// utility process. Its database lives in the app's user-data folder.

export const resourceEnv = (): Record<string, string> => ({
  AGENTCHAT_WEB_DIST: paths.web,
  AGENTCHAT_THEMES_DIR: paths.themes,
  AGENTCHAT_BUILTIN_DIR: paths.builtin,
  AGENTCHAT_USER_DATA: paths.data(),
});

export interface LocalServer {
  origin: string;
  port: number;
  serverId?: string;
  proc: UtilityProcess;
  localCall<T = unknown>(op: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
}

export function startServer(onExit: (code: number) => void, onModelsChanged?: () => void): Promise<LocalServer> {
  const proc = utilityProcess.fork(paths.serverScript, [], {
    serviceName: 'AgentChat server',
    stdio: 'pipe',
    env: {
      ...process.env,
      ...resourceEnv(),
      AGENTCHAT_DB: join(paths.data(), 'agentchat.db'),
      PORT: process.env.AGENTCHAT_PORT ?? '8787',
      AGENTCHAT_ANY_PORT: '1',
    },
  });
  const tail: string[] = [];
  const keep = (b: Buffer) => { process.stdout.write(b); tail.push(b.toString()); if (tail.length > 40) tail.shift(); };
  proc.stdout?.on('data', keep);
  proc.stderr?.on('data', keep);

  const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let seq = 0;
  let exited = false;

  const localCall = <T = unknown>(op: string, payload: Record<string, unknown> = {}, timeoutMs = 35_000): Promise<T> => {
    if (exited) return Promise.reject(new Error('本机服务已退出'));
    const id = String(++seq);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('本机检测超时，请稍后重试'));
      }, timeoutMs);
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      proc.postMessage({ type: 'local', id, op, payload });
    });
  };

  return new Promise((ok, fail) => {
    let ready = false;
    proc.on('message', (raw: unknown) => {
      const m = raw as { type?: string; port?: number; serverId?: string; id?: string; ok?: boolean; result?: unknown; error?: string } | null;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'local.modelsChanged') {
        onModelsChanged?.();
        return;
      }
      if (m.type === 'local.res' && m.id) {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(m.error || '本机操作失败'));
        return;
      }
      if (m.type !== 'ready' || ready) return;
      ready = true;
      const port = Number(m.port);
      ok({
        origin: `http://127.0.0.1:${port}`,
        port,
        serverId: typeof m.serverId === 'string' ? m.serverId : undefined,
        proc,
        localCall,
      });
    });
    proc.on('exit', code => {
      exited = true;
      const err = new Error(`本机服务已退出（退出码 ${code}）`);
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(err); }
      pending.clear();
      if (!ready) fail(new Error(`本机服务没能启动（退出码 ${code}）\n${tail.join('').slice(-2000)}`));
      else onExit(code);
    });
  });
}
