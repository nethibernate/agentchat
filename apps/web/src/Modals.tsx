import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDefInfo, AgentModel, Catalog, DefLibrary, Group, Runtime, Workspace } from '@agentchat/shared';
import { CAPTAIN_DEF, DEF_SCOPE_LABEL, DOC_LIMITS, PERMISSION_TIERS, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Avatar } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop } from './desktop.ts';
import { TagChips } from './Models.tsx';

// The add-member picker groups models by the program that runs them, in the
// order the server detected them; a runtime that is not installed shows why.
export function modelSections(c: Catalog) {
  const order: Runtime[] = [...c.runtimes.map(r => r.runtime), ...c.models.map(m => m.runtime)];
  const seen = new Set<string>();
  const out: { runtime: Runtime; label: string; available: boolean; reason?: string; version?: string; models: AgentModel[] }[] = [];
  for (const r of order) {
    if (seen.has(r)) continue;
    seen.add(r);
    const info = c.runtimes.find(x => x.runtime === r);
    const models = c.models.filter(m => m.runtime === r);
    if (!info && !models.length) continue;
    out.push({ runtime: r, label: info?.label ?? models[0]?.client ?? r, available: info?.available ?? true, reason: info?.reason, version: info?.version, models });
  }
  return out;
}

export function Modal({ title, sub, children, onClose, wide }: { title: string; sub?: string; children: ReactNode; onClose: () => void; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  // On <body>, so a dialog opened from a panel that hides on narrow screens
  // (the inspector) stays on screen.
  return createPortal(
    <div className="modal-mask" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${wide ? 'wide' : ''}`}><h3>{title}</h3>{sub && <div className="sub">{sub}</div>}{children}</div>
    </div>,
    document.body,
  );
}

// Shared submit wrapper: shows the server's error text under the form.
export function useSubmit(fn: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async () => {
    setBusy(true); setError('');
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

export function WorkspaceModal({ workspace, onClose }: { workspace?: Workspace; onClose: () => void }) {
  const [name, setName] = useState(workspace?.name ?? '');
  const [dirs, setDirs] = useState<string[]>(workspace?.dirs.map(d => d.path) ?? ['']);
  const { busy, error, run } = useSubmit(async () => {
    const body = { name, dirs: dirs.map(d => d.trim()).filter(Boolean) };
    const { workspace: w } = await api<{ workspace: Workspace }>(workspace ? 'PUT' : 'POST',
      workspace ? `/api/workspaces/${workspace.id}` : '/api/workspaces', body);
    actions.onEvent({ type: 'workspace.upserted', workspace: w });
    actions.selectWs(w.id);
    onClose();
  });
  return (
    <Modal title={workspace ? '工作区设置' : '新建工作区'} sub="这个工作区下所有群聊里的 AI 都可以操作这些目录" onClose={onClose}>
      <div className="field"><label>名称</label><input value={name} onChange={e => setName(e.target.value)} autoFocus /></div>
      <div className="field">
        <label>工作目录（绝对路径，至少一个，需已存在）</label>
        {dirs.map((d, i) => (
          <div className="dir-row" key={i}>
            <input value={d} placeholder="D:\code\project" onChange={e => setDirs(dirs.map((x, j) => (j === i ? e.target.value : x)))} />
            {desktop && <button className="btn ghost" title="选择文件夹" onClick={async () => { const p = await desktop!.pickFolder(d || undefined); if (p) setDirs(dirs.map((x, j) => (j === i ? p : x))); }}>浏览…</button>}
            {dirs.length > 1 && <button className="btn ghost" aria-label="移除" onClick={() => setDirs(dirs.filter((_, j) => j !== i))}><Icon name="x" /></button>}
          </div>
        ))}
        <button className="btn ghost" onClick={() => setDirs([...dirs, ''])}>＋ 添加目录</button>
      </div>
      {workspace && <div className="muted small">{workspace.dirs.filter(d => d.isGitRepo).length} / {workspace.dirs.length} 个目录是 git 仓库</div>}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !name.trim()} onClick={run}>保存</button></div>
    </Modal>
  );
}

// A definition that can join a group right now.
const usableDef = (d: AgentDefInfo) => !d.problems.length && !!d.model;

// workspaceId null: a collaboration group. It has no workspace, may name the
// branch its AIs' work collects on, and starts without an owner unless one is picked.
export function GroupModal({ workspaceId, onClose }: { workspaceId: string | null; onClose: () => void }) {
  const isHubOwner = useStore(s => s.me!.role === 'owner');
  const collab = !workspaceId;
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [requirement, setRequirement] = useState('');
  const [starter, setStarter] = useState(true);
  const [permission, setPermission] = useState<PermissionTier>('default');
  // The owner from the start: a definition id, or null for none (the first AI added later becomes owner).
  const [defs, setDefs] = useState<AgentDefInfo[] | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  useEffect(() => {
    api<DefLibrary>('GET', workspaceId ? `/api/defs?workspaceId=${workspaceId}` : '/api/defs').then(l => {
      // A collaboration group's roles: built-in, global, and my own.
      const live = l.agents.filter(a => !a.shadowedBy && (!collab || ['builtin', 'global', 'personal'].includes(a.scope)));
      // The captain first (built-in, or a copy someone edited), then other built-ins, then the rest.
      const rank = (a: AgentDefInfo) => (a.id === CAPTAIN_DEF ? 0 : a.scope === 'builtin' ? 1 : 2);
      live.sort((a, b) => rank(a) - rank(b));
      setDefs(live);
      const captain = live.find(a => a.id === CAPTAIN_DEF);
      // A collaboration group has no owner unless someone wants one.
      setOwner(!collab && captain && usableDef(captain) ? captain.id : null);
    }).catch(() => setDefs([]));
  }, [workspaceId]);
  const { busy, error, run } = useSubmit(async () => {
    let { group } = await api<{ group: Group }>('POST', '/api/groups', collab
      ? { name, permission, starterDocs: starter, requirement, ...(branch.trim() ? { featureBranch: branch.trim() } : {}) }
      : { workspaceId, name, permission, ...(owner ? { owner: { def: owner } } : {}) });
    if (collab && owner) {
      try { group = (await api<{ group: Group }>('POST', `/api/groups/${group.id}/owner`, { def: owner })).group; }
      catch (e) { alert(`群已建好，但群主没设上：${(e as Error).message}`); }
    }
    actions.onEvent({ type: 'group.upserted', group });
    await actions.openGroup(group.id);
    onClose();
  });
  const captain = defs?.find(a => a.id === CAPTAIN_DEF);
  const others = (defs ?? []).filter(a => a !== captain);
  const card = (d: AgentDefInfo, wide = false) => {
    const usable = usableDef(d);
    return (
      <div key={d.file} className={`agent-card ${owner === d.id ? 'on' : ''} ${usable ? '' : 'off'} ${wide ? 'wide' : ''}`}
        title={usable ? d.description : d.problems.join('；')} onClick={() => usable && setOwner(d.id)}>
        <Avatar m={{ name: d.name, def: { avatar: d.avatar } }} size={wide ? undefined : 'sm'} />
        <div>
          <b>{d.name}{d.id === CAPTAIN_DEF && d.scope === 'builtin' && <span className="tag owner">推荐</span>}</b>
          <small>{usable ? `${d.model}${d.effort ? ' · ' + d.effort : ''}${d.access === 'read' ? ' · 只读' : ''}` : `不可用：${d.problems[0]}`}</small>
          {wide && d.description && <small className="desc">{d.description}</small>}
        </div>
        <span className="tag">{DEF_SCOPE_LABEL[d.scope]}</span>
      </div>
    );
  };
  return (
    <Modal title={collab ? '新建协作群' : '新建群聊'} onClose={onClose} sub={collab
      ? '协作群不属于任何工作区。拉同事进群后，每人把「我的 AI」拉进来，各自改自己目录里的代码。没有群主时，只有被 @ 的 AI 会回复。'
      : '群名可以随时修改，也可以重名。群主负责统筹：弄清目标、组队分工、跟进进度。创建后点群顶部的「添加成员」拉更多 AI 和同事进群。'}>
      <div className="field"><label>群名称</label>
        <input value={name} autoFocus placeholder="例如：订单导出功能" maxLength={60}
          onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && name.trim() && defs && run()} /></div>
      {collab && <div className="field"><label>功能分支（可不填）</label>
        <input value={branch} placeholder="例如 feature/login-v2；不填用 agentchat/群号/group" maxLength={200} onChange={e => setBranch(e.target.value)} />
        <small className="muted">每个 AI 默认把改动合并到自己仓库里的这个分支，不动主目录当前的分支。</small></div>}
      {collab && <div className="field"><label>需求（可不填，会写进资料 需求.md）</label>
        <textarea rows={4} value={requirement} maxLength={DOC_LIMITS.body} placeholder="例如：登录支持手机号 + 验证码；客户端加输入框，服务器加发码和校验接口"
          onChange={e => setRequirement(e.target.value)} />
        <label className="check"><input type="checkbox" checked={starter} onChange={e => setStarter(e.target.checked)} />
          建好资料骨架：需求、协议、配置表、联调记录。各方的 AI 按同一份资料对齐</label></div>}
      <div className="field"><label>{collab ? '群主（可以不设；之后任何成员都能设一个，一个群最多一个）' : '群主（可以不选；之后可在成员列表里更换）'}</label>
        {defs === null ? <div className="muted small">读取中…</div> : (
          <div className="agent-grid owner-pick">
            {captain && card(captain, true)}
            {others.map(d => card(d))}
            <div className={`agent-card ${owner === null ? 'on' : ''}`} onClick={() => setOwner(null)}>
              <div><b>{collab ? '不设群主' : '暂不设置'}</b><small>{collab ? '只有被 @ 的 AI 才回复' : '之后拉进群的第一个 AI 成为群主'}</small></div>
            </div>
          </div>
        )}</div>
      <div className="field"><label>权限（之后可在群顶部随时修改）</label>
        <div className="seg">{(['readonly', 'default', 'full', ...(isHubOwner ? ['bypass'] : [])] as PermissionTier[]).map(t => (
          <button key={t} className={permission === t ? 'on' : ''} onClick={() => setPermission(t)}>{PERMISSION_TIERS[t].label}</button>
        ))}</div>
        <div className="seg-desc">{(['readonly', 'default', 'full', 'bypass'] as PermissionTier[]).map(t => (
          <small key={t} className={permission === t ? 'on' : ''} aria-hidden={permission !== t}>{PERMISSION_TIERS[t].desc}</small>
        ))}</div></div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !name.trim() || !defs} onClick={run}>创建</button></div>
    </Modal>
  );
}

export function MembersModal({ groupId, onClose, onLibrary }: { groupId: string; onClose: () => void; onLibrary?: () => void }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId))!;
  const isOwner = useStore(s => s.me!.role === 'owner');
  const users = useStore(s => s.users);
  const inGroup = new Set(g.members.map(m => m.userId));
  const candidates = users.filter(u => !inGroup.has(u.id) && !u.disabled);
  const agentNames = new Set(g.members.filter(m => m.kind === 'agent').map(m => m.name));
  const catalog = useStore(s => s.catalog);
  const sections = modelSections(catalog);
  const [sel, setSel] = useState<string[]>([]);
  const [agents, setAgents] = useState<Record<string, string>>({}); // model id → effort ('' when the model has none)
  const [defs, setDefs] = useState<AgentDefInfo[] | null>(null);
  const [pickedDefs, setPickedDefs] = useState<string[]>([]);
  // Reload each time: a runtime that failed to answer at startup may be back.
  useEffect(() => {
    actions.loadUsers();
    if (!isOwner) { setDefs([]); return; }
    void actions.loadCatalog();
    api<DefLibrary>('GET', g.workspaceId ? `/api/defs?workspaceId=${g.workspaceId}` : '/api/defs').then(l => setDefs(l.agents.filter(a => !a.shadowedBy))).catch(() => setDefs([]));
  }, [isOwner, g.workspaceId]);
  const toggleAgent = (id: string, effort: string) => setAgents(prev => {
    const next = { ...prev };
    if (id in next) delete next[id]; else next[id] = effort;
    return next;
  });
  const { busy, error, run } = useSubmit(async () => {
    await api('POST', `/api/groups/${groupId}/members`, {
      userIds: sel,
      agents: isOwner ? [
        ...pickedDefs.map(def => ({ def })),
        ...Object.entries(agents).map(([id, effort]) => (effort ? { id, effort } : { id })),
      ] : [],
    });
    onClose();
  });
  const count = sel.length + (isOwner ? Object.keys(agents).length + pickedDefs.length : 0);
  const freeDefs = (defs ?? []).filter(d => !agentNames.has(d.name));
  return (
    <Modal title={isOwner ? '添加成员' : '邀请同事进群'} sub={isOwner
      ? `「${g.name}」· AI 加入后第一次被 @ 时会读到最近的聊天记录`
      : `「${g.name}」· 邀请同事加入后，每位成员可以从「我的 AI」拉入自己电脑上的 AI`} onClose={onClose}>
      {isOwner && <>
      <div className="provider">AI 成员 · 自定义{onLibrary && <button className="link-btn" onClick={onLibrary}>管理 AI 成员库…</button>}</div>
      {defs === null ? <div className="muted small">读取中…</div> : !defs.length ? (
        <div className="muted small">还没有自定义 AI 成员。在 AI 成员库里新建（例如策划、后端开发、代码审查），给它们设定指令、模型和 effort。</div>
      ) : (
        <div className="agent-grid">
          {freeDefs.map(d => {
            const usable = !d.problems.length && !!d.model;
            const on = pickedDefs.includes(d.id);
            return (
              <div key={d.id} className={`agent-card ${on ? 'on' : ''} ${usable ? '' : 'off'}`} title={usable ? d.description : d.problems.join('；')}
                onClick={() => usable && setPickedDefs(on ? pickedDefs.filter(x => x !== d.id) : [...pickedDefs, d.id])}>
                <Avatar m={{ name: d.name, def: { avatar: d.avatar } }} size="sm" />
                <div><b>{d.name}</b><small>{usable ? `${d.model}${d.effort ? ' · ' + d.effort : ''}${d.access === 'read' ? ' · 只读' : ''}` : `不可用：${d.problems[0]}`}</small></div>
                <span className="tag">{DEF_SCOPE_LABEL[d.scope]}</span>
              </div>
            );
          })}
          {!freeDefs.length && <div className="muted small">自定义 AI 成员都已在群里。</div>}
        </div>
      )}
      {sections.map(s => {
        const free = s.models.filter(m => !agentNames.has(m.id));
        return (
          <Fragment key={s.runtime}>
            <div className="provider">AI · 模型 · {s.label}{!s.available && <span className="muted"> · {s.reason ?? '不可用'}</span>}</div>
            {s.available && (
              <div className="agent-grid">
                {free.map(m => (
                  <div key={m.id} className={`agent-card ${m.id in agents ? 'on' : ''}`} onClick={() => toggleAgent(m.id, m.defaultEffort)}
                    title={[m.model ? `模型：${m.model}` : '由 Kiro 自动选择模型', m.tags?.strengths.length ? `擅长：${m.tags.strengths.join('、')}` : ''].filter(Boolean).join('\n')}>
                    <Avatar m={{ name: m.id }} size="sm" /><div><b>{m.id}</b><small>{[m.provider, m.note].filter(Boolean).join(' · ')}</small><TagChips t={m.tags} /></div>
                    {m.id in agents && m.efforts.length > 0 && (
                      <select className="eff" value={agents[m.id]} onClick={e => e.stopPropagation()}
                        onChange={e => setAgents({ ...agents, [m.id]: e.target.value })}>
                        {m.efforts.map(e => <option key={e}>{e}</option>)}
                      </select>
                    )}
                  </div>
                ))}
              </div>
            )}
            {s.available && !free.length && <div className="muted small">这一类的 AI 都已在群里。</div>}
          </Fragment>
        );
      })}
      {!catalog.loaded && <div className="muted small field-gap">正在检测本机的 Codex、Kiro、Antigravity……</div>}
      </>}
      <div className="provider">同事</div>
      <div className="agent-grid">
        {candidates.map(u => (
          <div key={u.id} className={`agent-card ${sel.includes(u.id) ? 'on' : ''}`}
            onClick={() => setSel(sel.includes(u.id) ? sel.filter(x => x !== u.id) : [...sel, u.id])}>
            <Avatar m={{ ...u, kind: 'human' }} size="sm" online={u.online} /><div><b>{u.name}</b><small>{u.online ? '在线' : '离线'}</small></div>
          </div>
        ))}
      </div>
      {!candidates.length && <div className="muted small">没有可添加的同事。先在左侧「团队」里生成邀请链接。</div>}
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !count} onClick={run}>添加{count ? ` ${count} 位` : ''}</button></div>
    </Modal>
  );
}
