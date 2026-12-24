import { useEffect, useState, type FormEvent } from 'react';
import type { JoinMode, SetupInfo, User } from '@agentchat/shared';
import { api, ApiError } from './api.ts';
import { desktop, type DesktopServerInfo } from './desktop.ts';
import { Icon } from './Icon.tsx';

type Mode =
  | { kind: 'setup' }
  | { kind: 'uninitialized' }
  | { kind: 'load-error'; message: string }
  | { kind: 'login'; joinMode: JoinMode; notice?: string }
  | { kind: 'join'; code: string; joinMode: JoinMode }
  | { kind: 'reset'; code: string; userName: string };

export function AuthScreen({
  mode,
  onDone,
  onRetry,
  onSwitchToLogin,
}: {
  mode: Mode;
  onDone: (u: User) => void;
  onRetry?: () => void;
  onSwitchToLogin?: () => void;
}) {
  // On a normal server (mode.kind === 'login'), users can freely switch between Login and Create Account.
  const [tab, setTab] = useState<'login' | 'register'>('login');
  const [name, setName] = useState(mode.kind === 'reset' ? mode.userName : '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [passcode, setPasscode] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [server, setServer] = useState<DesktopServerInfo | null>(null);
  const propJoinMode: JoinMode = mode.kind === 'login' || mode.kind === 'join' ? mode.joinMode : 'open';
  const [liveJoinMode, setLiveJoinMode] = useState<JoinMode>(propJoinMode);

  useEffect(() => { setLiveJoinMode(propJoinMode); }, [propJoinMode]);

  useEffect(() => {
    desktop?.serverInfo?.().then(setServer).catch(() => {});
  }, []);

  const refreshJoinMode = () => {
    api<SetupInfo>('GET', '/api/setup')
      .then(s => { if (s.joinMode) setLiveJoinMode(s.joinMode); })
      .catch(() => {});
  };

  const serverLabel = server ? server.label : location.host;

  if (mode.kind === 'load-error') {
    return (
      <div className="auth">
        <div className="auth-card">
          <div className="auth-top">
            <span className="auth-server" title={server?.origin ?? location.origin}>
              <Icon name="monitor" /><span>{serverLabel}</span>
            </span>
            {desktop?.openConnect && (
              <button type="button" className="link-btn" onClick={() => desktop!.openConnect!()}>切换服务器</button>
            )}
          </div>
          <div className="brand">AgentChat</div>
          <h2>连接服务器失败</h2>
          <div className="error">{mode.message}</div>
          <div className="auth-actions">
            <button type="button" className="btn primary block" onClick={() => (onRetry ? onRetry() : location.reload())}>重试</button>
            {desktop?.openConnect && (
              <button type="button" className="btn ghost block" onClick={() => desktop!.openConnect!()}>返回选择服务器</button>
            )}
          </div>
        </div>
      </div>
    );
  }

  if (mode.kind === 'uninitialized') {
    return (
      <div className="auth">
        <div className="auth-card">
          <div className="auth-top">
            <span className="auth-server" title={server?.origin ?? location.origin}>
              <Icon name="monitor" /><span>{serverLabel}</span>
            </span>
            {desktop?.openConnect && (
              <button type="button" className="link-btn" onClick={() => desktop!.openConnect!()}>切换服务器</button>
            )}
          </div>
          <div className="brand">AgentChat</div>
          <h2>服务器尚未初始化</h2>
          <div className="warn-box">
            这台服务器还没有创建管理员账号，不能从远端完成首次初始化。请先在服务器本机打开 AgentChat 完成初始化，再从这里连接。
          </div>
          {desktop?.openConnect ? (
            <button type="button" className="btn primary block" onClick={() => desktop!.openConnect!()}>返回选择服务器</button>
          ) : (
            <button type="button" className="btn primary block" onClick={() => location.reload()}>刷新重试</button>
          )}
        </div>
      </div>
    );
  }

  const isRegisterTab = mode.kind === 'login' && tab === 'register';
  const effectiveKind = isRegisterTab ? 'register' : mode.kind;
  const newPassword = effectiveKind !== 'login';
  const joinMode: JoinMode = liveJoinMode;

  const title = {
    setup: '初始化本机 AgentChat',
    login: '登录',
    register: '创建账号',
    join: '通过邀请加入',
    reset: '设置新密码',
  }[effectiveKind];

  const hint = {
    setup: '创建第一个管理员（创建者）账号，完成后即可开始使用或开启局域网共享。',
    login: '输入你的用户名和密码登录。',
    register: joinMode === 'open'
      ? '创建一个新成员账号，注册后自动登录进入。'
      : joinMode === 'passcode'
        ? '输入用户名、密码和服务器创建者提供的团队口令。'
        : '这个服务器仅限邀请加入，请填入创建者发来的邀请链接或邀请码。',
    join: '你收到了一个邀请链接。设置用户名和密码即可加入。',
    reset: '创建者为你生成了重置密码的链接。设置新密码后，你在其他设备上的登录都会退出。',
  }[effectiveKind];

  const needPasscode = isRegisterTab && joinMode === 'passcode';
  const needInvite = isRegisterTab && joinMode === 'invite';

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword && password !== confirm) { setError('两次输入的密码不一样'); return; }
    setBusy(true); setError('');
    try {
      let user: User;
      if (mode.kind === 'reset') {
        user = (await api<{ user: User }>('POST', `/api/reset/${mode.code}`, { password })).user;
      } else if (mode.kind === 'setup') {
        user = (await api<{ user: User }>('POST', '/api/setup', { name, password })).user;
      } else if (mode.kind === 'join') {
        user = (await api<{ user: User }>('POST', `/api/invites/${mode.code}/redeem`, { name, password })).user;
      } else if (isRegisterTab) {
        user = (await api<{ user: User }>('POST', '/api/register', {
          name,
          password,
          ...(needPasscode ? { passcode } : {}),
          ...(needInvite ? { inviteCode } : {}),
        })).user;
      } else {
        user = (await api<{ user: User }>('POST', '/api/login', { name, password })).user;
      }
      if (mode.kind === 'join' || mode.kind === 'reset') history.replaceState(null, '', '/');
      onDone(user);
    } catch (err) {
      setError((err as Error).message);
      if (isRegisterTab && err instanceof ApiError && err.status === 403) {
        refreshJoinMode();
      }
    } finally {
      setBusy(false);
    }
  };

  const canSubmit = !busy
    && !!name.trim()
    && !!password
    && (!newPassword || !!confirm)
    && (!needPasscode || !!passcode.trim())
    && (!needInvite || !!inviteCode.trim());

  const switchTab = (next: 'login' | 'register') => {
    setTab(next);
    setError('');
    setConfirm('');
    if (next === 'register') refreshJoinMode();
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <div className="auth-top">
          <span className="auth-server" title={server?.origin ?? location.origin}>
            <Icon name="monitor" /><span>{serverLabel}</span>
          </span>
          {desktop?.openConnect && (
            <button type="button" className="link-btn" onClick={() => desktop!.openConnect!()}>切换服务器</button>
          )}
        </div>
        <div className="brand">AgentChat</div>
        {mode.kind === 'login' ? (
          <div className="seg auth-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'login'} className={tab === 'login' ? 'on' : ''} onClick={() => switchTab('login')}>登录</button>
            <button type="button" role="tab" aria-selected={tab === 'register'} className={tab === 'register' ? 'on' : ''} onClick={() => switchTab('register')}>创建账号</button>
          </div>
        ) : (
          <h2>{title}</h2>
        )}
        <p className="muted">{hint}</p>
        {mode.kind === 'login' && tab === 'login' && mode.notice && <div className="warn-box">{mode.notice}</div>}
        <label>用户名
          <input autoFocus={mode.kind !== 'reset'} value={name} disabled={mode.kind === 'reset'}
            onChange={e => setName(e.target.value)} placeholder="例如 alice 或 策划-小王" />
        </label>
        <label>{newPassword ? '设置密码' : '密码'}
          <input type="password" autoFocus={mode.kind === 'reset'} value={password}
            onChange={e => setPassword(e.target.value)} placeholder={newPassword ? '至少 8 位' : ''} />
        </label>
        {newPassword && (
          <label>确认密码
            <input type="password" value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="再输入一次密码" />
          </label>
        )}
        {needPasscode && (
          <label>团队口令
            <input value={passcode} onChange={e => setPasscode(e.target.value)} placeholder="例如 ABC-123（向创建者获取）" autoComplete="off" />
          </label>
        )}
        {needInvite && (
          <label>邀请码或邀请链接
            <input value={inviteCode} onChange={e => setInviteCode(e.target.value)} placeholder="粘贴整条 /join/... 链接或邀请码" autoComplete="off" />
          </label>
        )}
        {error && <div className="error">{error}</div>}
        <button className="btn primary block" disabled={!canSubmit}>{busy ? '请稍候…' : title}</button>
        {mode.kind === 'join' && (
          <button
            type="button"
            className="link-btn auth-switch"
            onClick={() => {
              if (onSwitchToLogin) onSwitchToLogin();
              else { history.replaceState(null, '', '/'); location.reload(); }
            }}
          >
            已有账号？直接登录
          </button>
        )}
      </form>
    </div>
  );
}

export type { Mode as AuthMode };
