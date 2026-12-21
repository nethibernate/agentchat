import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDefInfo, AgentModel, Catalog, DefLibrary, DirAccess, DirMode, Group, GroupFolder, MemberDirPlan, NodeInfo, RecentDir, Runtime } from '@agentchat/shared';
import { canManageGroup, CAPTAIN_DEF, DEF_SCOPE_LABEL, DOC_LIMITS, PERMISSION_TIERS, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, ALL_FOLDERS, useStore } from './store.ts';
import { Avatar, repoName } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop } from './desktop.ts';
import { TagChips } from './Models.tsx';
import {
  buildMembersPayload, copyDirsForRole, defaultGuardrailForNode, formatGuardSummary, sameDirPath,
  serializeDirDrafts, suggestMemberName, toDirDrafts, validatePendingAgent,
  type DirDraft, type GuardrailDraft, type PendingAgentDraft,
} from './member-draft.ts';
export { serializeDirDrafts, toDirDrafts, type DirDraft, type GuardrailDraft } from './member-draft.ts';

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

export function Modal({ title, sub, children, onClose, wide, size }: { title: string; sub?: string; children: ReactNode; onClose: () => void; wide?: boolean; size?: 'md' | 'wide' | 'workbench' }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  // On <body>, so a dialog opened from a panel that hides on narrow screens
  // (the inspector) stays on screen.
  const cls = wide || size === 'wide' ? 'wide' : size === 'workbench' ? 'workbench' : size === 'md' ? 'md' : '';
  return createPortal(
    <div className="modal-mask" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${cls}`}>
        <div className="modal-head">
          <h3>{title}</h3>
          <button type="button" className="icon-btn modal-close" aria-label="关闭" title="关闭" onClick={onClose}><Icon name="x" /></button>
        </div>
        {sub && <div className="sub">{sub}</div>}
        {children}
      </div>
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

// ---- reusable per-AI directory picker (direct / worktree / branch + read-only ref dirs) ----

const sameDir = sameDirPath;

export function DirListEditor({
  dirs, onChange, quickDirs = [], ownerDirs, allowRef = true, allowMode = true, placeholder = 'D:\\code\\project', hint, nodeId, allowFor, listId = 'ac-recent-dirs',
}: {
  dirs: DirDraft[];
  onChange: (next: DirDraft[]) => void;
  quickDirs?: string[];
  ownerDirs?: MemberDirPlan[];
  allowRef?: boolean;
  allowMode?: boolean;
  placeholder?: string;
  hint?: string;
  nodeId?: string | null;
  allowFor?: string;
  listId?: string;
}) {
  const setDir = (i: number, p: Partial<DirDraft>) => onChange(dirs.map((x, j) => (j === i ? { ...x, ...p } : x)));
  const addOne = (path: string, access: DirAccess = 'write', mode: DirMode = 'direct') => {
    const emptyIdx = dirs.findIndex(d => !d.path.trim() && d.access === access);
    if (emptyIdx >= 0) return setDir(emptyIdx, { path, mode });
    onChange([...dirs, { path, mode, access, sparse: '' }]);
  };
  const copyOwner = () => {
    if (!ownerDirs?.length) return;
    const next = [...dirs.filter(d => d.path.trim())];
    for (const od of ownerDirs) {
      if (next.some(x => sameDir(x.path, od.path))) continue;
      next.push({ path: od.path, mode: od.mode ?? 'direct', access: od.access ?? 'write', branch: od.branch ?? '', sparse: (od.sparse ?? []).join(', ') });
    }
    onChange(next);
  };
  const unusedQuick = quickDirs.filter(p => p && !dirs.some(d => sameDir(d.path, p))).slice(0, 5);
  const ownerNeedsCopy = !!ownerDirs?.length && ownerDirs.some(od => !dirs.some(d => sameDir(d.path, od.path)));

  return (
    <div className="dir-editor">
      {quickDirs.length > 0 && (
        <datalist id={listId}>{quickDirs.map(p => <option key={p} value={p} />)}</datalist>
      )}
      {dirs.map((d, i) => (
        <div className="dir-entry" key={i}>
          <div className="dir-row">
            <input list={quickDirs.length > 0 ? listId : undefined} value={d.path} placeholder={placeholder} aria-label="目录路径"
              onChange={e => setDir(i, { path: e.target.value })} />
            {desktop && (!nodeId || allowFor) && (
              <button type="button" className="btn ghost" title="选择文件夹"
                onClick={async () => { const p = await desktop!.pickFolder(d.path || undefined, allowFor); if (p) setDir(i, { path: p }); }}>浏览…</button>
            )}
            <button type="button" className="btn ghost icon" aria-label="移除" title="移除"
              onClick={() => onChange(dirs.filter((_, j) => j !== i))}><Icon name="x" /></button>
          </div>
          {(allowRef || allowMode) && (
            <div className="dir-opts">
              {allowRef && (
                <select aria-label="目录用途" value={d.access}
                  onChange={e => setDir(i, { access: e.target.value as DirAccess, ...(e.target.value === 'read' ? { mode: 'direct' } : {}) })}>
                  <option value="write">工作目录（可读写）</option>
                  <option value="read">只读参考目录（仅查阅）</option>
                </select>
              )}
              {allowMode && d.access === 'write' && (
                <select aria-label="写入模式" value={d.mode} onChange={e => setDir(i, { mode: e.target.value as DirMode })}>
                  <option value="direct">直接修改（默认）</option>
                  <option value="worktree">独立 worktree（每轮合回主目录）</option>
                  <option value="branch">本群分支（隔离分支）</option>
                </select>
              )}
            </div>
          )}
          {allowMode && d.access === 'write' && d.mode === 'branch' && (
            <div className="dir-branch-row">
              <input className="sparse-in" value={d.branch ?? ''} placeholder="分支名（留空用本群默认分支）"
                aria-label="分支名" onChange={e => setDir(i, { branch: e.target.value })} />
              <input className="sparse-in" value={d.sparse} placeholder="只检出子目录（选填，逗号分隔）：如 Assets/Scripts"
                aria-label="只检出子目录" onChange={e => setDir(i, { sparse: e.target.value })} />
            </div>
          )}
        </div>
      ))}
      {(ownerNeedsCopy || unusedQuick.length > 0) && (
        <div className="dir-quick">
          {ownerNeedsCopy && (
            <button type="button" className="chip-btn primary-chip" title={ownerDirs!.map(d => d.path).join('\n')} onClick={copyOwner}>
              ＋ 同群主目录
            </button>
          )}
          {unusedQuick.map(p => (
            <button key={p} type="button" className="chip-btn" title={`添加 ${p}`} onClick={() => addOne(p)}>
              ＋ {repoName(p)}
            </button>
          ))}
        </div>
      )}
      <div className="dir-add-bar">
        <button type="button" className="btn ghost sm" onClick={() => onChange([...dirs, { path: '', mode: 'direct', access: 'write', sparse: '' }])}>＋ 添加工作目录</button>
        {allowRef && <button type="button" className="btn ghost sm" onClick={() => onChange([...dirs, { path: '', mode: 'direct', access: 'read', sparse: '' }])}>＋ 只读参考目录</button>}
      </div>
      {hint && <small className="muted">{hint}</small>}
    </div>
  );
}

// ---- group folder modal (pure sidebar organization, no directories) ----

export function FolderModal({ folder, onClose }: { folder?: GroupFolder; onClose: () => void }) {
  const [name, setName] = useState(folder?.name ?? '');
  const { busy, error, run } = useSubmit(async () => {
    const { folder: saved } = await api<{ folder: GroupFolder }>(
      folder ? 'PATCH' : 'POST',
      folder ? `/api/folders/${folder.id}` : '/api/folders',
      { name: name.trim() },
    );
    actions.onEvent({ type: 'folder.upserted', folder: saved });
    actions.selectFolder(saved.id);
    onClose();
  });
  const del = useSubmit(async () => {
    if (!folder || !confirm(`删除分组「${folder.name}」？里面的群聊不会被删除，会保留在「全部群聊」中。`)) return;
    await api('DELETE', `/api/folders/${folder.id}`);
    actions.onEvent({ type: 'folder.deleted', folderId: folder.id });
    actions.selectFolder(ALL_FOLDERS);
    onClose();
  });
  return (
    <Modal title={folder ? '分组设置' : '新建分组'} sub="分组只用于整理你自己的左侧群聊列表，不影响群里其他人，也不绑定代码目录。" onClose={onClose}>
      <div className="field">
        <label>分组名称</label>
        <input value={name} maxLength={60} placeholder="例如：核心功能、日常排查、跨端联调" autoFocus
          onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && name.trim() && run()} />
      </div>
      {(error || del.error) && <div className="error">{error || del.error}</div>}
      <div className="modal-foot">
        {folder && <button type="button" className="btn ghost danger" disabled={del.busy} onClick={del.run}>删除分组</button>}
        <span className="grow" />
        <button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={run}>保存</button>
      </div>
    </Modal>
  );
}

// Shared guardrail fields (ceiling, diff sharing, per-group budget cap),
// used as a collapsible override on join and directly inside MemberSettingsModal.

const GUARD_TIERS: PermissionTier[] = ['readonly', 'default', 'full', 'bypass'];
const REMOTE_GUARD_TIERS: PermissionTier[] = ['readonly', 'default', 'full'];

export function GuardrailsEditor({
  value, onChange, allowUnsetCeiling = false, isRemoteNode = false, onNodeDefaults, collapsible = true,
}: {
  value: GuardrailDraft;
  onChange: (next: GuardrailDraft) => void;
  allowUnsetCeiling?: boolean;
  isRemoteNode?: boolean;
  onNodeDefaults?: () => void;
  collapsible?: boolean;
}) {
  const numBudget = Math.max(0, Number(value.budget) || 0);
  const tiers = isRemoteNode && value.ceiling !== 'bypass' ? REMOTE_GUARD_TIERS : GUARD_TIERS;
  const summary = `个人防护 · 上限 ${value.ceiling ? PERMISSION_TIERS[value.ceiling].label : '随群设置'} · diff ${value.shareDiff ? '上传' : '不上传'} · 单 AI ${numBudget > 0 ? `$${numBudget}` : '不限'}`;
  const body = (
    <div className="adv-body">
      <div className="field">
        <label className="field-label">
          <span>权限上限（群设得再宽也不会超过这里）</span>
          {onNodeDefaults && <button type="button" className="link-btn" onClick={onNodeDefaults}>修改电脑默认值…</button>}
        </label>
        <div className="seg">
          {allowUnsetCeiling && (
            <button type="button" className={value.ceiling === null ? 'on' : ''} onClick={() => onChange({ ...value, ceiling: null })}>随群</button>
          )}
          {tiers.map(t => (
            <button key={t} type="button" className={value.ceiling === t ? 'on' : ''} onClick={() => onChange({ ...value, ceiling: t })}>{PERMISSION_TIERS[t].label}</button>
          ))}
        </div>
      </div>
      <label className={`check-card ${value.shareDiff ? 'on' : ''}`}>
        <input type="checkbox" checked={value.shareDiff} onChange={e => onChange({ ...value, shareDiff: e.target.checked })} />
        <span>
          <b>合并后把 diff 发到群里</b>
          <small>使用 worktree / 分支模式时，不勾则只报改了哪些文件和行数，源码仅自己可见</small>
        </span>
      </label>
      <div className="field">
        <label className="field-label"><span>本群单 AI 最多花费（美元）</span><span className="opt">0 = 只受群预算限制</span></label>
        <input type="number" min={0} max={10000} step={1} value={value.budget} onChange={e => onChange({ ...value, budget: e.target.value })} />
      </div>
    </div>
  );
  if (!collapsible) return body;
  return (
    <details className="adv-box">
      <summary>{summary}</summary>
      {body}
    </details>
  );
}

// A definition that can join a group right now.
const usableDef = (d: AgentDefInfo) => !d.problems.length && !!d.model;

// ---- unified GroupModal: one group model for solo, multi-repo, and team collab ----

export function GroupModal({ folderId: initialFolderId, onClose }: { folderId: string | null; onClose: () => void }) {
  const me = useStore(s => s.me)!;
  const isHubOwner = me.role === 'owner';
  const folders = useStore(s => s.folders);
  const recentDirs = useStore(s => s.recentDirs);
  const catalog = useStore(s => s.catalog);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const [name, setName] = useState('');
  const [folderId, setFolderId] = useState<string>(initialFolderId ?? '');
  const [branch, setBranch] = useState('');
  const [requirement, setRequirement] = useState('');
  const [starter, setStarter] = useState(false);
  const [collabFlow, setCollabFlow] = useState(false);
  const [permission, setPermission] = useState<PermissionTier>('default');
  const [defs, setDefs] = useState<AgentDefInfo[] | null>(null);
  const [owner, setOwner] = useState<string | null>(null);
  const [ownerModelId, setOwnerModelId] = useState('');
  const [ownerDirs, setOwnerDirs] = useState<DirDraft[]>([]);
  const [localNodeId, setLocalNodeId] = useState<string | null>(null);
  const [localNodeHere, setLocalNodeHere] = useState(false);
  const [nodeInitDone, setNodeInitDone] = useState(false);
  const [nodeRecentDirs, setNodeRecentDirs] = useState<RecentDir[]>([]);
  const [guard, setGuard] = useState<GuardrailDraft>({ ceiling: null, shareDiff: true, budget: '0' });
  const [guardDirty, setGuardDirty] = useState(false);
  const ownerTouched = useRef(false);
  const nodes = useStore(s => s.nodes);

  useEffect(() => {
    void actions.loadRecentDirs();
    if (isHubOwner) void actions.loadCatalog();
    let live = true;
    (async () => {
      const list = await actions.loadNodes().catch(() => [] as NodeInfo[]);
      let chosen: NodeInfo | undefined;
      let isHere = false;
      if (desktop) {
        const st = await desktop.node.status().catch(() => null);
        if (st?.paired && st.nodeId && (!st.userId || st.userId === me.id)) {
          // Verify the local desktop node still exists and is online on this server.
          const matched = list.find(x => x.id === st.nodeId && x.online);
          if (matched) { chosen = matched; isHere = true; }
        }
      }
      if (!chosen && !isHubOwner) {
        chosen = list.find(x => x.online);
      }
      if (!live) return;
      const nodeId = chosen?.id ?? null;
      setLocalNodeId(nodeId);
      setLocalNodeHere(isHere);
      setGuardDirty(false);
      setGuard(chosen
        ? { ceiling: chosen.ceiling, shareDiff: chosen.shareDiff, budget: String(chosen.groupBudgetUsd) }
        : { ceiling: null, shareDiff: true, budget: '0' });
      if (nodeId) {
        void actions.loadNodeCatalog(nodeId);
        api<{ dirs: RecentDir[] }>('GET', `/api/recent-dirs?nodeId=${encodeURIComponent(nodeId)}`)
          .then(r => { if (live) setNodeRecentDirs(r.dirs); }).catch(() => {});
      }
      setNodeInitDone(true);
    })().catch(() => { if (live) setNodeInitDone(true); });
    return () => { live = false; };
  }, [isHubOwner, me.id]);

  // Re-fetch role definitions whenever the resolved catalog updates (e.g. slow
  // Antigravity probe finishing live), without clobbering a manual owner choice.
  const ownerCatCheckedAt = localNodeId ? nodeCatalogs[localNodeId]?.checkedAt : (isHubOwner ? catalog.checkedAt : undefined);
  useEffect(() => {
    if (!nodeInitDone) return;
    let live = true;
    api<DefLibrary>('GET', localNodeId ? `/api/defs?nodeId=${encodeURIComponent(localNodeId)}` : '/api/defs')
      .then(l => {
        if (!live) return;
        const rows = l.agents.filter(a => !a.shadowedBy);
        const rank = (a: AgentDefInfo) => (a.id === CAPTAIN_DEF ? 0 : a.scope === 'builtin' ? 1 : 2);
        rows.sort((a, b) => rank(a) - rank(b));
        setDefs(rows);
        if (!ownerTouched.current) {
          const captain = rows.find(a => a.id === CAPTAIN_DEF);
          setOwner((isHubOwner || !!localNodeId) && captain && usableDef(captain) ? captain.id : null);
        }
      })
      .catch(() => { if (live) setDefs([]); });
    return () => { live = false; };
  }, [nodeInitDone, localNodeId, ownerCatCheckedAt, isHubOwner]);

  // Keep guardrails synced with node defaults until the user edits them.
  const localNode = localNodeId ? nodes.find(n => n.id === localNodeId) : undefined;
  useEffect(() => {
    if (guardDirty) return;
    if (localNode) {
      setGuard({ ceiling: localNode.ceiling, shareDiff: localNode.shareDiff, budget: String(localNode.groupBudgetUsd) });
    } else if (!localNodeId) {
      setGuard({ ceiling: null, shareDiff: true, budget: '0' });
    }
  }, [guardDirty, localNodeId, localNode?.ceiling, localNode?.shareDiff, localNode?.groupBudgetUsd]);

  const canConfigureOwner = isHubOwner || !!localNodeId;

  const { busy, error, run } = useSubmit(async () => {
    const dirs = canConfigureOwner && owner ? serializeDirDrafts(ownerDirs) : [];
    const ownerBudget = Math.max(0, Number(guard.budget) || 0);
    const { group } = await api<{ group: Group }>('POST', '/api/groups', {
      name: name.trim(),
      folderId: folderId || null,
      permission,
      collabFlow,
      starterDocs: starter,
      requirement,
      ...(branch.trim() ? { featureBranch: branch.trim() } : {}),
      ...(owner ? {
        owner: {
          def: owner,
          ...(localNodeId ? { nodeId: localNodeId } : {}),
          ...(ownerModelId ? { modelId: ownerModelId } : {}),
          ...(dirs.length ? { dirs } : {}),
          // Only send guardrails when explicitly edited; otherwise server inherits computer defaults cleanly.
          ...(canConfigureOwner && guardDirty ? { ceiling: guard.ceiling, shareDiff: guard.shareDiff, groupBudgetUsd: ownerBudget } : {}),
        },
      } : {}),
    });
    if (dirs.length && !localNodeId) void actions.loadRecentDirs();
    actions.onEvent({ type: 'group.upserted', group });
    await actions.openGroup(group.id);
    onClose();
  });

  const captain = defs?.find(a => a.id === CAPTAIN_DEF);
  const others = (defs ?? []).filter(a => a !== captain);
  const pickedOwner = defs?.find(a => a.id === owner);
  const ownerCatalog = localNodeId ? nodeCatalogs[localNodeId] : (isHubOwner ? catalog : null);
  const availCatalogModels = (ownerCatalog?.models ?? []).filter(m => ownerCatalog?.runtimes.find(r => r.runtime === m.runtime)?.available !== false);
  const card = (d: AgentDefInfo, wide = false) => {
    const usable = usableDef(d);
    return (
      <div key={d.file} className={`agent-card ${owner === d.id ? 'on' : ''} ${usable ? '' : 'off'} ${wide ? 'wide' : ''}`}
        title={usable ? d.description : d.problems.join('；')} onClick={() => { if (usable) { ownerTouched.current = true; setOwner(d.id); setOwnerModelId(''); } }}>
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
  const quickDirs = (localNodeId ? nodeRecentDirs : recentDirs).map(r => r.path);

  return (
    <Modal title="新建群聊" size="md" onClose={onClose}
      sub="每个 AI 成员独立绑定自己的代码目录，默认直接修改；随时可以拉入更多 AI 或邀请同事一起协作。">
      <div className="field-row">
        <div className="field grow">
          <label className="field-label"><span>群名称</span></label>
          <input value={name} autoFocus placeholder="例如：订单导出功能" maxLength={60}
            onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && name.trim() && defs && run()} />
        </div>
        {folders.length > 0 && (
          <div className="field folder-pick">
            <label className="field-label"><span>分组</span><span className="opt">选填</span></label>
            <select value={folderId} onChange={e => setFolderId(e.target.value)}>
              <option value="">不分组</option>
              {folders.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </div>
        )}
      </div>

      <div className="field">
        <label className="field-label"><span>群主 AI</span><span className="opt">选填 · 之后随时可设或更换，单 AI 无群主也会自动回复</span></label>
        {defs === null ? <div className="muted small">读取中…</div> : (
          <div className="agent-grid owner-pick">
            {captain && card(captain, true)}
            {others.map(d => card(d))}
            <div className={`agent-card ${owner === null ? 'on' : ''}`} onClick={() => { ownerTouched.current = true; setOwner(null); }}>
              <div><b>暂不设群主</b><small>单 AI 时自动回复；多个 AI 时按 @ 触发</small></div>
            </div>
          </div>
        )}
      </div>

      {canConfigureOwner && owner && availCatalogModels.length > 0 && (
        <div className="field">
          <label className="field-label">
            <span>{pickedOwner?.name ?? '群主'}使用的模型</span>
            <span className="opt">默认按角色自动匹配，也可当场切换</span>
          </label>
          <select value={ownerModelId} onChange={e => setOwnerModelId(e.target.value)}>
            <option value="">自动推荐（{pickedOwner?.model ?? '按本机可用模型'}）</option>
            {availCatalogModels.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
          </select>
        </div>
      )}

      {canConfigureOwner && owner && (
        <div className="field">
          <label className="field-label">
            <span>{pickedOwner?.name ?? '群主'}绑定的目录</span>
            <span className="opt">选填 · 之后群主拉入/创建的 AI 会默认继承这些目录</span>
          </label>
          <DirListEditor dirs={ownerDirs} onChange={setOwnerDirs} quickDirs={quickDirs}
            nodeId={localNodeId} allowFor={localNodeHere && localNodeId ? localNodeId : undefined}
            allowMode={pickedOwner?.access !== 'read'}
            hint="默认「直接修改」：改动直接落在真实目录；需要隔离时可切换为 worktree 或本群分支。" />
        </div>
      )}

      {localNodeId && owner && (
        <GuardrailsEditor value={guard} onChange={next => { setGuard(next); setGuardDirty(true); }}
          isRemoteNode onNodeDefaults={() => actions.openModal('computers')} />
      )}

      <div className="field">
        <label className="field-label"><span>权限</span><span className="opt">之后可在群顶部随时修改</span></label>
        <div className="seg">{(['readonly', 'default', 'full', ...(isHubOwner ? ['bypass'] : [])] as PermissionTier[]).map(t => (
          <button key={t} type="button" className={permission === t ? 'on' : ''} onClick={() => setPermission(t)}>{PERMISSION_TIERS[t].label}</button>
        ))}</div>
        <div className="seg-desc">{(['readonly', 'default', 'full', 'bypass'] as PermissionTier[]).map(t => (
          <small key={t} className={permission === t ? 'on' : ''} aria-hidden={permission !== t}>{PERMISSION_TIERS[t].desc}</small>
        ))}</div>
      </div>

      <details className="adv-box">
        <summary>协作流程与共享资料（选填）</summary>
        <div className="adv-body">
          <div className="field">
            <label className="field-label"><span>需求说明</span><span className="opt">自动写入资料「需求.md」</span></label>
            <textarea className="req-input" rows={3} value={requirement} maxLength={DOC_LIMITS.body}
              placeholder="写下目标、范围或接口约定（可留空，建群后随时补充）"
              onChange={e => setRequirement(e.target.value)} />
          </div>
          <label className={`check-card ${starter ? 'on' : ''}`}>
            <input type="checkbox" checked={starter} onChange={e => setStarter(e.target.checked)} />
            <span>
              <b>初始化共享资料骨架</b>
              <small>创建 需求.md、方案.md、联调.md 等共享文档，方便跨端/多人对齐</small>
            </span>
          </label>
          <label className={`check-card ${collabFlow ? 'on' : ''}`}>
            <input type="checkbox" checked={collabFlow} onChange={e => setCollabFlow(e.target.checked)} />
            <span>
              <b>开启四阶段流程</b>
              <small>需求澄清 → 方案对齐 → 各自实现 → 联调（随时可在群顶部菜单开关）</small>
            </span>
          </label>
          <div className="field">
            <label className="field-label"><span>本群功能分支名</span><span className="opt">仅「本群分支」模式的目录使用</span></label>
            <input value={branch} placeholder="例如 feature/login-v2；不填自动用 agentchat/群号/group" maxLength={200}
              onChange={e => setBranch(e.target.value)} />
          </div>
        </div>
      </details>

      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim() || !defs} onClick={run}>创建</button></div>
    </Modal>
  );
}

// ---- Plan A Split-Workbench MembersModal ----
// Left pane: light tabs (AI 角色 / 裸模型 / 同事) + live search.
// Right pane: independent per-AI accordion cards (each pins its own nodeId,
// dirs, model/effort, and optional guardrail overrides) + colleague pill strip.

const DIR_MODE_SHORT: Record<DirMode, string> = { direct: '直接', worktree: 'worktree', branch: '分支' };

export function MembersModal({ groupId, onClose, onLibrary }: { groupId: string; onClose: () => void; onLibrary?: () => void }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId));
  const me = useStore(s => s.me)!;
  const isOwner = me.role === 'owner';
  const canManage = g ? canManageGroup(g, me) : false;
  const users = useStore(s => s.users);
  const hubRecentDirs = useStore(s => s.recentDirs);
  const nodes = useStore(s => s.nodes);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const hubCatalog = useStore(s => s.catalog);

  const [hereNodeId, setHereNodeId] = useState<string | null>(null);
  const [targetNodeId, setTargetNodeId] = useState<string | null>(null);
  const [nodeInitDone, setNodeInitDone] = useState(false);
  const [defsByNode, setDefsByNode] = useState<Record<string, AgentDefInfo[]>>({});
  const [recentByNode, setRecentByNode] = useState<Record<string, RecentDir[]>>({});

  const [leftTab, setLeftTab] = useState<'roles' | 'models' | 'users'>('roles');
  const [narrowTab, setNarrowTab] = useState<'pick' | 'cart'>('pick');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<PendingAgentDraft[]>([]);
  const [activeUid, setActiveUid] = useState<string | null>(null);
  const [selUsers, setSelUsers] = useState<string[]>([]);
  const [localError, setLocalError] = useState('');
  const uidSeq = useRef(1);

  // Discover paired computer nodes once on open.
  useEffect(() => {
    void actions.loadUsers();
    void actions.loadRecentDirs();
    if (isOwner) void actions.loadCatalog();
    (async () => {
      let hereId: string | null = null;
      if (desktop) {
        const st = await desktop.node.status().catch(() => null);
        if (st?.paired && st.nodeId && (!st.userId || st.userId === me.id)) hereId = st.nodeId;
      }
      setHereNodeId(hereId);
      const list = await actions.loadNodes().catch(() => [] as NodeInfo[]);
      const onlineHere = hereId && list.some(n => n.id === hereId && n.online) ? hereId : null;
      const firstOnline = list.find(n => n.online)?.id ?? null;
      // Hub owner defaults to Hub local unless running from a remote paired desktop;
      // regular members always run on their paired online node.
      const picked = isOwner ? (onlineHere ?? null) : (onlineHere ?? firstOnline);
      setTargetNodeId(picked);
      if (!isOwner && !picked && canManage) setLeftTab('users');
      setNodeInitDone(true);
    })().catch(() => setNodeInitDone(true));
  }, [isOwner, me.id, canManage]);

  // Lazy-load catalog & recent dirs for the currently selected computer
  // WITHOUT clearing already-configured items in the right pane!
  useEffect(() => {
    if (!nodeInitDone || !targetNodeId) return;
    void actions.loadNodeCatalog(targetNodeId);
    api<{ dirs: RecentDir[] }>('GET', `/api/recent-dirs?nodeId=${encodeURIComponent(targetNodeId)}`)
      .then(r => setRecentByNode(prev => ({ ...prev, [targetNodeId]: r.dirs })))
      .catch(() => setRecentByNode(prev => ({ ...prev, [targetNodeId]: prev[targetNodeId] ?? [] })));
  }, [nodeInitDone, targetNodeId]);

  // Re-fetch role definitions when switching computers OR when a node's live
  // model catalog updates (e.g. slow Antigravity probe finishing).
  const activeCatCheckedAt = targetNodeId ? nodeCatalogs[targetNodeId]?.checkedAt : (isOwner ? hubCatalog.checkedAt : undefined);
  useEffect(() => {
    if (!nodeInitDone) return;
    const key = targetNodeId ?? '';
    if (!isOwner && !targetNodeId) {
      setDefsByNode(prev => ({ ...prev, '': [] }));
      return;
    }
    const params = new URLSearchParams();
    if (isOwner && !targetNodeId) params.set('groupId', groupId);
    if (targetNodeId) params.set('nodeId', targetNodeId);
    const q = params.toString();
    let live = true;
    api<DefLibrary>('GET', q ? `/api/defs?${q}` : '/api/defs')
      .then(l => { if (live) setDefsByNode(prev => ({ ...prev, [key]: l.agents.filter(a => !a.shadowedBy) })); })
      .catch(() => { if (live) setDefsByNode(prev => ({ ...prev, [key]: [] })); });
    return () => { live = false; };
  }, [nodeInitDone, targetNodeId, isOwner, groupId, activeCatCheckedAt]);

  const members = g?.members ?? [];
  const inGroup = new Set(members.map(m => m.userId));
  const candidates = users.filter(u => !inGroup.has(u.id) && !u.disabled);
  const activeSelUsers = canManage ? selUsers.filter(id => candidates.some(c => c.id === id)) : [];
  const existingMemberNames = new Set(members.map(m => m.name));
  const selectedHumanNames = new Set(
    activeSelUsers.map(uid => candidates.find(u => u.id === uid)?.name).filter((x): x is string => !!x),
  );
  const onlineNodes = nodes.filter(n => n.online);
  const onlineNodeIds = new Set(onlineNodes.map(n => n.id));
  const targetOnline = !targetNodeId || onlineNodeIds.has(targetNodeId);

  // Keep targetNodeId synced with live computer status:
  //   - If the targeted node goes offline, fall back immediately so <select> never drifts.
  //   - If a regular member opened the modal while offline and their node comes online, pick it up automatically.
  useEffect(() => {
    if (!nodeInitDone) return;
    if (targetNodeId && !targetOnline) {
      setTargetNodeId(isOwner ? null : (nodes.find(n => n.online)?.id ?? null));
    } else if (!isOwner && !targetNodeId) {
      const firstOn = (hereNodeId && nodes.some(n => n.id === hereNodeId && n.online) ? hereNodeId : null)
        ?? nodes.find(n => n.online)?.id
        ?? null;
      if (firstOn) setTargetNodeId(firstOn);
    }
  }, [nodeInitDone, targetNodeId, targetOnline, isOwner, hereNodeId, nodes]);

  const canAddAi = isOwner || !!targetNodeId;
  const showComputerPicker = (isOwner && onlineNodes.length > 0) || (!isOwner && onlineNodes.length > 1);
  const targetKey = targetNodeId ?? '';
  const targetNode = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
  const currentDefs = targetKey in defsByNode ? defsByNode[targetKey]! : null;

  const catalogFor = (nodeId: string | null): Catalog & { loaded?: boolean } =>
    nodeId ? (nodeCatalogs[nodeId] ?? { models: [], runtimes: [], loaded: false }) : hubCatalog;
  const availModelsFor = (nodeId: string | null) => {
    const c = catalogFor(nodeId);
    return c.models.filter(m => c.runtimes.find(r => r.runtime === m.runtime)?.available !== false);
  };
  const quickDirsFor = (nodeId: string | null) => {
    const groupDirs = members.flatMap(m => (m.kind === 'agent' && (m.nodeId ?? null) === (nodeId ?? null) ? (m.dirs ?? []).map(d => d.path) : []));
    const recentList = nodeId ? (recentByNode[nodeId] ?? []) : hubRecentDirs;
    return [...new Set([...groupDirs, ...recentList.map(r => r.path)])];
  };

  const activeCatalog = catalogFor(targetNodeId);
  const sections = modelSections(activeCatalog);
  const q = search.trim().toLowerCase();
  const filteredDefs = (currentDefs ?? []).filter(d => !q || d.name.toLowerCase().includes(q) || d.description.toLowerCase().includes(q) || (d.model ?? '').toLowerCase().includes(q));
  const filteredSections = sections
    .map(s => ({ ...s, models: s.models.filter(m => !q || m.id.toLowerCase().includes(q) || m.client.toLowerCase().includes(q) || (m.provider ?? '').toLowerCase().includes(q) || (m.note ?? '').toLowerCase().includes(q)) }))
    .filter(s => !q || s.models.length > 0);

  const ownerMember = g ? members.find(m => m.id === g.ownerId) : undefined;
  const nodeNameOf = (nodeId: string | null) => (nodeId ? (nodes.find(n => n.id === nodeId)?.name ?? '远程电脑') : '本机 Hub');
  const showComputerBadges = new Set(items.map(x => x.nodeId ?? '')).size > 1
    || items.some(x => (x.nodeId ?? null) !== (targetNodeId ?? null));
  const activeAvailModels = availModelsFor(targetNodeId);

  const addRole = (d: AgentDefInfo) => {
    if (!canAddAi || !usableDef(d)) return;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const uid = `ag-${uidSeq.current++}`;
    setItems(prev => {
      const taken = new Set([...existingMemberNames, ...selectedHumanNames, ...prev.map(x => x.name.trim()).filter(Boolean)]);
      const draft: PendingAgentDraft = {
        uid,
        kind: 'role',
        sourceId: d.id,
        nodeId: targetNodeId,
        name: suggestMemberName(d.name, me.name, taken),
        baseName: d.name,
        avatar: d.avatar,
        access: d.access,
        defModel: d.model ?? '',
        defEffort: d.effort ?? '',
        modelId: '',
        effort: '',
        dirs: [],
        guard: defaultGuardrailForNode(node),
        guardDirty: false,
        showGuard: false,
        showManualDir: false,
        manualPath: '',
      };
      return [...prev, draft];
    });
    setActiveUid(uid);
    setLocalError('');
  };

  const addModel = (m: AgentModel) => {
    if (!canAddAi) return;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const uid = `ag-${uidSeq.current++}`;
    setItems(prev => {
      const taken = new Set([...existingMemberNames, ...selectedHumanNames, ...prev.map(x => x.name.trim()).filter(Boolean)]);
      const draft: PendingAgentDraft = {
        uid,
        kind: 'model',
        sourceId: m.id,
        nodeId: targetNodeId,
        name: suggestMemberName(m.id, me.name, taken),
        baseName: m.id,
        avatar: '',
        access: 'write',
        defModel: m.id,
        defEffort: '',
        modelId: m.id,
        effort: m.defaultEffort ?? '',
        dirs: [],
        guard: defaultGuardrailForNode(node),
        guardDirty: false,
        showGuard: false,
        showManualDir: false,
        manualPath: '',
      };
      return [...prev, draft];
    });
    setActiveUid(uid);
    setLocalError('');
  };

  const patchItem = (uid: string, patch: Partial<PendingAgentDraft>) => {
    setLocalError('');
    setItems(prev => prev.map(x => (x.uid === uid ? { ...x, ...patch } : x)));
  };

  const removeItem = (uid: string) => {
    setLocalError('');
    setItems(prev => {
      const next = prev.filter(x => x.uid !== uid);
      if (activeUid === uid) setActiveUid(next[0]?.uid ?? null);
      return next;
    });
  };

  const toggleDir = (it: PendingAgentDraft, path: string) => {
    const exists = it.dirs.some(d => sameDir(d.path, path));
    const nextDirs = exists
      ? it.dirs.filter(d => !sameDir(d.path, path))
      : [...it.dirs, { path, access: (it.access === 'read' ? 'read' : 'write') as DirAccess, mode: 'direct' as DirMode, branch: '', sparse: '' }];
    patchItem(it.uid, { dirs: nextDirs });
  };

  const addManualDir = (it: PendingAgentDraft) => {
    const p = it.manualPath.trim();
    if (!p) return;
    if (it.dirs.some(d => sameDir(d.path, p))) return patchItem(it.uid, { manualPath: '' });
    patchItem(it.uid, {
      dirs: [...it.dirs, { path: p, access: it.access === 'read' ? 'read' : 'write', mode: 'direct', branch: '', sparse: '' }],
      manualPath: '',
    });
  };

  const browseDir = async (it: PendingAgentDraft) => {
    if (!desktop) return;
    const allowFor = it.nodeId && it.nodeId === hereNodeId ? it.nodeId : undefined;
    if (it.nodeId && !allowFor) return;
    const p = await desktop.pickFolder(undefined, allowFor);
    if (!p) return;
    setLocalError('');
    setItems(prev => prev.map(x => {
      if (x.uid !== it.uid || x.dirs.some(d => sameDir(d.path, p))) return x;
      return {
        ...x,
        dirs: [...x.dirs, { path: p, access: x.access === 'read' ? 'read' : 'write', mode: 'direct', branch: '', sparse: '' }],
      };
    }));
  };

  const inheritOwnerDirs = (it: PendingAgentDraft) => {
    if (!ownerMember?.dirs?.length) return;
    const incoming = copyDirsForRole(toDirDrafts(ownerMember.dirs), it.access);
    const merged = [...it.dirs];
    for (const d of incoming) {
      if (!merged.some(x => sameDir(x.path, d.path))) merged.push(d);
    }
    patchItem(it.uid, { dirs: merged });
  };

  const expandedItem = items.find(x => x.uid === activeUid);
  const sameMachinePeers = expandedItem
    ? items.filter(x => x.uid !== expandedItem.uid && (x.nodeId ?? null) === (expandedItem.nodeId ?? null))
    : [];
  const canCopyToPeers = !!(expandedItem && expandedItem.dirs.some(d => d.path.trim()) && sameMachinePeers.length);

  const copyActiveDirsToPeers = () => {
    if (!expandedItem) return;
    const srcDirs = expandedItem.dirs.filter(d => d.path.trim());
    if (!srcDirs.length) return;
    setItems(prev => prev.map(x => (
      x.uid !== expandedItem.uid && (x.nodeId ?? null) === (expandedItem.nodeId ?? null)
        ? { ...x, dirs: copyDirsForRole(srcDirs, x.access) }
        : x
    )));
  };

  const errorsByUid = new Map<string, string[]>();
  for (const it of items) {
    errorsByUid.set(it.uid, validatePendingAgent(it, {
      existingMemberNames,
      selectedHumanNames,
      allItems: items,
      onlineNodeIds,
      nodeNameOf: id => nodeNameOf(id),
    }));
  }
  const errorCount = [...errorsByUid.values()].filter(e => e.length > 0).length;

  const { busy, error, run } = useSubmit(async () => {
    const firstBad = items.find(x => (errorsByUid.get(x.uid)?.length ?? 0) > 0);
    if (firstBad) {
      const msg = errorsByUid.get(firstBad.uid)![0]!;
      setActiveUid(firstBad.uid);
      setNarrowTab('cart');
      setLocalError(`请先修正「${firstBad.name.trim() || firstBad.baseName}」：${msg}`);
      requestAnimationFrame(() => document.getElementById(`wb-card-${firstBad.uid}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
      return;
    }
    setLocalError('');
    const payload = buildMembersPayload(items, activeSelUsers);
    await api('POST', `/api/groups/${groupId}/members`, payload);
    if (items.some(it => !it.nodeId && it.dirs.some(d => d.path.trim()))) void actions.loadRecentDirs();
    onClose();
  });

  if (!g) return null;

  const count = activeSelUsers.length + items.length;
  const roleCountOf = (id: string) => items.filter(x => x.kind === 'role' && x.sourceId === id).length;
  const modelCountOf = (id: string) => items.filter(x => x.kind === 'model' && (x.modelId || x.sourceId) === id).length;

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || !canAddAi) return;
    e.preventDefault();
    if (leftTab === 'roles') {
      const hit = filteredDefs.find(usableDef);
      if (hit) addRole(hit);
    } else if (leftTab === 'models') {
      const hit = filteredSections.find(s => s.available && s.models.length > 0)?.models[0];
      if (hit) addModel(hit);
    }
  };

  return (
    <Modal title={canManage ? '添加成员' : '拉 AI 进群'} size="workbench"
      sub={`「${g.name}」· 左侧挑选角色、模型或同事，右侧为每位 AI 独立绑定目录与安全防护`} onClose={onClose}>

      {/* Computer selector bar: auto-hidden when only 1 computer is available */}
      {showComputerPicker && (
        <div className="wb-comp-bar">
          <div className="wb-comp-left">
            <span className="muted small">接下来拉入的 AI 运行在</span>
            <select value={targetNodeId ?? ''} onChange={e => setTargetNodeId(e.target.value || null)}>
              {isOwner && <option value="">本机（Hub 服务器）</option>}
              {onlineNodes.map(n => <option key={n.id} value={n.id}>{n.name}{n.id === hereNodeId ? '（这台电脑）' : ''}</option>)}
            </select>
            <span className="wb-comp-pill">
              {targetNode
                ? `默认：${PERMISSION_TIERS[targetNode.ceiling].label} · ${targetNode.shareDiff ? '传 diff' : '不传 diff'} · ${targetNode.groupBudgetUsd > 0 ? `$${targetNode.groupBudgetUsd}` : '不限额'}`
                : '本机 Hub · 默认随群权限'}
            </span>
          </div>
          <div className="wb-comp-right">
            <span className="muted small">切换电脑不清空右栏</span>
            <button type="button" className="link-btn" onClick={() => actions.openModal('computers')}>管理我的电脑…</button>
          </div>
        </div>
      )}

      {/* Narrow-viewport dual-tab switcher (only shown <= 760px via CSS) */}
      <div className="wb-narrow-tabs">
        <button type="button" className={narrowTab === 'pick' ? 'on' : ''} onClick={() => setNarrowTab('pick')}>
          1. 挑选成员
        </button>
        <button type="button" className={narrowTab === 'cart' ? 'on' : ''} onClick={() => setNarrowTab('cart')}>
          2. 待加入清单 ({count}){errorCount > 0 && <span className="wb-tab-err">⚠</span>}
        </button>
      </div>

      {/* Main Dual-Pane Workbench */}
      <div className={`wb-body ${narrowTab === 'cart' ? 'show-cart' : 'show-pick'}`}>
        {/* Left Pane: Picker Shelf */}
        <section className="wb-left">
          <div className="wb-left-top">
            <div className={`wb-tabs ${canManage ? 'cols-3' : 'cols-2'}`}>
              <button type="button" className={leftTab === 'roles' ? 'on' : ''} onClick={() => setLeftTab('roles')}>
                AI 角色{canAddAi && currentDefs ? ` (${currentDefs.length})` : ''}
              </button>
              <button type="button" className={leftTab === 'models' ? 'on' : ''} onClick={() => setLeftTab('models')}>
                裸模型{canAddAi && activeAvailModels.length ? ` (${activeAvailModels.length})` : ''}
              </button>
              {canManage && (
                <button type="button" className={leftTab === 'users' ? 'on' : ''} onClick={() => setLeftTab('users')}>
                  同事 ({candidates.length})
                </button>
              )}
            </div>
            {leftTab !== 'users' && canAddAi && (
              <div className="wb-search-row">
                <div className="wb-search-box">
                  <input value={search} placeholder={`搜索${leftTab === 'roles' ? '角色' : '模型'}…（回车快速加入首位）`}
                    onChange={e => setSearch(e.target.value)} onKeyDown={onSearchKeyDown} />
                  {search && <button type="button" className="icon-btn wb-search-clr" aria-label="清空" onClick={() => setSearch('')}><Icon name="x" /></button>}
                </div>
                {leftTab === 'roles' && onLibrary && (
                  <button type="button" className="link-btn" onClick={onLibrary}>管理角色库…</button>
                )}
              </div>
            )}
          </div>

          <div className="wb-scroll">
            {leftTab !== 'users' && !canAddAi && nodeInitDone && (
              <div className="warn-box">
                你的电脑当前未连接。连上本机节点后，即可把你的 AI 角色和本机模型拉进任意群聊，代码和 CLI 额度都留在自己电脑上。
                <div><button type="button" className="btn primary sm" onClick={() => actions.openModal('computers')}>打开「我的电脑」连接本机 →</button></div>
              </div>
            )}

            {leftTab === 'roles' && canAddAi && (
              currentDefs === null ? <div className="muted small wb-empty-pad">读取角色库…</div> : (
                <div className="wb-pick-list">
                  {filteredDefs.map(d => {
                    const usable = usableDef(d);
                    const cnt = roleCountOf(d.id);
                    const taken = existingMemberNames.has(d.name);
                    return (
                      <div key={d.id} className={`wb-pick-item ${cnt ? 'picked' : ''} ${usable ? '' : 'off'}`}
                        title={usable ? (taken ? `${d.description}\n群里已有同名成员，加入后自动建议新名字` : d.description) : d.problems.join('；')}>
                        <Avatar m={{ name: d.name, def: { avatar: d.avatar } }} size="sm" />
                        <div className="wb-pick-info">
                          <div className="wb-pick-title">
                            <b>{d.name}</b>
                            {d.access === 'read' && <span className="tag">只读</span>}
                            {taken && <span className="tag warn">已有同名</span>}
                            <span className="tag">{DEF_SCOPE_LABEL[d.scope]}</span>
                          </div>
                          <small>{usable ? `${d.model}${d.effort ? ' · ' + d.effort : ''}${d.description ? ' · ' + d.description : ''}` : `不可用：${d.problems[0]}`}</small>
                        </div>
                        <button type="button" className={`btn sm ${cnt ? 'wb-added-btn' : 'ghost'}`} disabled={!usable} onClick={() => addRole(d)}>
                          {cnt ? `＋再加 (${cnt})` : '＋加入'}
                        </button>
                      </div>
                    );
                  })}
                  {!filteredDefs.length && <div className="muted small wb-empty-pad">{search ? `没有匹配「${search}」的角色。` : '没有可用角色。'}</div>}
                </div>
              )
            )}

            {leftTab === 'models' && canAddAi && (
              <div className="wb-pick-list">
                {filteredSections.map(s => (
                  <Fragment key={s.runtime}>
                    <div className="wb-sec-h">{s.label}{!s.available && <span className="muted"> · {s.reason ?? '不可用'}</span>}</div>
                    {s.available && s.models.map(m => {
                      const cnt = modelCountOf(m.id);
                      const taken = existingMemberNames.has(m.id);
                      return (
                        <div key={m.id} className={`wb-pick-item ${cnt ? 'picked' : ''}`}
                          title={[m.model ? `模型：${m.model}` : '由运行时自动选择模型', m.tags?.strengths.length ? `擅长：${m.tags.strengths.join('、')}` : ''].filter(Boolean).join('\n')}>
                          <Avatar m={{ name: m.id }} size="sm" />
                          <div className="wb-pick-info">
                            <div className="wb-pick-title">
                              <b>{m.id}</b>
                              {taken && <span className="tag warn">已有同名</span>}
                            </div>
                            <small>{[m.provider, m.note].filter(Boolean).join(' · ') || m.client}</small>
                            <TagChips t={m.tags} />
                          </div>
                          <button type="button" className={`btn sm ${cnt ? 'wb-added-btn' : 'ghost'}`} onClick={() => addModel(m)}>
                            {cnt ? `＋再加 (${cnt})` : '＋加入'}
                          </button>
                        </div>
                      );
                    })}
                  </Fragment>
                ))}
                {(!targetNodeId ? !hubCatalog.loaded : !(targetNodeId in nodeCatalogs)) && (
                  <div className="muted small wb-empty-pad">正在检测{targetNode ? `「${targetNode.name}」` : '本机'}的模型列表……</div>
                )}
                {filteredSections.length === 0 && (targetNodeId ? targetNodeId in nodeCatalogs : hubCatalog.loaded) && (
                  <div className="muted small wb-empty-pad">{search ? `没有匹配「${search}」的模型。` : '这台电脑暂无可用模型。'}</div>
                )}
              </div>
            )}

            {leftTab === 'users' && canManage && (
              <div className="wb-pick-list">
                {candidates.map(u => {
                  const on = selUsers.includes(u.id);
                  return (
                    <div key={u.id} className={`wb-pick-item click ${on ? 'picked' : ''}`}
                      onClick={() => setSelUsers(on ? selUsers.filter(x => x !== u.id) : [...selUsers, u.id])}>
                      <Avatar m={{ ...u, kind: 'human' }} size="sm" online={u.online} />
                      <div className="wb-pick-info">
                        <div className="wb-pick-title"><b>{u.name}</b></div>
                        <small>{u.online ? '在线' : '离线'}</small>
                      </div>
                      <span className={`wb-pick-check ${on ? 'on' : ''}`}>{on ? '✓ 已选' : '＋邀请'}</span>
                    </div>
                  );
                })}
                {!candidates.length && <div className="muted small wb-empty-pad">没有可邀请的同事。先在左侧「团队」里生成邀请链接。</div>}
              </div>
            )}
          </div>
        </section>

        {/* Right Pane: Independent Per-AI Configuration Cart */}
        <section className="wb-right">
          <div className="wb-right-top">
            <span className="wb-right-title">
              待加入清单
              <small className="muted">
                {items.length ? ` · ${items.length} 位 AI（点击切换展开）` : activeSelUsers.length ? ` · ${activeSelUsers.length} 位同事` : ' · 每位 AI 独立绑目录与防护'}
              </small>
            </span>
            {canCopyToPeers && (
              <button type="button" className="link-btn" onClick={copyActiveDirsToPeers}
                title={`把「${expandedItem!.name}」的目录复制到同电脑其余 ${sameMachinePeers.length} 位 AI`}>
                复制到同机其余 AI ({sameMachinePeers.length})
              </button>
            )}
          </div>

          <div className="wb-scroll wb-right-list">
            {/* Colleague pill strip */}
            {activeSelUsers.length > 0 && (
              <div className="wb-users-card">
                <div className="wb-users-head">
                  <b>邀请同事加入群聊（{activeSelUsers.length}）</b>
                  <span className="muted small">进群后可在各自电脑拉自己的 AI</span>
                </div>
                <div className="wb-user-pills">
                  {activeSelUsers.map(uid => {
                    const u = candidates.find(x => x.id === uid);
                    if (!u) return null;
                    return (
                      <span key={uid} className="wb-user-pill">
                        {u.name}
                        <button type="button" aria-label={`移除 ${u.name}`} onClick={() => setSelUsers(selUsers.filter(x => x !== uid))}>✕</button>
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Empty placeholder ONLY when 0 AIs AND 0 colleagues */}
            {items.length === 0 && activeSelUsers.length === 0 && (
              <div className="wb-empty-cart">
                <b>从左侧挑选角色、模型或同事</b>
                <p>点「＋加入」后会立刻在这里展开配置卡，点一下常用目录即可完成绑定。</p>
                <div className="wb-empty-hints">
                  <span>
                    {canAddAi
                      ? `当前电脑：${nodeNameOf(targetNodeId)} · ${targetNode
                        ? `默认 ${PERMISSION_TIERS[targetNode.ceiling].label} / ${targetNode.shareDiff ? '传 diff' : '不传 diff'} / ${targetNode.groupBudgetUsd > 0 ? `$${targetNode.groupBudgetUsd}` : '不限额'}`
                        : '随群权限'}`
                      : '电脑未连接 · 连接后即可拉入自己的 AI'}
                  </span>
                  {canAddAi && ownerMember && (ownerMember.nodeId ?? null) === (targetNodeId ?? null) && (ownerMember.dirs?.length ?? 0) > 0 && (
                    <span>群主目录：{ownerMember.dirs!.map(d => repoName(d.path)).join('、')}</span>
                  )}
                </div>
              </div>
            )}

            {/* Independent Per-AI Accordion Cards */}
            {items.map(it => {
              const open = activeUid === it.uid;
              const itNode = it.nodeId ? nodes.find(n => n.id === it.nodeId) : undefined;
              const errs = errorsByUid.get(it.uid) ?? [];
              const hasErr = errs.length > 0;
              const itModels = availModelsFor(it.nodeId);
              const pickedModelObj = itModels.find(m => m.id === (it.modelId || it.defModel));
              const effGuard = it.guardDirty ? it.guard : defaultGuardrailForNode(itNode);
              const tiers: (PermissionTier | null)[] = it.nodeId
                ? (effGuard.ceiling === 'bypass' ? ['readonly', 'default', 'full', 'bypass'] : ['readonly', 'default', 'full'])
                : [null, 'readonly', 'default', 'full', 'bypass'];
              const itQuickDirs = quickDirsFor(it.nodeId);
              const canInheritOwner = !!(ownerMember && (ownerMember.nodeId ?? null) === (it.nodeId ?? null) && (ownerMember.dirs?.length ?? 0) > 0);
              const canBrowse = !!(desktop && (!it.nodeId || it.nodeId === hereNodeId));
              const listId = `wb-dirs-${it.uid}`;
              const displayModel = it.modelId || it.defModel || it.sourceId;

              return (
                <div key={it.uid} id={`wb-card-${it.uid}`} className={`wb-card ${open ? 'open' : ''} ${hasErr ? 'has-err' : ''}`}>
                  <div className="wb-card-head" onClick={() => setActiveUid(open ? null : it.uid)}>
                    <Avatar m={{ name: it.name || it.baseName, def: it.avatar ? { avatar: it.avatar } : null }} size="sm" />
                    <div className="wb-card-meta">
                      <div className="wb-card-top">
                        <b>{it.name.trim() || '（未命名）'}</b>
                        <span className="wb-card-model">{displayModel}</span>
                        {showComputerBadges && <span className="tag">{nodeNameOf(it.nodeId)}</span>}
                        {hasErr && <span className="tag err">⚠ {errs[0]}</span>}
                      </div>
                      {!open && (
                        <div className="wb-card-sum">
                          <span>
                            {it.dirs.length
                              ? it.dirs.map(d => `${repoName(d.path)}(${d.access === 'read' ? '只读' : DIR_MODE_SHORT[d.mode]})`).join(' · ')
                              : '未绑目录'}
                          </span>
                          <span className="sep">|</span>
                          <span className={it.guardDirty ? 'accent' : ''}>{formatGuardSummary(it, itNode)}</span>
                        </div>
                      )}
                    </div>
                    <span className="wb-caret">{open ? '▾' : '▸'}</span>
                    <button type="button" className="icon-btn wb-card-rm" aria-label="移除" title="移出清单"
                      onClick={e => { e.stopPropagation(); removeItem(it.uid); }}><Icon name="x" /></button>
                  </div>

                  {open && (
                    <div className="wb-card-body">
                      {/* Name + Model (+ Effort if supported) */}
                      <div className="wb-grid-2">
                        <label className="wb-field">
                          <span>群内显示名</span>
                          <input value={it.name} maxLength={32} placeholder={it.baseName}
                            className={errs.some(e => !e.startsWith('电脑「')) ? 'err-in' : ''}
                            onChange={e => patchItem(it.uid, { name: e.target.value })} />
                        </label>
                        <label className="wb-field">
                          <span>使用模型{it.nodeId ? `（${nodeNameOf(it.nodeId)}）` : ''}</span>
                          <div className="wb-model-row">
                            <select value={it.modelId} onChange={e => {
                              const nextMid = e.target.value;
                              const nextM = itModels.find(m => m.id === (nextMid || it.defModel));
                              const preferredEffort = it.effort || it.defEffort;
                              const nextEff = nextM?.efforts.length
                                ? (preferredEffort && nextM.efforts.includes(preferredEffort) ? preferredEffort : nextM.defaultEffort)
                                : '';
                              patchItem(it.uid, { modelId: nextMid, effort: it.kind === 'model' ? nextEff : (nextMid ? nextEff : '') });
                            }}>
                              {it.kind === 'role' && <option value="">自动推荐（{it.defModel || '按电脑可用模型'}）</option>}
                              {it.modelId && !itModels.some(m => m.id === it.modelId) && (
                                <option value={it.modelId}>{it.modelId}</option>
                              )}
                              {itModels.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
                            </select>
                            {pickedModelObj && pickedModelObj.efforts.length > 0 && (it.kind === 'model' || it.modelId) && (
                              <select className="wb-eff-sel" aria-label="思考力度"
                                value={it.effort || pickedModelObj.defaultEffort}
                                onChange={e => patchItem(it.uid, { effort: e.target.value })}>
                                {pickedModelObj.efforts.map(ef => <option key={ef} value={ef}>{ef}</option>)}
                              </select>
                            )}
                          </div>
                        </label>
                      </div>

                      {/* Per-AI Directories */}
                      <div className="wb-sec">
                        <div className="wb-sec-bar">
                          <span>工作目录与只读参考目录</span>
                          <div className="wb-sec-acts">
                            {canInheritOwner && (
                              <button type="button" className="link-btn" onClick={() => inheritOwnerDirs(it)}>沿用群主目录</button>
                            )}
                            <button type="button" className="link-btn muted-link" onClick={() => patchItem(it.uid, { showManualDir: !it.showManualDir })}>
                              {it.showManualDir ? '收起手动路径' : '＋手动输入 / 浏览…'}
                            </button>
                          </div>
                        </div>

                        {itQuickDirs.length > 0 && (
                          <div className="wb-dir-chips">
                            {itQuickDirs.slice(0, 8).map(p => {
                              const bound = it.dirs.find(d => sameDir(d.path, p));
                              const cls = bound ? (bound.access === 'read' ? 'ref' : 'on') : '';
                              return (
                                <button key={p} type="button" className={`wb-dir-chip ${cls}`} title={p} onClick={() => toggleDir(it, p)}>
                                  <span>{bound ? (bound.access === 'read' ? '👁' : '✓') : '＋'}</span>
                                  <span>{repoName(p)}</span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {it.showManualDir && (
                          <div className="wb-manual-dir">
                            {itQuickDirs.length > 0 && (
                              <datalist id={listId}>{itQuickDirs.map(p => <option key={p} value={p} />)}</datalist>
                            )}
                            <input list={itQuickDirs.length > 0 ? listId : undefined} value={it.manualPath}
                              placeholder="输入本地目录路径，例如 D:\code\project"
                              onChange={e => patchItem(it.uid, { manualPath: e.target.value })}
                              onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addManualDir(it); } }} />
                            <button type="button" className="btn sm primary" disabled={!it.manualPath.trim()} onClick={() => addManualDir(it)}>添加</button>
                            {canBrowse && (
                              <button type="button" className="btn sm ghost" onClick={() => void browseDir(it)}>浏览…</button>
                            )}
                          </div>
                        )}

                        {it.dirs.length > 0 ? (
                          <div className="wb-bound-dirs">
                            {it.dirs.map((d, idx) => (
                              <div key={`${d.path}-${idx}`} className="wb-bound-dir">
                                <div className="wb-bound-top">
                                  <span className="wb-bound-path" title={d.path}>{d.path}</span>
                                  <div className="wb-bound-ctrls">
                                    {it.access === 'read' ? (
                                      <span className="tag">只读角色</span>
                                    ) : (
                                      <>
                                        <button type="button" className={`wb-mini-btn ${d.access === 'read' ? 'ref' : ''}`}
                                          onClick={() => patchItem(it.uid, {
                                            dirs: it.dirs.map((x, j) => (j === idx ? { ...x, access: x.access === 'read' ? 'write' : 'read', mode: 'direct' } : x)),
                                          })}>
                                          {d.access === 'read' ? '只读参考' : '可写'}
                                        </button>
                                        {d.access === 'write' && (
                                          <select aria-label="写入模式" value={d.mode}
                                            onChange={e => patchItem(it.uid, {
                                              dirs: it.dirs.map((x, j) => (j === idx ? { ...x, mode: e.target.value as DirMode } : x)),
                                            })}>
                                            <option value="direct">直接修改</option>
                                            <option value="worktree">worktree</option>
                                            <option value="branch">本群分支</option>
                                          </select>
                                        )}
                                      </>
                                    )}
                                    <button type="button" className="icon-btn wb-mini-rm" aria-label="移除目录"
                                      onClick={() => patchItem(it.uid, { dirs: it.dirs.filter((_, j) => j !== idx) })}><Icon name="x" /></button>
                                  </div>
                                </div>
                                {it.access !== 'read' && d.access === 'write' && d.mode === 'branch' && (
                                  <div className="wb-branch-row">
                                    <input value={d.branch ?? ''} placeholder="分支名（留空用本群默认分支）"
                                      onChange={e => patchItem(it.uid, {
                                        dirs: it.dirs.map((x, j) => (j === idx ? { ...x, branch: e.target.value } : x)),
                                      })} />
                                    <input value={d.sparse} placeholder="只检出子目录（选填，逗号分隔）"
                                      onChange={e => patchItem(it.uid, {
                                        dirs: it.dirs.map((x, j) => (j === idx ? { ...x, sparse: e.target.value } : x)),
                                      })} />
                                  </div>
                                )}
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="muted small">
                            {itQuickDirs.length ? '未绑目录（点上方最近目录一键绑定，或留空仅对话）' : '未绑目录（点右上角「＋手动输入 / 浏览」添加，或留空仅对话）'}
                          </div>
                        )}
                      </div>

                      {/* Per-AI Guardrails */}
                      <div className="wb-guard">
                        <div className="wb-guard-bar">
                          <span className={it.guardDirty ? 'accent' : 'muted'}>{formatGuardSummary(it, itNode)}</span>
                          <div className="wb-sec-acts">
                            {it.guardDirty && (
                              <button type="button" className="link-btn muted-link"
                                onClick={() => patchItem(it.uid, { guard: defaultGuardrailForNode(itNode), guardDirty: false })}>恢复默认</button>
                            )}
                            <button type="button" className="link-btn" onClick={() => patchItem(it.uid, { showGuard: !it.showGuard })}>
                              {it.showGuard ? '收起' : '单独覆盖'}
                            </button>
                          </div>
                        </div>
                        {it.showGuard && (
                          <div className="wb-guard-body">
                            <div className="wb-guard-row">
                              <span className="muted small">权限上限</span>
                              <div className="seg sm">
                                {tiers.map(t => (
                                  <button key={t ?? 'null'} type="button" className={effGuard.ceiling === t ? 'on' : ''}
                                    onClick={() => patchItem(it.uid, { guard: { ...effGuard, ceiling: t }, guardDirty: true })}>
                                    {t ? PERMISSION_TIERS[t].label : '随群'}
                                  </button>
                                ))}
                              </div>
                              {it.nodeId && (
                                <button type="button" className="link-btn" onClick={() => actions.openModal('computers')}>修改电脑默认…</button>
                              )}
                            </div>
                            <div className="wb-guard-row">
                              <label className="node-check">
                                <input type="checkbox" checked={effGuard.shareDiff}
                                  onChange={e => patchItem(it.uid, { guard: { ...effGuard, shareDiff: e.target.checked }, guardDirty: true })} />
                                <span>合并后把 diff 发到群里</span>
                              </label>
                              <label className="node-budget">
                                <span className="muted small">单 AI 上限 $</span>
                                <input type="number" min={0} max={10000} step={1} value={effGuard.budget}
                                  onChange={e => patchItem(it.uid, { guard: { ...effGuard, budget: e.target.value }, guardDirty: true })} />
                              </label>
                            </div>
                          </div>
                        )}
                      </div>

                      {hasErr && (
                        <div className="error wb-card-err">{errs.join('；')}</div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>

      {(localError || error) && <div className="error wb-foot-err">{localError || error}</div>}
      <div className="wb-foot">
        <div className="wb-foot-info">
          <span>
            已选 <b>{items.length}</b> 位 AI{activeSelUsers.length > 0 ? <>、<b>{activeSelUsers.length}</b> 位同事</> : null}
          </span>
          {errorCount > 0 && <span className="tag err">{errorCount} 项需修正</span>}
        </div>
        <div className="wb-foot-acts">
          {narrowTab === 'pick' && count > 0 && (
            <button type="button" className="btn ghost wb-narrow-next" onClick={() => setNarrowTab('cart')}>去配置 ({count}) →</button>
          )}
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={busy || !count} onClick={run}>
            {busy ? '添加中…' : `添加${count ? ` ${count} 位` : ''}`}
          </button>
        </div>
      </div>
    </Modal>
  );
}
