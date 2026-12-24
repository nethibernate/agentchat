import { useEffect, useRef, useState } from 'react';
import type { JoinMode, SetupInfo, User } from '@agentchat/shared';
import { api, ApiError, connect, SIGNED_OUT } from './api.ts';
import { actions, getState, useStore } from './store.ts';
import { AuthScreen, type AuthMode } from './Auth.tsx';
import { Modal } from './Modals.tsx';
import { UpdatePane } from './Settings.tsx';
import { Shell } from './Shell.tsx';
import { ThemeProvider } from './theme/ThemeProvider.tsx';
import { desktop } from './desktop.ts';

export function App() {
  const me = useStore(s => s.me);
  const [mode, setMode] = useState<AuthMode | null>(null);
  const [bootTick, setBootTick] = useState(0);
  const [authUpdateOpen, setAuthUpdateOpen] = useState(false);
  const joinModeRef = useRef<JoinMode>('open');

  // Allow opening the update panel from the tray even while on the login screen.
  useEffect(() => {
    if (me) { setAuthUpdateOpen(false); return; }
    return desktop?.onOpenUpdate?.(() => setAuthUpdateOpen(true));
  }, [me]);

  const refreshSetupJoinMode = () => {
    api<SetupInfo>('GET', '/api/setup')
      .then(s => {
        const jm = s.joinMode ?? 'open';
        joinModeRef.current = jm;
        setMode(cur => (cur?.kind === 'login' ? { ...cur, joinMode: jm } : cur));
      })
      .catch(() => {});
  };

  // Decide which screen to show on first load (and on manual retry).
  useEffect(() => {
    let live = true;
    const link = location.pathname.match(/^\/(join|reset)\/([\w-]+)/);
    (async () => {
      try {
        const setup = await api<SetupInfo>('GET', '/api/setup');
        if (!live) return;
        joinModeRef.current = setup.joinMode ?? 'open';
        if (setup.needsSetup) {
          if (link) history.replaceState(null, '', '/');
          actions.setMe(null);
          return setMode(setup.allowSetup ? { kind: 'setup' } : { kind: 'uninitialized' });
        }
        if (link) {
          // Check the link before asking for a password.
          try {
            const info = await api<{ kind: 'join' | 'reset'; userName: string | null }>('GET', `/api/links/${link[2]}`);
            if (!live) return;
            return setMode(info.kind === 'reset'
              ? { kind: 'reset', code: link[2]!, userName: info.userName ?? '' }
              : { kind: 'join', code: link[2]!, joinMode: joinModeRef.current });
          } catch (e) {
            if (!live) return;
            if (e instanceof ApiError && e.status < 500) {
              history.replaceState(null, '', '/');
              return setMode({ kind: 'login', joinMode: joinModeRef.current, notice: e.message });
            }
            throw e;
          }
        }
        try {
          const { user } = await api<{ user: User }>('GET', '/api/me');
          if (!live) return;
          actions.setMe(user);
        } catch (e) {
          if (!live) return;
          if (e instanceof ApiError && e.status === 401) {
            actions.setMe(null);
            setMode({ kind: 'login', joinMode: joinModeRef.current });
          } else {
            throw e;
          }
        }
      } catch (e) {
        if (!live) return;
        actions.setMe(null);
        setMode({
          kind: 'load-error',
          message: (e as Error)?.message || '连不上服务器，请检查网络或确认服务端正在运行。',
        });
      }
    })();
    return () => { live = false; };
  }, [bootTick]);

  // The server ended this session (account disabled, password reset, signed
  // out from another device): back to the login screen with fresh joinMode.
  useEffect(() => {
    const out = () => {
      if (!getState().me) return;
      actions.setMe(null);
      setMode({ kind: 'login', joinMode: joinModeRef.current, notice: '你已退出登录：密码已修改、账号被停用，或在其他设备上退出了所有登录。' });
      refreshSetupJoinMode();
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

  // In the desktop app on a remote Hub, automatically pair this computer as a
  // node (with zero allowedDirs by default) unless the user manually disconnected it.
  // Also self-heals if the Hub removed/reset this user's old node, while never
  // overwriting a node paired under another account on the same machine.
  useEffect(() => {
    if (!me || !desktop) return;
    let live = true;
    (async () => {
      try {
        const st = await desktop.node.status();
        if (!live || !st || st.autoPairOff) return;
        const otherAccount = st.paired && !!st.userId && st.userId !== me.id;
        if (otherAccount) return;
        const needRepair = st.paired && st.state === 'refused' && st.refusedWhy === 'removed';
        if (st.paired && !needRepair) return;
        const { code } = await api<{ code: string }>('POST', '/api/nodes/pairing', { name: st.name || st.suggestedName });
        if (!live) return;
        await desktop.node.pair(code, me.id);
        await actions.loadNodes();
        actions.toast({
          kind: 'ok',
          modal: 'computers',
          title: needRepair ? '本机节点已重新连上' : '本机节点已自动连上',
          body: needRepair
            ? '检测到原节点在服务端已失效，已自动为你重新配对这台电脑。'
            : '进群点「添加成员」即可直接拉入你的 AI；点此可调整默认防护设置与放行目录。',
        });
      } catch { /* non-fatal: user can still pair manually in Computers */ }
    })();
    return () => { live = false; };
  }, [me?.id]);

  // Unread total in the tab title.
  const unread = useStore(s => s.groups.reduce((n, g) => n + g.unread, 0));
  useEffect(() => { document.title = unread ? `(${unread}) AgentChat` : 'AgentChat'; }, [unread]);

  const switchToLogin = () => {
    history.replaceState(null, '', '/');
    setMode({ kind: 'login', joinMode: joinModeRef.current });
    refreshSetupJoinMode();
  };

  return (
    <>
      <ThemeProvider />
      {me ? <Shell />
        : !mode ? <div className="auth muted">加载中…</div>
        : <AuthScreen
            key={mode.kind}
            mode={mode}
            onDone={u => { setMode(null); actions.setMe(u); }}
            onRetry={() => { setMode(null); setBootTick(t => t + 1); }}
            onSwitchToLogin={switchToLogin}
          />}
      {!me && authUpdateOpen && (
        <Modal title="检查更新" onClose={() => setAuthUpdateOpen(false)} wide>
          <UpdatePane />
          <div className="modal-foot"><button className="btn primary" onClick={() => setAuthUpdateOpen(false)}>完成</button></div>
        </Modal>
      )}
    </>
  );
}
