import { useEffect, useState } from 'react';
import type { AgentDefInfo, DefLibrary, Group, MyAgent, MemberDirPlan } from '@agentchat/shared';
import { DEF_SCOPE_LABEL, PERMISSION_TIERS, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Avatar, repoName } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { Modal, useSubmit } from './Modals.tsx';

// "My AI": a role from my library plus my own folders. Each person keeps
// their own; bringing one into a collaboration group gives it a session and a
// worktree per folder there, and its approvals come to me.

type Listed = MyAgent & { instances: { groupId: string; memberId: string; name: string }[] };
const TIERS: PermissionTier[] = ['readonly', 'default', 'full', 'bypass'];
// The roles a person's AI may use: built-in, global and their own.
const ROLE_SCOPES = ['builtin', 'global', 'personal'];

export function MyAgentsModal({ onClose, onLibrary }: { onClose: () => void; onLibrary: () => void }) {
  const [list, setList] = useState<Listed[] | null>(null);
  const [roles, setRoles] = useState<AgentDefInfo[]>([]);
  const [edit, setEdit] = useState<Listed | 'new' | null>(null);
  const [error, setError] = useState('');
  const groups = useStore(s => s.groups);
  const activeGroup = useStore(s => s.activeGroup);
  const group = groups.find(g => g.id === activeGroup && g.mode === 'collab');
  const load = async () => setList((await api<{ agents: Listed[] }>('GET', '/api/my-agents')).agents);
  useEffect(() => {
    void load().catch(e => setError((e as Error).message));
    api<DefLibrary>('GET', '/api/defs').then(l => setRoles(l.agents.filter(a => !a.shadowedBy && ROLE_SCOPES.includes(a.scope)))).catch(() => {});
  }, []);

  if (edit) {
    return <AgentForm agent={edit === 'new' ? null : edit} roles={roles} onLibrary={onLibrary}
      onClose={() => setEdit(null)} onSaved={() => { setEdit(null); void load(); }} />;
  }
  const remove = async (a: Listed) => {
    if (!confirm(`删除「${a.name}」？${a.instances.length ? `它在 ${a.instances.length} 个群里的成员会留下，但不再属于你。` : ''}`)) return;
    try { await api('DELETE', `/api/my-agents/${a.id}`); await load(); } catch (e) { setError((e as Error).message); }
  };
  return (
    <Modal title="我的 AI" wide onClose={onClose}
      sub="每个 AI = 一个角色 + 你电脑上的目录。拉进协作群后，它只改你的目录，审批只发给你，权限不会超过你在这里设的上限。">
      <div className="lib-bar">
        <button className="btn primary sm" onClick={() => setEdit('new')}><Icon name="plus" />新建我的 AI</button>
        <button className="btn ghost sm" onClick={onLibrary}>管理我的角色</button>
      </div>
      {error && <div className="error">{error}</div>}
      {list === null ? <div className="muted small">读取中…</div>
        : !list.length ? <div className="empty-note">还没有。先新建一个，选角色、填上你本地的代码目录。</div>
        : list.map(a => {
          const role = roles.find(r => r.id === a.defId);
          const here = group && a.instances.some(i => i.groupId === group.id);
          return (
            <div key={a.id} className="def-card">
              <Avatar m={{ name: a.name, def: { avatar: a.avatar || role?.avatar } }} />
              <div className="def-info">
                <b>{a.name}<small>{role ? `${role.name} · ${DEF_SCOPE_LABEL[role.scope]}` : `角色 ${a.defId} 找不到`}</small></b>
                <div className="def-sub">{a.dirs.map(d => `${repoName(d.path)}${d.isGitRepo ? '' : '（非 git）'}`).join('、')}</div>
                <div className="def-desc">权限上限：{PERMISSION_TIERS[a.ceiling].label} · diff {a.shareDiff ? '上传' : '不上传（只报文件名和行数）'}{a.groupBudgetUsd ? ` · 每群最多 $${a.groupBudgetUsd}` : ''}</div>
                {a.instances.length > 0 && <div className="muted small">在群：{a.instances.map(i => i.name).join('、')}</div>}
              </div>
              <div className="def-act">
                {group && !here && <JoinButton agent={a} group={group} onDone={load} />}
                {here && <span className="tag">已在本群</span>}
                <button className="btn ghost sm" onClick={() => setEdit(a)}>编辑</button>
                <button className="btn ghost sm danger" onClick={() => remove(a)}>删除</button>
              </div>
            </div>
          );
        })}
      {!group && list?.length ? <div className="muted small">打开一个协作群后再来这里，就能把 AI 拉进那个群。</div> : null}
    </Modal>
  );
}

// Bring one AI into the open collaboration group. A git folder defaults to the
// group's own branch; it may instead follow the main checkout.
function JoinButton({ agent, group, onDone }: { agent: Listed; group: Group; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [modes, setModes] = useState<Record<string, MemberDirPlan['mode']>>({});
  const { busy, error, run } = useSubmit(async () => {
    const dirs = agent.dirs.map(d => ({ path: d.path, mode: d.isGitRepo ? modes[d.path] ?? 'branch' : 'follow' as const }));
    const r = await api<{ group: Group }>('POST', `/api/groups/${group.id}/my-agents`, { agentId: agent.id, dirs });
    actions.onEvent({ type: 'group.upserted', group: r.group });
    setOpen(false);
    await onDone();
  });
  if (!open) return <button className="btn primary sm" onClick={() => setOpen(true)}>拉进「{group.name}」</button>;
  const branch = group.featureBranch || `agentchat/${group.id.slice(0, 8)}/group`;
  return (
    <div className="join-pop">
      {agent.dirs.map(d => (
        <div key={d.path} className="dir-row" title={d.path}>
          <span className="grow">{repoName(d.path)}</span>
          {d.isGitRepo ? (
            <select value={modes[d.path] ?? 'branch'} onChange={e => setModes({ ...modes, [d.path]: e.target.value as MemberDirPlan['mode'] })}>
              <option value="branch">合并到 {branch}</option>
              <option value="follow">直接改主目录当前分支</option>
            </select>
          ) : <small className="muted">不是 git 仓库，直接修改</small>}
        </div>
      ))}
      {error && <div className="error">{error}</div>}
      <div className="row"><button className="btn ghost sm" onClick={() => setOpen(false)}>取消</button>
        <button className="btn primary sm" disabled={busy} onClick={run}>确定</button></div>
    </div>
  );
}

function AgentForm({ agent, roles, onClose, onSaved, onLibrary }: {
  agent: Listed | null; roles: AgentDefInfo[]; onClose: () => void; onSaved: () => void; onLibrary: () => void;
}) {
  const [name, setName] = useState(agent?.name ?? '');
  const [defId, setDefId] = useState(agent?.defId ?? roles.find(r => r.scope === 'personal')?.id ?? roles[0]?.id ?? '');
  const [dirs, setDirs] = useState<string[]>(agent?.dirs.map(d => d.path) ?? ['']);
  const [ceiling, setCeiling] = useState<PermissionTier>(agent?.ceiling ?? 'default');
  const [shareDiff, setShareDiff] = useState(agent?.shareDiff ?? false);
  const [budget, setBudget] = useState(String(agent?.groupBudgetUsd ?? 5));
  const { busy, error, run } = useSubmit(async () => {
    const body = { name, defId, dirs: dirs.map(d => d.trim()).filter(Boolean), ceiling, shareDiff, groupBudgetUsd: Number(budget) || 0 };
    await api(agent ? 'PUT' : 'POST', agent ? `/api/my-agents/${agent.id}` : '/api/my-agents', body);
    onSaved();
  });
  const role = roles.find(r => r.id === defId);
  return (
    <Modal title={agent ? `编辑 ${agent.name}` : '新建我的 AI'} onClose={onClose}
      sub="改动对之后拉进的群生效；已经在群里的会继续用拉进去时的目录。">
      <div className="field"><label>名字（在群里显示，例如「客户端-小王」）</label>
        <input value={name} autoFocus maxLength={60} onChange={e => setName(e.target.value)} /></div>
      <div className="field"><label>角色</label>
        {!roles.length ? <div className="muted small">没有可用的角色。<button className="link" onClick={onLibrary}>去新建一个</button></div> : (
          <select value={defId} onChange={e => setDefId(e.target.value)}>
            {roles.map(r => <option key={r.file} value={r.id} disabled={!!r.problems.length}>
              {r.name}（{DEF_SCOPE_LABEL[r.scope]}{r.problems.length ? ' · 不可用' : ''}）</option>)}
          </select>
        )}
        {role?.description && <small className="muted">{role.description}</small>}</div>
      <div className="field"><label>工作目录（你电脑上的绝对路径，至少一个）</label>
        {dirs.map((d, i) => (
          <div className="dir-row" key={i}>
            <input value={d} placeholder="D:\game\client" onChange={e => setDirs(dirs.map((x, j) => (j === i ? e.target.value : x)))} />
            {dirs.length > 1 && <button className="btn ghost" aria-label="移除" onClick={() => setDirs(dirs.filter((_, j) => j !== i))}><Icon name="x" /></button>}
          </div>
        ))}
        <button className="btn ghost" onClick={() => setDirs([...dirs, ''])}>＋ 添加目录</button></div>
      <div className="field"><label>权限上限（群里设得再宽，也不会超过这里）</label>
        <div className="seg">{TIERS.map(t => (
          <button key={t} className={ceiling === t ? 'on' : ''} onClick={() => setCeiling(t)}>{PERMISSION_TIERS[t].label}</button>
        ))}</div></div>
      <div className="field"><label className="check">
        <input type="checkbox" checked={shareDiff} onChange={e => setShareDiff(e.target.checked)} />
        合并后把 diff 发到群里（不勾：只报改了哪些文件、多少行）</label></div>
      <div className="field"><label>每个群最多花费（美元，0 = 只受群预算限制）</label>
        <input type="number" min={0} step={1} value={budget} onChange={e => setBudget(e.target.value)} /></div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !name.trim() || !defId || !dirs.some(d => d.trim())} onClick={run}>保存</button></div>
    </Modal>
  );
}
