import { utilityProcess, type UtilityProcess } from 'electron';
import { join } from 'node:path';
import { paths } from './paths.ts';

// This computer's own AgentChat: the same server as `npm start`, in a
// utility process. Its database lives in the app's user-data folder.

export const resourceEnv = (): Record<string, string> => ({
  AGENTCHAT_WEB_DIST: paths.web,
  AGENTCHAT_THEMES_DIR: paths.themes,
  AGENTCHAT_BUILTIN_DIR: paths.builtin,
});

export interface LocalServer { origin: string; port: number; serverId?: string; proc: UtilityProcess }

export function startServer(onExit: (code: number) => void): Promise<LocalServer> {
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
  return new Promise((ok, fail) => {
    let ready = false;
    proc.on('message', (m: { type?: string; port?: number; serverId?: string }) => {
      if (m?.type !== 'ready' || ready) return;
      ready = true;
      const port = Number(m.port);
      ok({
        origin: `http://127.0.0.1:${port}`,
        port,
        serverId: typeof m.serverId === 'string' ? m.serverId : undefined,
        proc,
      });
    });
    proc.on('exit', code => {
      if (!ready) fail(new Error(`本机服务没能启动（退出码 ${code}）\n${tail.join('').slice(-2000)}`));
      else onExit(code);
    });
  });
}
