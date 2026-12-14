import { useState, type FormEvent } from 'react';
import type { User } from '@agentchat/shared';
import { api } from './api.ts';
import { desktop } from './desktop.ts';

type Mode =
  | { kind: 'setup' }
  | { kind: 'login'; notice?: string }
  | { kind: 'join'; code: string }
  | { kind: 'reset'; code: string; userName: string };

export function AuthScreen({ mode, onDone }: { mode: Mode; onDone: (u: User) => void }) {
  const [name, setName] = useState(mode.kind === 'reset' ? mode.userName : '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const newPassword = mode.kind !== 'login';

  const title = { setup: '初始化 AgentChat', login: '登录', join: '加入 AgentChat', reset: '设置新密码' }[mode.kind];
  const hint = {
    setup: '你将成为创建者：管理工作区、群聊与权限审批。',
    login: '使用你的用户名和密码登录。',
    join: '你收到了一个邀请。设置用户名和密码即可加入。',
    reset: '创建者为你生成了重置密码的链接。设置新密码后，你在其他设备上的登录都会退出。',
  }[mode.kind];

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (newPassword && password !== confirm) { setError('两次输入的密码不一样'); return; }
    setBusy(true); setError('');
    try {
      const { user } = mode.kind === 'reset'
        ? await api<{ user: User }>('POST', `/api/reset/${mode.code}`, { password })
        : await api<{ user: User }>('POST', mode.kind === 'setup' ? '/api/setup' : mode.kind === 'login' ? '/api/login' : `/api/invites/${mode.code}/redeem`, { name, password });
      if (mode.kind === 'join' || mode.kind === 'reset') history.replaceState(null, '', '/');
      onDone(user);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <div className="brand">AgentChat</div>
        <h2>{title}</h2>
        <p className="muted">{hint}</p>
        {mode.kind === 'login' && mode.notice && <div className="warn-box">{mode.notice}</div>}
        <label>用户名<input autoFocus={mode.kind !== 'reset'} value={name} disabled={mode.kind === 'reset'}
          onChange={e => setName(e.target.value)} placeholder="例如 alice 或 策划-小王" /></label>
        <label>{newPassword ? '新密码' : '密码'}<input type="password" autoFocus={mode.kind === 'reset'} value={password}
          onChange={e => setPassword(e.target.value)} placeholder={newPassword ? '至少 8 位' : ''} /></label>
        {newPassword && <label>确认密码<input type="password" value={confirm} onChange={e => setConfirm(e.target.value)} /></label>}
        {error && <div className="error">{error}</div>}
        <button className="btn primary block" disabled={busy || !name || !password || (newPassword && !confirm)}>{busy ? '请稍候…' : title}</button>
        {desktop?.openConnect && <button type="button" className="link-btn auth-switch" onClick={() => desktop!.openConnect!()}>
          不是这个服务器？连接其他服务器（现在是 {location.host}）</button>}
      </form>
    </div>
  );
}

export type { Mode as AuthMode };
