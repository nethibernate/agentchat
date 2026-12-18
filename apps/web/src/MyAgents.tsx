import { useEffect, useState } from 'react';
import type { AgentDefInfo, DefLibrary, DirAccess, DirMode, Group, MyAgent } from '@agentchat/shared';
import { DEF_SCOPE_LABEL, PERMISSION_TIERS, pickModelForDef, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Avatar, ago, repoName } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop, type DesktopNodeStatus } from './desktop.ts';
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
  const me = useStore(s => s.me);
  const groups = useStore(s => s.groups);
  const activeGroup = useStore(s => s.activeGroup);
  const group = groups.find(g => g.id === activeGroup);
  const nodes = useStore(s => s.nodes);
  const load = async () => setList((await api<{ agents: Listed[] }>('GET', '/api/my-agents')).agents);
  useEffect(() => {
    void load().catch(e => setError((e as Error).message));
    actions.loadNodes().catch(() => {});
    (async () => {
      let nodeId: string | undefined;
      if (desktop) {
        const st = await desktop.node.status().catch(() => null);
        if (st?.paired && st.nodeId && (!st.userId || st.userId === me?.id)) nodeId = st.nodeId;
      }
      const p = new URLSearchParams();
      if (activeGroup) p.set('groupId', activeGroup);
      if (nodeId) p.set('nodeId', nodeId);
      const q = p.toString();
      const l = await api<DefLibrary>('GET', q ? `/api/defs?${q}` : '/api/defs');
      setRoles(l.agents.filter(a => !a.shadowedBy && ROLE_SCOPES.includes(a.scope)));
    })().catch(() => {});
  }, [activeGroup, me?.id]);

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
      sub="每个 AI = 一个角色 + 你电脑上的常用目录（可不绑目录）。拉进任意群聊后，它只改你配置的目录，审批只发给你，权限不会超过你设的上限。">
      <div className="lib-bar">
        <button className="btn primary sm" onClick={() => setEdit('new')}><Icon name="plus" />新建我的 AI</button>
        <button className="btn ghost sm" onClick={onLibrary}>管理我的角色</button>
      </div>
      {error && <div className="error">{error}</div>}
      {list === null ? <div className="muted small">读取中…</div>
        : !list.length ? <div className="empty-note">还没有。新建一个常用 AI（例如「我的服务端」「我的客户端」），拉进任意群聊即可一键就位。</div>
        : list.map(a => {
          const role = roles.find(r => r.id === a.defId);
          const here = group && a.instances.some(i => i.groupId === group.id);
          const dirTag = (d: MyAgent['dirs'][number]) => {
            const tags: string[] = [];
            if (d.access === 'read') tags.push('只读参考');
            else if (d.mode === 'worktree') tags.push('worktree');
            else if (d.mode === 'branch') tags.push('独立分支');
            if (!d.isGitRepo) tags.push('非 git');
            if (d.sparse?.length) tags.push(`只检出 ${d.sparse.join('、')}`);
            return `${repoName(d.path)}${tags.length ? `（${tags.join(' · ')}）` : ''}`;
          };
          return (
            <div key={a.id} className="def-card">
              <Avatar m={{ name: a.name, def: { avatar: a.avatar || role?.avatar } }} />
              <div className="def-info">
                <b>{a.name}<small>{role ? `${role.name} · ${DEF_SCOPE_LABEL[role.scope]}` : `角色 ${a.defId} 找不到`}</small></b>
                <div className="def-sub">{(() => {
                  const n = a.nodeId ? nodes.find(x => x.id === a.nodeId) : null;
                  return a.nodeId ? <span className={n?.online ? '' : 'c-err'}>{n ? `${n.name}${n.online ? '' : '（离线）'}` : '电脑已移除'} · </span> : null;
                })()}{a.dirs.length ? a.dirs.map(dirTag).join('、') : '未绑定目录'}</div>
                <div className="def-desc">权限上限：{PERMISSION_TIERS[a.ceiling].label} · diff {a.shareDiff ? '上传' : '不上传（只报文件名和行数）'}{a.groupBudgetUsd ? ` · 每群最多 $${a.groupBudgetUsd}` : ''}</div>
                {a.instances.length > 0 && <div className="muted small">在群：{a.instances.map(i => i.name).join('、')}</div>}
              </div>
              <div className="def-act">
                {group && !here && <JoinButton agent={a} role={roles.find(r => r.id === a.defId)} group={group} onDone={load} />}
                {here && <span className="tag">已在本群</span>}
                <button className="btn ghost sm" onClick={() => setEdit(a)}>编辑</button>
                <button className="btn ghost sm danger" onClick={() => remove(a)}>删除</button>
              </div>
            </div>
          );
        })}
      {!group && list?.length ? <div className="muted small">打开任意一个群聊后再来这里，就能把 AI 拉进那个群。</div> : null}
      <Computers />
    </Modal>
  );
}

// Bring one AI into the open group. Defaults to each dir's configured mode (usually direct),
// with optional per-group override to worktree or group branch.
function JoinButton({ agent, role, group, onDone }: { agent: Listed; role: AgentDefInfo | undefined; group: Group; onDone: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [modes, setModes] = useState<Record<string, DirMode>>({});
  const [pickedModelId, setPickedModelId] = useState('');
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const hubCatalog = useStore(s => s.catalog);
  useEffect(() => {
    if (!open) return;
    if (agent.nodeId) void actions.loadNodeCatalog(agent.nodeId);
    else void actions.loadCatalog();
  }, [open, agent.nodeId]);
  // The model comes from the computer that will run it; the Hub just records it.
  const catalog = agent.nodeId ? nodeCatalogs[agent.nodeId] : hubCatalog;
  const availModels = catalog
    ? catalog.models.filter(m => catalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false)
    : [];
  const autoModel = catalog && role
    ? pickModelForDef(
        catalog.models,
        m => catalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false,
        role.models,
        role.tier,
      ) ?? role.models.map(w => catalog.models.find(m => m.id === w || m.model === w)).find(Boolean)
    : undefined;
  const model = (pickedModelId ? availModels.find(m => m.id === pickedModelId) : undefined) ?? autoModel;
  const { busy, error, run } = useSubmit(async () => {
    if (!model) throw new Error('没有找到可用的模型，请先在对应电脑上安装并登录 AI 工具');
    const dirs = agent.dirs.map(d => ({
      path: d.path,
      access: d.access ?? 'write',
      mode: d.access === 'read' || !d.isGitRepo ? 'direct' as const : (modes[d.path] ?? d.mode ?? 'direct'),
    }));
    const modelPinned = !!pickedModelId && pickedModelId !== autoModel?.id;
    const r = await api<{ group: Group }>('POST', `/api/groups/${group.id}/my-agents`, { agentId: agent.id, dirs, model, modelPinned });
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
          {d.access === 'read' ? <small className="muted">只读参考目录</small>
            : d.isGitRepo ? (
              <select value={modes[d.path] ?? d.mode ?? 'direct'} onChange={e => setModes({ ...modes, [d.path]: e.target.value as DirMode })}>
                <option value="direct">直接修改主目录（默认）</option>
                <option value="worktree">独立 worktree（每轮自动合回主目录）</option>
                <option value="branch">本群分支（{branch}）</option>
              </select>
            ) : <small className="muted">非 git，直接修改</small>}
        </div>
      ))}
      {availModels.length > 0 ? (
        <div className="dir-row">
          <span className="muted small">使用模型</span>
          <select className="grow" value={pickedModelId} onChange={e => setPickedModelId(e.target.value)}>
            {autoModel && <option value="">自动推荐（{autoModel.id}）</option>}
            {!autoModel && <option value="">选择一个可用模型…</option>}
            {availModels.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
          </select>
        </div>
      ) : (
        <div className="c-warn small">{agent.nodeId ? '那台电脑上' : '这台电脑上'}暂无可用模型，请先安装并登录 AI 工具或确认节点在线。</div>
      )}
      {error && <div className="error">{error}</div>}
      <div className="row"><button className="btn ghost sm" onClick={() => setOpen(false)}>取消</button>
        <button className="btn primary sm" disabled={busy || !model} onClick={run}>确定</button></div>
    </div>
  );
}

type AgentDirDraft = { path: string; mode: DirMode; access: DirAccess; sparse: string };

function AgentForm({ agent, roles, onClose, onSaved, onLibrary }: {
  agent: Listed | null; roles: AgentDefInfo[]; onClose: () => void; onSaved: () => void; onLibrary: () => void;
}) {
  const [name, setName] = useState(agent?.name ?? '');
  const [defId, setDefId] = useState(agent?.defId ?? roles.find(r => r.scope === 'personal')?.id ?? roles[0]?.id ?? '');
  const [dirs, setDirs] = useState<AgentDirDraft[]>(
    agent?.dirs.map(d => ({ path: d.path, mode: d.mode ?? 'direct', access: d.access ?? 'write', sparse: (d.sparse ?? []).join(', ') })) ?? [],
  );
  const setDir = (i: number, p: Partial<AgentDirDraft>) => setDirs(dirs.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const [ceiling, setCeiling] = useState<PermissionTier>(agent?.ceiling ?? 'default');
  const [shareDiff, setShareDiff] = useState(agent?.shareDiff ?? false);
  const [budget, setBudget] = useState(String(agent?.groupBudgetUsd ?? 5));
  const nodes = useStore(s => s.nodes);
  const recentDirs = useStore(s => s.recentDirs);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const hubCatalog = useStore(s => s.catalog);
  const here = useThisComputer();
  const [nodeId, setNodeId] = useState<string | null>(agent?.nodeId ?? null);
  const node = nodes.find(n => n.id === nodeId);
  // New AI in the desktop app, on a colleague's Hub: run it on this computer.
  useEffect(() => { if (!agent && here?.nodeId) setNodeId(id => id ?? here.nodeId!); }, [agent, here?.nodeId]);
  // What the chosen computer can run: asked of that computer, not the Hub.
  useEffect(() => { if (nodeId && nodes.find(n => n.id === nodeId)?.online) void actions.loadNodeCatalog(nodeId); }, [nodeId, nodes]);
  const onHere = !!nodeId && nodeId === here?.nodeId;
  const { busy, error, run } = useSubmit(async () => {
    const list = dirs.filter(d => d.path.trim()).map(d => {
      const sparse = d.mode === 'branch' ? d.sparse.split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean) : [];
      return {
        path: d.path.trim(),
        access: d.access,
        mode: d.access === 'read' ? 'direct' as const : d.mode,
        ...(sparse.length ? { sparse } : {}),
      };
    });
    const body = { name, defId, dirs: list, ceiling, shareDiff, groupBudgetUsd: Number(budget) || 0, nodeId };
    await api(agent ? 'PUT' : 'POST', agent ? `/api/my-agents/${agent.id}` : '/api/my-agents', body);
    void actions.loadRecentDirs();
    onSaved();
  });
  const role = roles.find(r => r.id === defId);
  // The role must resolve to an available model on the chosen computer (roles with tier auto-match any runtime).
  const runCatalog = nodeId ? nodeCatalogs[nodeId] : hubCatalog;
  const roleResolved = role && runCatalog?.models.length
    ? pickModelForDef(
        runCatalog.models,
        m => runCatalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false,
        role.models,
        role.tier,
      )
    : undefined;
  const roleUnusable = !!role && !!runCatalog?.models.length && !roleResolved;
  return (
    <Modal title={agent ? `编辑 ${agent.name}` : '新建我的 AI'} onClose={onClose}
      sub="改动对之后拉进的群生效；已在群里的 AI 可在群成员列表单独修改目录。">
      <div className="field"><label>名字（在群里显示，例如「客户端-小王」）</label>
        <input value={name} autoFocus maxLength={60} onChange={e => setName(e.target.value)} /></div>
      <div className="field"><label>角色</label>
        {!roles.length ? <div className="muted small">没有可用的角色。<button type="button" className="link-btn inline" onClick={onLibrary}>去新建一个</button></div> : (
          <select value={defId} onChange={e => setDefId(e.target.value)}>
            {roles.map(r => <option key={r.file} value={r.id} disabled={!!r.problems.length}>
              {r.name}（{DEF_SCOPE_LABEL[r.scope]}{r.problems.length ? ' · 不可用' : ''}）</option>)}
          </select>
        )}
        {role?.description && <small className="muted">{role.description}</small>}</div>
      <div className="field"><label>在哪台电脑上运行</label>
        <select value={nodeId ?? ''} onChange={e => setNodeId(e.target.value || null)}>
          <option value="">运行 AgentChat 的这台电脑</option>
          {nodes.map(n => <option key={n.id} value={n.id}>{n.name}{n.online ? '' : '（离线）'}</option>)}
          {nodeId && !node && <option value={nodeId}>已移除的电脑</option>}
        </select>
        <small className="muted">{onHere
          ? '就是你现在用的这台电脑。用「浏览…」选的目录会自动放行给它。'
          : nodeId
          ? `目录在 ${node?.name ?? '那台电脑'} 上检查，必须是它用 allow 放行过的目录；保存时那台电脑要在线。`
          : '在下面「我的电脑」里连上自己的电脑后，AI 就能改你本机的代码、用你本机登录的 Claude/Codex。'}</small>
        {roleUnusable && <small className="c-warn">这个角色指定的模型（{role!.models.join('、') || '自动'}）在{nodeId ? `「${node?.name ?? '那台电脑'}」` : '这台电脑'}上不可用；拉进群时可当场切换其他可用模型，或先编辑角色改用自动匹配。</small>}</div>
      <div className="field"><label>目录（{nodeId ? '那台电脑' : '这台电脑'}上的绝对路径，可留空）</label>
        <datalist id="my-agent-recent-dirs">{!nodeId && recentDirs.map(r => <option key={r.path} value={r.path} />)}</datalist>
        {dirs.map((d, i) => (
          <div className="dir-entry" key={i}>
            <div className="dir-row">
              <input list={!nodeId ? 'my-agent-recent-dirs' : undefined} value={d.path} placeholder="D:\game\client" aria-label="目录" onChange={e => setDir(i, { path: e.target.value })} />
              {desktop && <button type="button" className="btn ghost" title="选择文件夹" onClick={async () => { const p = await desktop!.pickFolder(d.path || undefined, onHere ? nodeId! : undefined); if (p) setDir(i, { path: p }); }}>浏览…</button>}
              <button type="button" className="btn ghost icon" aria-label="移除" title="移除" onClick={() => setDirs(dirs.filter((_, j) => j !== i))}><Icon name="x" /></button>
            </div>
            <div className="dir-opts">
              <select aria-label="目录权限" value={d.access} onChange={e => setDir(i, { access: e.target.value as DirAccess, ...(e.target.value === 'read' ? { mode: 'direct' } : {}) })}>
                <option value="write">工作目录（可读写）</option>
                <option value="read">只读参考目录（仅查阅）</option>
              </select>
              {d.access === 'write' && (
                <select aria-label="写入模式" value={d.mode} onChange={e => setDir(i, { mode: e.target.value as DirMode })}>
                  <option value="direct">直接修改（默认）</option>
                  <option value="worktree">独立 worktree</option>
                  <option value="branch">本群分支</option>
                </select>
              )}
            </div>
            {d.access === 'write' && d.mode === 'branch' && (
              <input className="sparse-in" value={d.sparse} placeholder="只检出这些子目录（选填，大仓库省空间）：例如 Assets/Scripts, Config"
                aria-label="只检出这些目录" onChange={e => setDir(i, { sparse: e.target.value })} />
            )}
          </div>
        ))}
        <div className="dir-add-bar">
          <button type="button" className="btn ghost sm" onClick={() => setDirs([...dirs, { path: '', mode: 'direct', access: 'write', sparse: '' }])}>＋ 添加工作目录</button>
          <button type="button" className="btn ghost sm" onClick={() => setDirs([...dirs, { path: '', mode: 'direct', access: 'read', sparse: '' }])}>＋ 只读参考目录</button>
        </div>
        <small className="muted">默认「直接修改」：改动直接落在真实目录，跨仓库脚本立即可见；需要隔离时可选 worktree 或本群分支。</small></div>
      <div className="field"><label>权限上限（群里设得再宽，也不会超过这里）</label>
        <div className="seg">{TIERS.map(t => (
          <button key={t} type="button" className={ceiling === t ? 'on' : ''} onClick={() => setCeiling(t)}>{PERMISSION_TIERS[t].label}</button>
        ))}</div></div>
      <div className="field"><label className={`check-card ${shareDiff ? 'on' : ''}`}>
        <input type="checkbox" checked={shareDiff} onChange={e => setShareDiff(e.target.checked)} />
        <span>
          <b>合并后把 diff 发到群里</b>
          <small>使用 worktree / 分支模式时，不勾则只报改了哪些文件和行数，源码留在自己电脑上</small>
        </span>
      </label></div>
      <div className="field"><label>每个群最多花费（美元，0 = 只受群预算限制）</label>
        <input type="number" min={0} step={1} value={budget} onChange={e => setBudget(e.target.value)} /></div>
      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={busy || !name.trim() || !defId} onClick={run}>保存</button></div>
    </Modal>
  );
}

// My computers: pair one with a code it types into agentchat-node, see which
// are online, remove one (its token stops working at once).
function Computers() {
  const nodes = useStore(s => s.nodes);
  const here = useThisComputer();
  const [name, setName] = useState('');
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [error, setError] = useState('');
  const pair = useSubmit(async () => {
    setCode(await api<{ code: string; expiresAt: number }>('POST', '/api/nodes/pairing', { name: name.trim() }));
  });
  const remove = async (id: string, n: string) => {
    if (!confirm(`移除「${n}」？它马上断开，跑在它上面的 AI 会停用，直到你给它们换一台电脑。`)) return;
    try { await api('DELETE', `/api/nodes/${id}`); await actions.loadNodes(); } catch (e) { setError((e as Error).message); }
  };
  const hub = location.origin;
  return (
    <section className="computers">
      <h4 className="plan-h">我的电脑 <small>AI 在你自己的电脑上运行，改那里的代码</small></h4>
      {here && <ThisComputer here={here} />}
      {nodes.filter(n => n.id !== here?.nodeId).map(n => (
        <div key={n.id} className="def-card">
          <span className={`node-dot ${n.online ? 'on' : ''}`} />
          <div className="def-info"><b>{n.name}<small>{n.online ? '在线' : n.lastSeenAt ? `离线 · ${ago(n.lastSeenAt)}在线过` : '还没连上过'}</small></b></div>
          <div className="def-act"><button className="btn ghost sm danger" onClick={() => remove(n.id, n.name)}>移除</button></div>
        </div>
      ))}
      {error && <div className="error">{error}</div>}
      {code ? (
        <div className="pair-box">
          <div>在那台电脑上，进入 AgentChat 代码目录运行（10 分钟内有效，只能用一次）：</div>
          <pre className="ap-cmd">npm run node -w @agentchat/server -- pair {hub} {code.code}</pre>
          <div>再放行 AI 能用的目录，然后保持运行：</div>
          <pre className="ap-cmd">{String.raw`npm run node -w @agentchat/server -- allow D:\game\client`}{'\n'}npm run node -w @agentchat/server</pre>
          <button className="btn ghost sm" onClick={() => { setCode(null); setName(''); }}>完成</button>
        </div>
      ) : (
        <div className="dir-row">
          <input value={name} placeholder="给这台电脑起个名字，例如「小王的笔记本」" maxLength={60} onChange={e => setName(e.target.value)} />
          <button className="btn sm" disabled={pair.busy || !name.trim()} onClick={pair.run}>生成配对码</button>
        </div>
      )}
      {pair.error && <div className="error">{pair.error}</div>}
    </section>
  );
}

// ---- the desktop app, on a colleague's Hub ----

// This computer's node for the Hub this page came from; null in a plain
// browser and on this computer's own AgentChat (its AIs run here anyway).
function useThisComputer(): DesktopNodeStatus | null {
  const me = useStore(s => s.me);
  const nodes = useStore(s => s.nodes);
  const [st, setSt] = useState<DesktopNodeStatus | null>(null);
  useEffect(() => {
    if (!desktop) return;
    let live = true;
    desktop.node.status().then(s => { if (live) setSt(s); }).catch(() => {});
    return () => { live = false; };
  }, [nodes, me?.id]);   // nodes.changed arrives when this computer connects or drops
  return st;
}

// One click: make a pairing code here and hand it to the app, which keeps
// the token and runs the node. No command line.
function ThisComputer({ here }: { here: DesktopNodeStatus }) {
  const me = useStore(s => s.me)!;
  const nodes = useStore(s => s.nodes);
  const [name, setName] = useState(here.suggestedName);
  const [st, setSt] = useState(here);
  useEffect(() => setSt(here), [here]);
  const connect = useSubmit(async () => {
    const { code } = await api<{ code: string }>('POST', '/api/nodes/pairing', { name: name.trim() });
    setSt(await desktop!.node.pair(code, me.id));
    await actions.loadNodes();
  });
  const disconnect = async () => {
    if (!confirm('断开这台电脑？跑在它上面的 AI 会停用，直到你再连上。')) return;
    const n = st.nodeId;
    setSt(await desktop!.node.unpair());
    if (n && (!st.userId || st.userId === me.id)) await api('DELETE', `/api/nodes/${n}`).catch(() => {});
    await actions.loadNodes();
  };
  const otherAccount = st.paired && !!st.userId && st.userId !== me.id;
  const online = !otherAccount && !!nodes.find(n => n.id === st.nodeId)?.online;
  if (!st.paired) {
    return (
      <div className="pair-box">
        <div><b>这台电脑</b>：连上之后，你的 AI 在这台电脑上运行，改你这里的代码，用你这里登录的 Claude / Codex。</div>
        <div className="dir-row">
          <input value={name} maxLength={60} onChange={e => setName(e.target.value)} aria-label="电脑名字" />
          <button className="btn primary sm" disabled={connect.busy || !name.trim()} onClick={connect.run}>连上这台电脑</button>
        </div>
        {connect.error && <div className="error">{connect.error}</div>}
      </div>
    );
  }
  if (otherAccount) {
    return (
      <div className="pair-box">
        <div><b>这台电脑</b>：本机节点「{st.name}」当前绑定在同机另一账号下，因此未出现在你的节点列表中。如需改绑到当前账号「{me.name}」，可重新配对（原账号在本机的节点将断开）。</div>
        <div className="dir-row">
          <input value={name} maxLength={60} onChange={e => setName(e.target.value)} aria-label="电脑名字" />
          <button className="btn primary sm" disabled={connect.busy || !name.trim()} onClick={connect.run}>改绑到当前账号</button>
        </div>
        {connect.error && <div className="error">{connect.error}</div>}
      </div>
    );
  }
  const text = online ? '在线' : st.state === 'refused' ? `连不上：${st.error ?? ''}` : st.state === 'connecting' ? '连接中…' : '离线';
  return (
    <div className="def-card this-computer">
      <span className={`node-dot ${online ? 'on' : ''}`} />
      <div className="def-info">
        <b>{st.name}<small>这台电脑 · {text}</small></b>
        <div className="def-sub">{st.allowedDirs?.length
          ? <>放行的目录：{st.allowedDirs.map(d => (
              <span key={d} className="allowed-dir">{d}<button className="link-btn" title="不再放行" onClick={async () => setSt(await desktop!.node.disallow(d))}>×</button></span>))}</>
          : '还没放行目录。新建 AI 时用「浏览…」选目录，会自动放行。'}</div>
      </div>
      <div className="def-act"><button className="btn ghost sm danger" onClick={disconnect}>断开</button></div>
    </div>
  );
}
