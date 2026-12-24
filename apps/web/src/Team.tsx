import { useEffect, useState } from 'react';
import type { InviteInfo, JoinMode, JoinPolicy, ShareState, UserInfo } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Avatar } from './parts.tsx';
import { cleanOneLineDesc } from './member-draft.ts';
import { Modal, useSubmit } from './Modals.tsx';

export const ROLE_DESC_PRESETS = ['策划', '服务器开发', '客户端开发', '前端开发', '测试 / QA', '美术', '项目经理'] as const;

const ago = (ts: number) => {
  const s = (Date.now() - ts) / 1000;
  return s < 60 ? '刚刚' : s < 3600 ? `${Math.round(s / 60)} 分钟前` : s < 86400 ? `${Math.round(s / 3600)} 小时前` : new Date(ts).toLocaleDateString('zh-CN');
};
const left = (ts: number) => {
  const h = (ts - Date.now()) / 3600_000;
  return h >= 1 ? `${Math.floor(h)} 小时后失效` : `${Math.max(1, Math.round(h * 60))} 分钟后失效`;
};
const isLocal = (origin: string) => /^https?:\/\/(localhost|127\.|\[::1\])/.test(origin);

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return <button className="btn ghost sm" onClick={async () => { await navigator.clipboard.writeText(text); setDone(true); setTimeout(() => setDone(false), 1500); }}>{done ? '已复制' : '复制'}</button>;
}

// The creator's panel: LAN sharing, invite / reset links, accounts.
export function TeamModal({ onClose }: { onClose: () => void }) {
  const [share, setShare] = useState<ShareState | null>(null);
  const [policy, setPolicy] = useState<JoinPolicy | null>(null);
  const [links, setLinks] = useState<InviteInfo[]>([]);
  const [fresh, setFresh] = useState<{ code: string; kind: 'join' | 'reset'; userId?: string } | null>(null);
  const [base, setBase] = useState('');
  const [editUserId, setEditUserId] = useState<string | null>(null);
  const [editDesc, setEditDesc] = useState('');
  const [editBusy, setEditBusy] = useState(false);
  const [editErr, setEditErr] = useState('');
  const users = useStore(s => s.users);
  const me = useStore(s => s.me)!;

  const loadLinks = async () => setLinks((await api<{ invites: InviteInfo[] }>('GET', '/api/invites')).invites);
  useEffect(() => {
    api<ShareState>('GET', '/api/share').then(setShare).catch(() => {});
    api<JoinPolicy>('GET', '/api/join-policy').then(setPolicy).catch(() => {});
    void loadLinks();
    void actions.loadUsers();
  }, []);

  // Where colleagues should open links: the first real LAN address when this page is on localhost.
  const real = (share?.urls ?? []).filter(u => !u.virtual).map(u => u.url);
  const bases = [...new Set([location.origin, ...real, ...(share?.urls ?? []).map(u => u.url)])];
  const chosen = base && bases.includes(base) ? base : isLocal(location.origin) && real[0] ? real[0] : location.origin;
  const linkFor = (kind: 'join' | 'reset', code: string) => `${chosen}/${kind}/${code}`;

  const [policyBusy, setPolicyBusy] = useState(false);
  const [policyErr, setPolicyErr] = useState('');
  const toggle = useSubmit(async () => { setShare(await api<ShareState>('PUT', '/api/share', { enabled: !share?.enabled })); });
  const setJoinMode = async (mode: JoinMode, regenerate = false) => {
    setPolicyBusy(true); setPolicyErr('');
    try {
      setPolicy(await api<JoinPolicy>('PUT', '/api/join-policy', { mode, ...(regenerate ? { regenerate: true } : {}) }));
    } catch (e) {
      setPolicyErr((e as Error).message);
    } finally {
      setPolicyBusy(false);
    }
  };
  const invite = useSubmit(async () => {
    const { code } = await api<{ code: string }>('POST', '/api/invites');
    setFresh({ code, kind: 'join' });
    await loadLinks();
  });
  const act = async (fn: () => Promise<void>) => { try { await fn(); } catch (e) { alert((e as Error).message); } };
  const resetLink = (u: UserInfo) => act(async () => {
    const { code } = await api<{ code: string }>('POST', `/api/users/${u.id}/reset-link`);
    setFresh({ code, kind: 'reset', userId: u.id });
    await loadLinks();
  });
  const setDisabled = (u: UserInfo, disabled: boolean) => act(async () => {
    if (disabled && !confirm(`停用 ${u.name}？对方会立刻退出登录，之后不能再登录，直到你重新启用。群聊记录保留。`)) return;
    await api('PATCH', `/api/users/${u.id}`, { disabled });
    await actions.loadUsers();
  });
  const startEditDesc = (u: UserInfo) => {
    setEditUserId(u.id);
    setEditDesc(u.description ?? '');
    setEditErr('');
  };
  const saveUserDesc = async (u: UserInfo) => {
    setEditBusy(true); setEditErr('');
    try {
      await api('PATCH', `/api/users/${u.id}`, { description: editDesc.trim() });
      await actions.loadUsers();
      setEditUserId(null);
    } catch (e) {
      setEditErr((e as Error).message);
    } finally {
      setEditBusy(false);
    }
  };
  const revoke = (code: string) => act(async () => {
    await api('DELETE', `/api/invites/${code}`);
    if (fresh?.code === code) setFresh(null);
    await loadLinks();
  });

  return (
    <Modal title="团队" sub="邀请同事、管理加入方式与账号、开启局域网共享。同事用客户端连入后可把各自电脑上的 AI 拉进群协作。" onClose={onClose} wide>
      <section className="team-sec">
        <div className="team-head">
          <h4>局域网共享</h4>
          {share && share.source !== 'env' && (
            <button className={`switch ${share.enabled ? 'on' : ''}`} disabled={toggle.busy} onClick={toggle.run} aria-label="局域网共享"><i /></button>
          )}
        </div>
        {!share ? <div className="muted small">读取中…</div> : !share.enabled ? (
          <div className="muted small">关闭中：只有这台电脑能打开 AgentChat。打开后，同一局域网里的同事可以用这台电脑的局域网地址访问。</div>
        ) : (
          <>
            <div className="muted small">{share.source === 'env' ? '启动时设置了 HOST，一直开启（要关闭请去掉 HOST 重新启动）。' : '已开启，同事可以打开：'}</div>
            {share.urls.filter(u => !u.virtual).map(u => (
              <div key={u.url} className="invite"><code>{u.url}</code><small className="muted">{u.iface}</small><CopyButton text={u.url} /></div>
            ))}
            {share.urls.some(u => u.virtual) && (
              <details className="muted small">
                <summary>虚拟网卡上的地址（虚拟机、WSL 用，其他电脑一般连不上）</summary>
                {share.urls.filter(u => u.virtual).map(u => <div key={u.url}><code>{u.url}</code> {u.iface}</div>)}
              </details>
            )}
            {!share.webBuilt && <div className="warn-box">现在是开发模式（npm run dev），后端没有网页可提供，同事打开上面的地址会看不到界面。请先运行 <code>npm run build</code>，再用 <code>npm start</code> 启动。</div>}
            {share.errors.map(e => <div key={e} className="error">{e}</div>)}
            <div className="muted small">Windows 第一次开启时可能弹出防火墙提示，需要允许 Node.js 访问「专用网络」。连不上时先检查两台电脑是否在同一网络。</div>
          </>
        )}
        {toggle.error && <div className="error">{toggle.error}</div>}
      </section>

      <section className="team-sec">
        <div className="team-head">
          <h4>新成员加入方式</h4>
        </div>
        {!policy ? <div className="muted small">读取中…</div> : (
          <>
            <div className="seg team-policy">
              {([['open', '开放注册（默认）'], ['passcode', '团队口令'], ['invite', '仅限邀请']] as const).map(([m, label]) => (
                <button key={m} type="button" className={policy.mode === m ? 'on' : ''} disabled={policyBusy}
                  onClick={() => policy.mode !== m && void setJoinMode(m)}>{label}</button>
              ))}
            </div>
            <div className="muted small">
              {policy.mode === 'open'
                ? '任何能连上这台服务器的人，在登录页点「创建账号」填用户名和密码即可注册为成员（适合局域网团队）。'
                : policy.mode === 'passcode'
                  ? '同事连上服务器后，在「创建账号」里输入下方团队口令即可注册；全团队共用，随时可重新生成。'
                  : '必须使用下方生成的一次性邀请链接或邀请码才能创建账号（适合公网或严格管控）。'}
            </div>
            {policy.mode === 'passcode' && policy.passcode && (
              <div className="invite">
                <code>{policy.passcode}</code>
                <small className="muted">团队口令</small>
                <CopyButton text={policy.passcode} />
                <button type="button" className="btn ghost sm" disabled={policyBusy} onClick={() => void setJoinMode('passcode', true)}>重新生成</button>
              </div>
            )}
            {policyErr && <div className="error">{policyErr}</div>}
          </>
        )}
      </section>

      <section className="team-sec">
        <div className="team-head">
          <h4>一次性邀请链接</h4>
          <button className="btn primary sm" disabled={invite.busy} onClick={invite.run}>生成邀请链接</button>
        </div>
        {bases.length > 1 && (
          <label className="muted small row">链接使用的地址
            <select value={chosen} onChange={e => setBase(e.target.value)}>{bases.map(b => <option key={b}>{b}</option>)}</select>
          </label>
        )}
        {isLocal(chosen) && <div className="warn-box">链接里的 {new URL(chosen).host} 只在这台电脑上有效。要让其他电脑上的同事加入，先打开上面的「局域网共享」。</div>}
        {invite.error && <div className="error">{invite.error}</div>}
        {links.length === 0 ? <div className="muted small">没有待使用的链接。邀请链接 24 小时内有效、只能用一次。</div> : (
          <ul className="link-list">
            {links.map(l => (
              <li key={l.code} className={fresh?.code === l.code ? 'fresh' : ''}>
                <div className="link-info">
                  <b>{l.kind === 'join' ? '邀请链接' : `${l.userName} 的重置密码链接`}</b>
                  <small>{ago(l.createdAt)}生成 · {left(l.expiresAt)}</small>
                  <code>{linkFor(l.kind, l.code)}</code>
                </div>
                <CopyButton text={linkFor(l.kind, l.code)} />
                <button className="btn ghost sm" onClick={() => revoke(l.code)}>撤销</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="team-sec">
        <div className="team-head"><h4>账号 <small>{users.length} 人</small></h4></div>
        <ul className="people">
          {users.map(u => {
            const editing = editUserId === u.id;
            return (
              <li key={u.id} className={`${u.disabled ? 'off' : ''} ${editing ? 'editing' : ''}`}>
                <div className="p-row">
                  <Avatar m={{ ...u, kind: 'human' }} size="sm" online={u.disabled ? undefined : u.online} />
                  <div className="p-info">
                    <b>{u.name}{u.id === me.id && '（你）'}{u.role === 'owner' && <span className="tag owner">创建者</span>}</b>
                    {u.description && <div className="p-desc" title={u.description}>{u.description}</div>}
                    <small>{u.disabled ? '已停用' : u.online ? '在线' : u.lastSeenAt ? `${ago(u.lastSeenAt)}在线` : '还没登录过'} · {new Date(u.createdAt).toLocaleDateString('zh-CN')} 加入</small>
                  </div>
                  <div className="p-act">
                    <button type="button" className="btn ghost sm" onClick={() => (editing ? setEditUserId(null) : startEditDesc(u))}>
                      {editing ? '收起' : '职能'}
                    </button>
                    {u.role !== 'owner' && (
                      <>
                        {!u.disabled && <button className="btn ghost sm" onClick={() => resetLink(u)}>重置密码</button>}
                        <button className={`btn ghost sm ${u.disabled ? '' : 'danger'}`} onClick={() => setDisabled(u, !u.disabled)}>{u.disabled ? '启用' : '停用'}</button>
                      </>
                    )}
                  </div>
                </div>
                {editing && (
                  <div className="p-edit-box">
                    <div className="p-edit-row">
                      <input type="text" maxLength={200} value={editDesc}
                        placeholder="默认职能说明，如：游戏策划（需求与配置表）"
                        onChange={e => setEditDesc(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing && !editBusy) void saveUserDesc(u); }} />
                      <button type="button" className="btn primary sm" disabled={editBusy} onClick={() => void saveUserDesc(u)}>保存</button>
                      <button type="button" className="btn ghost sm" disabled={editBusy} onClick={() => setEditUserId(null)}>取消</button>
                    </div>
                    <div className="role-chips">
                      {ROLE_DESC_PRESETS.map(p => (
                        <button key={p} type="button" className={`chip-btn ${editDesc.trim() === p ? 'primary-chip' : ''}`}
                          onClick={() => setEditDesc(p)}>{p}</button>
                      ))}
                    </div>
                    {editErr && <div className="error">{editErr}</div>}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        <div className="muted small">设置默认职能后，成员进任何群都会自动带给群主和 AI（帮群主精准分辨谁是策划、谁是程序）。「重置密码」生成一个一次性链接发给对方。</div>
      </section>

      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}

// Everyone: profile role/specialty description, change password, sign out elsewhere, sign out.
export function AccountPane() {
  const me = useStore(s => s.me);
  const [profileDesc, setProfileDesc] = useState(() => me?.description ?? '');
  const [profileNote, setProfileNote] = useState('');
  const [oldPassword, setOld] = useState('');
  const [newPassword, setNew] = useState('');
  const [confirm2, setConfirm] = useState('');
  const [note, setNote] = useState('');

  useEffect(() => {
    setProfileDesc(me?.description ?? '');
  }, [me?.description]);

  const saveProfile = useSubmit(async () => {
    setProfileNote('');
    const u = await actions.updateMyProfile(cleanOneLineDesc(profileDesc));
    setProfileDesc(u.description ?? '');
    setProfileNote('已保存，进任何群都会自动带给群主与 AI。');
  });
  const change = useSubmit(async () => {
    if (newPassword !== confirm2) throw new Error('两次输入的新密码不一样');
    await api('POST', '/api/me/password', { oldPassword, newPassword });
    setOld(''); setNew(''); setConfirm('');
    setNote('密码已修改，其他设备上的登录已退出。');
  });
  const others = useSubmit(async () => {
    const { ended } = await api<{ ended: number }>('POST', '/api/me/logout-others');
    setNote(ended ? `已退出其他 ${ended} 处登录。` : '没有其他设备上的登录。');
  });
  const signOut = useSubmit(async () => {
    await api('POST', '/api/logout');
    location.reload();
  });
  const profileDirty = cleanOneLineDesc(profileDesc) !== cleanOneLineDesc(me?.description ?? '');
  return (
    <div className="account-pane">
      <section className="profile-box">
        <h4>个人职能与介绍{me ? <small className="muted"> · {me.name}</small> : null}</h4>
        <p className="muted small">填一次，进所有群时群主和 AI 都能看到你的职能（如策划、服务端、客户端），在单个群里也可以随时改群昵称或覆写说明。</p>
        <form className="profile-form" onSubmit={e => { e.preventDefault(); void saveProfile.run(); }}>
          <div className="p-edit-row">
            <input type="text" maxLength={200} value={profileDesc}
              placeholder="例如：游戏策划，负责玩法需求与配置表"
              onChange={e => { setProfileDesc(e.target.value); setProfileNote(''); }}
              onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault(); }} />
            <button className="btn primary" disabled={saveProfile.busy || !profileDirty}>保存职能</button>
          </div>
          <div className="role-chips">
            {ROLE_DESC_PRESETS.map(p => (
              <button key={p} type="button" className={`chip-btn ${profileDesc.trim() === p ? 'primary-chip' : ''}`}
                onClick={() => { setProfileDesc(p); setProfileNote(''); }}>{p}</button>
            ))}
          </div>
          {saveProfile.error && <div className="error">{saveProfile.error}</div>}
          {profileNote && <div className="ok-box">{profileNote}</div>}
        </form>
      </section>

      <section className="account-sec">
        <h4>修改密码</h4>
        <form className="form" onSubmit={e => { e.preventDefault(); void change.run(); }}>
          <label>当前密码<input type="password" value={oldPassword} autoComplete="current-password" onChange={e => setOld(e.target.value)} /></label>
          <label>新密码<input type="password" value={newPassword} autoComplete="new-password" onChange={e => setNew(e.target.value)} placeholder="至少 8 位" /></label>
          <label>确认新密码<input type="password" value={confirm2} autoComplete="new-password" onChange={e => setConfirm(e.target.value)} /></label>
          {change.error && <div className="error">{change.error}</div>}
          <button className="btn primary" disabled={change.busy || !oldPassword || !newPassword || !confirm2}>修改密码</button>
        </form>
      </section>
      {note && <div className="ok-box">{note}</div>}
      {(others.error || signOut.error) && <div className="error">{others.error || signOut.error}</div>}
      <section className="account-sessions">
        <h4>登录会话</h4>
        <div className="row">
          <button type="button" className="btn ghost" disabled={others.busy} onClick={others.run}>退出其他设备上的登录</button>
          <button type="button" className="btn ghost danger" disabled={signOut.busy} onClick={signOut.run}>退出登录</button>
        </div>
      </section>
    </div>
  );
}
