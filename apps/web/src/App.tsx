import { useEffect, useState } from 'react';
import type { User } from '@agentchat/shared';
import { api, ApiError, connect, SIGNED_OUT } from './api.ts';
import { actions, getState, useStore } from './store.ts';
import { AuthScreen, type AuthMode } from './Auth.tsx';
import { Shell } from './Shell.tsx';
import { ThemeProvider } from './theme/ThemeProvider.tsx'; 

export function App() {
  const me = useStore(s => s.me);
  const [mode, setMode] = useState<AuthMode | null>(null);

  // Decide which screen to show on first load.
  useEffect(() => {
    const link = location.pathname.match(/^\/(join|reset)\/([\w-]+)/);
    (async () => {
      if (link) {
        // Check the link before asking for a password.
        try {
          const info = await api<{ kind: 'join' | 'reset'; userName: string | null }>('GET', `/api/links/${link[2]}`);
          return setMode(info.kind === 'reset' ? { kind: 'reset', code: link[2]!, userName: info.userName ?? '' } : { kind: 'join', code: link[2]! });
        } catch (e) {
          history.replaceState(null, '', '/');
          return setMode({ kind: 'login', notice: (e as Error).message });
        }
      }
      const { needsSetup } = await api<{ needsSetup: boolean }>('GET', '/api/setup');
      if (needsSetup) { actions.setMe(null); return setMode({ kind: 'setup' }); }
      try {
        actions.setMe((await api<{ user: User }>('GET', '/api/me')).user);
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) { actions.setMe(null); setMode({ kind: 'login' }); }
        else throw e;
      }
    })();
  }, []);

  // The server ended this session (account disabled, password reset, signed
  // out from another device): back to the login screen.
  useEffect(() => {
    const out = () => {
      if (!getState().me) return;
      actions.setMe(null);
      setMode({ kind: 'login', notice: '你已退出登录：密码已修改、账号被停用，或在其他设备上退出了所有登录。' });
    };
    window.addEventListener(SIGNED_OUT, out);
    return () => window.removeEventListener(SIGNED_OUT, out);
  }, []);

  // Once logged in: load data and keep a live socket.
  useEffect(() => {
    if (!me) return;
    const stop = connect(actions.onEvent, actions.setOnline, () => { actions.loadAll(); });
    const onVisible = () => { const g = getState().activeGroup; if (g) actions.markRead(g); };
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => actions.loadUsers().catch(() => {}), 30000);
    return () => { stop(); document.removeEventListener('visibilitychange', onVisible); clearInterval(timer); };
  }, [me]);

  // Unread total in the tab title.
  const unread = useStore(s => s.groups.reduce((n, g) => n + g.unread, 0));
  useEffect(() => { document.title = unread ? `(${unread}) AgentChat` : 'AgentChat'; }, [unread]);

  return (
    <>
      <ThemeProvider />
      {me ? <Shell />
        : !mode ? <div className="auth muted">加载中…</div>
        : <AuthScreen key={mode.kind} mode={mode} onDone={u => { setMode(null); actions.setMe(u); }} />}
    </>
  );
}
