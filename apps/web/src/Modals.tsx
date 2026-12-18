import { Fragment, useEffect, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDefInfo, AgentModel, Catalog, DefLibrary, DirAccess, DirMode, Group, GroupFolder, MemberDirPlan, NodeInfo, RecentDir, Runtime } from '@agentchat/shared';
import { canManageGroup, CAPTAIN_DEF, DEF_SCOPE_LABEL, DOC_LIMITS, PERMISSION_TIERS, type PermissionTier } from '@agentchat/shared';
import { api } from './api.ts';
import { actions, ALL_FOLDERS, useStore } from './store.ts';
import { Avatar, repoName } from './parts.tsx';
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

export function Modal({ title, sub, children, onClose, wide, size }: { title: string; sub?: string; children: ReactNode; onClose: () => void; wide?: boolean; size?: 'md' | 'wide' }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  // On <body>, so a dialog opened from a panel that hides on narrow screens
  // (the inspector) stays on screen.
  const cls = wide || size === 'wide' ? 'wide' : size === 'md' ? 'md' : '';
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

export interface DirDraft {
  path: string;
  mode: DirMode;
  access: DirAccess;
  sparse: string;
}

export const toDirDrafts = (dirs: Pick<MemberDirPlan, 'path' | 'mode' | 'access' | 'sparse'>[] = []): DirDraft[] =>
  dirs.map(d => ({ path: d.path, mode: d.mode ?? 'direct', access: d.access ?? 'write', sparse: (d.sparse ?? []).join(', ') }));

export const serializeDirDrafts = (dirs: DirDraft[]) =>
  dirs.filter(d => d.path.trim()).map(d => {
    const sparse = d.mode === 'branch' ? d.sparse.split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean) : [];
    return {
      path: d.path.trim(),
      access: d.access,
      mode: d.access === 'read' ? 'direct' as const : d.mode,
      ...(sparse.length ? { sparse } : {}),
    };
  });

const sameDir = (a: string, b: string) => a.trim().replace(/[\\/]+$/, '').toLowerCase() === b.trim().replace(/[\\/]+$/, '').toLowerCase();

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
      next.push({ path: od.path, mode: od.mode ?? 'direct', access: od.access ?? 'write', sparse: (od.sparse ?? []).join(', ') });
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
            <input className="sparse-in" value={d.sparse} placeholder="只检出这些子目录（选填，大仓库省空间）：例如 Assets/Scripts, Config"
              aria-label="只检出子目录" onChange={e => setDir(i, { sparse: e.target.value })} />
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
    <Modal title={folder ? '分组设置' : '新建分组'} sub="分组只用于整理左侧群聊列表，不绑定代码目录；每个 AI 在群内独立绑定目录。" onClose={onClose}>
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
export interface GuardrailDraft {
  ceiling: PermissionTier | null;
  shareDiff: boolean;
  budget: string;
}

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
  const [nodeRecentDirs, setNodeRecentDirs] = useState<RecentDir[]>([]);
  const [guard, setGuard] = useState<GuardrailDraft>({ ceiling: null, shareDiff: true, budget: '0' });
  const [guardDirty, setGuardDirty] = useState(false);
  const nodes = useStore(s => s.nodes);

  useEffect(() => {
    void actions.loadRecentDirs();
    if (isHubOwner) void actions.loadCatalog();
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
          .then(r => setNodeRecentDirs(r.dirs)).catch(() => {});
      }
      const l = await api<DefLibrary>('GET', nodeId ? `/api/defs?nodeId=${encodeURIComponent(nodeId)}` : '/api/defs');
      const live = l.agents.filter(a => !a.shadowedBy);
      const rank = (a: AgentDefInfo) => (a.id === CAPTAIN_DEF ? 0 : a.scope === 'builtin' ? 1 : 2);
      live.sort((a, b) => rank(a) - rank(b));
      setDefs(live);
      const captain = live.find(a => a.id === CAPTAIN_DEF);
      setOwner(isHubOwner && captain && usableDef(captain) ? captain.id : null);
    })().catch(() => setDefs([]));
  }, [isHubOwner, me.id]);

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
      folderId: isHubOwner ? (folderId || null) : null,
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
        title={usable ? d.description : d.problems.join('；')} onClick={() => { if (usable) { setOwner(d.id); setOwnerModelId(''); } }}>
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
        {isHubOwner && folders.length > 0 && (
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
            <div className={`agent-card ${owner === null ? 'on' : ''}`} onClick={() => setOwner(null)}>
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

// ---- unified MembersModal: Role Library / Models (with recent dirs & guardrails) + Colleagues ----

export function MembersModal({ groupId, onClose, onLibrary }: { groupId: string; onClose: () => void; onLibrary?: () => void }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId))!;
  const me = useStore(s => s.me)!;
  const isOwner = me.role === 'owner';
  const canManage = canManageGroup(g, me);
  const users = useStore(s => s.users);
  const hubRecentDirs = useStore(s => s.recentDirs);
  const nodes = useStore(s => s.nodes);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const hubCatalog = useStore(s => s.catalog);

  const [hereNodeId, setHereNodeId] = useState<string | null>(null);
  const [targetNodeId, setTargetNodeId] = useState<string | null>(null);
  const [nodeInitDone, setNodeInitDone] = useState(false);
  const [nodeRecentDirs, setNodeRecentDirs] = useState<RecentDir[]>([]);

  const [selUsers, setSelUsers] = useState<string[]>([]);
  const [agents, setAgents] = useState<Record<string, string>>({}); // model id → effort
  const [defs, setDefs] = useState<AgentDefInfo[] | null>(null);
  const [pickedDefs, setPickedDefs] = useState<string[]>([]);
  const [defModels, setDefModels] = useState<Record<string, string>>({});
  const [defNames, setDefNames] = useState<Record<string, string>>({});
  const [dirs, setDirs] = useState<DirDraft[]>([]);
  const [guard, setGuard] = useState<GuardrailDraft>({ ceiling: null, shareDiff: true, budget: '0' });
  const [guardDirty, setGuardDirty] = useState(false);

  // Discover this computer's paired node & all online nodes once on open.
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
      // Hub owner defaults to Hub local (unless accessing their own Hub from a remote paired desktop);
      // regular members always run on their own paired online node.
      const picked = isOwner ? (onlineHere ?? null) : (onlineHere ?? firstOnline);
      const pickedNode = picked ? list.find(n => n.id === picked) : undefined;
      setTargetNodeId(picked);
      setGuardDirty(false);
      setGuard(pickedNode
        ? { ceiling: pickedNode.ceiling, shareDiff: pickedNode.shareDiff, budget: String(pickedNode.groupBudgetUsd) }
        : { ceiling: null, shareDiff: true, budget: '0' });
      setNodeInitDone(true);
    })().catch(() => setNodeInitDone(true));
  }, [isOwner, me.id]);

  // Reload defs, model catalog, recent dirs, and guardrail defaults whenever target computer changes.
  const targetNode = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
  useEffect(() => {
    if (!nodeInitDone) return;
    setPickedDefs([]);
    setAgents({});
    setDefModels({});
    setDefNames({});
    setGuardDirty(false);
    setDefs(null);
    if (targetNodeId) {
      void actions.loadNodeCatalog(targetNodeId);
      api<{ dirs: RecentDir[] }>('GET', `/api/recent-dirs?nodeId=${encodeURIComponent(targetNodeId)}`)
        .then(r => setNodeRecentDirs(r.dirs)).catch(() => setNodeRecentDirs([]));
    } else {
      setNodeRecentDirs([]);
    }
    if (!isOwner && !targetNodeId) {
      setDefs([]);
      return;
    }
    const params = new URLSearchParams();
    if (isOwner && !targetNodeId) params.set('groupId', groupId);
    if (targetNodeId) params.set('nodeId', targetNodeId);
    const q = params.toString();
    api<DefLibrary>('GET', q ? `/api/defs?${q}` : '/api/defs')
      .then(l => setDefs(l.agents.filter(a => !a.shadowedBy)))
      .catch(() => setDefs([]));
  }, [nodeInitDone, targetNodeId, isOwner, groupId]);

  useEffect(() => {
    if (guardDirty) return;
    if (targetNode) {
      setGuard({ ceiling: targetNode.ceiling, shareDiff: targetNode.shareDiff, budget: String(targetNode.groupBudgetUsd) });
    } else if (!targetNodeId) {
      setGuard({ ceiling: null, shareDiff: true, budget: '0' });
    }
  }, [guardDirty, targetNodeId, targetNode?.ceiling, targetNode?.shareDiff, targetNode?.groupBudgetUsd]);

  const inGroup = new Set(g.members.map(m => m.userId));
  const candidates = users.filter(u => !inGroup.has(u.id) && !u.disabled);
  // Every member name in this group (both human & AI share the UNIQUE(group_id, name) namespace).
  const takenNames = new Set(g.members.map(m => m.name));
  const onlineNodes = nodes.filter(n => n.online);
  const canAddAi = isOwner || !!targetNodeId;

  const activeCatalog: Catalog & { loaded?: boolean } = targetNodeId
    ? (nodeCatalogs[targetNodeId] ?? { models: [], runtimes: [], loaded: false })
    : hubCatalog;
  const sections = modelSections(activeCatalog);
  const availCatalogModels = activeCatalog.models.filter(m => activeCatalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false);

  const ownerMember = g.members.find(m => m.id === g.ownerId);
  const ownerDirs = ownerMember && (ownerMember.nodeId ?? null) === (targetNodeId ?? null) ? (ownerMember.dirs ?? []) : [];
  const groupDirs = g.members.flatMap(m => (m.kind === 'agent' && (m.nodeId ?? null) === (targetNodeId ?? null) ? (m.dirs ?? []).map(d => d.path) : []));
  const recentList = targetNodeId ? nodeRecentDirs : hubRecentDirs;
  const quickDirs = [...new Set([...groupDirs, ...recentList.map(r => r.path)])];
  const allowForHere = targetNodeId && targetNodeId === hereNodeId ? targetNodeId : undefined;

  const toggleDef = (d: AgentDefInfo) => {
    if (pickedDefs.includes(d.id)) {
      setPickedDefs(pickedDefs.filter(x => x !== d.id));
    } else {
      setPickedDefs([...pickedDefs, d.id]);
      // If a member (human or AI) or another picked role already uses this name,
      // auto-suggest a collision-free `<role>-<me>` display name.
      const used = new Set([
        ...takenNames,
        ...pickedDefs.map(id => defNames[id]?.trim() || defs?.find(x => x.id === id)?.name || '').filter(Boolean),
      ]);
      if (used.has(d.name) && !defNames[d.id]) {
        const cleanMe = me.name.replace(/[\s@]+/g, '') || '2';
        const base = `${d.name}-${cleanMe}`.slice(0, 32);
        let cand = base;
        for (let i = 2; used.has(cand); i++) {
          const suf = `-${i}`;
          cand = `${base.slice(0, 32 - suf.length)}${suf}`;
        }
        setDefNames(prev => ({ ...prev, [d.id]: cand }));
      }
    }
  };

  const toggleAgent = (id: string, effort: string) => setAgents(prev => {
    const next = { ...prev };
    if (id in next) delete next[id]; else next[id] = effort;
    return next;
  });

  const aiCount = canAddAi ? Object.keys(agents).length + pickedDefs.length : 0;

  const { busy, error, run } = useSubmit(async () => {
    const serializedDirs = serializeDirDrafts(dirs);
    const guardBudget = Math.max(0, Number(guard.budget) || 0);
    // Only send guardrails when explicitly modified so the server cleanly inherits computer defaults.
    const guardPatch = guardDirty ? { ceiling: guard.ceiling, shareDiff: guard.shareDiff, groupBudgetUsd: guardBudget } : {};
    await api('POST', `/api/groups/${groupId}/members`, {
      userIds: canManage ? selUsers : [],
      agents: canAddAi ? [
        ...pickedDefs.map(def => {
          const customName = defNames[def]?.trim();
          return {
            def,
            ...(customName ? { name: customName } : {}),
            ...(targetNodeId ? { nodeId: targetNodeId } : {}),
            ...(defModels[def] ? { modelId: defModels[def] } : {}),
            ...(serializedDirs.length ? { dirs: serializedDirs } : {}),
            ...guardPatch,
          };
        }),
        ...Object.entries(agents).map(([id, effort]) => ({
          id,
          ...(targetNodeId ? { nodeId: targetNodeId } : {}),
          ...(effort ? { effort } : {}),
          ...(serializedDirs.length ? { dirs: serializedDirs } : {}),
          ...guardPatch,
        })),
      ] : [],
    });
    if (serializedDirs.length && !targetNodeId) void actions.loadRecentDirs();
    onClose();
  });

  const count = (canManage ? selUsers.length : 0) + aiCount;
  const showComputerPicker = (isOwner && onlineNodes.length > 0) || (!isOwner && onlineNodes.length > 1);

  return (
    <Modal title={canManage ? '添加成员' : '拉 AI 进群'} size="md"
      sub={`「${g.name}」· 直接选角色或本机模型拉入群聊，按需绑定目录`} onClose={onClose}>

      {showComputerPicker && (
        <div className="field">
          <label className="field-label">
            <span>在哪台电脑上运行</span>
            <button type="button" className="link-btn" onClick={() => actions.openModal('computers')}>管理我的电脑…</button>
          </label>
          <select value={targetNodeId ?? ''} onChange={e => setTargetNodeId(e.target.value || null)}>
            {isOwner && <option value="">本机（Hub 服务器）</option>}
            {onlineNodes.map(n => <option key={n.id} value={n.id}>{n.name}{n.id === hereNodeId ? '（这台电脑）' : ''}</option>)}
          </select>
        </div>
      )}

      {!canAddAi && nodeInitDone && (
        <div className="warn-box">
          你的电脑当前未连接。连上本机节点后，即可把你的 AI 角色和本机模型拉进任意群聊，代码和 CLI 额度都留在自己电脑上。
          <div><button type="button" className="btn primary sm" onClick={() => actions.openModal('computers')}>打开「我的电脑」连接本机 →</button></div>
        </div>
      )}

      {canAddAi && <>
        <div className="provider">
          AI 角色库（内置与自定义）
          {onLibrary && <button type="button" className="link-btn" onClick={onLibrary}>管理 AI 角色库…</button>}
        </div>
        {defs === null ? <div className="muted small">读取中…</div> : (
          <div className="agent-grid">
            {defs.map(d => {
              const usable = usableDef(d);
              const on = pickedDefs.includes(d.id);
              const taken = takenNames.has(d.name);
              return (
                <div key={d.id} className={`agent-card ${on ? 'on' : ''} ${usable ? '' : 'off'}`}
                  title={usable ? (taken ? `${d.description}\n群里已有同名成员，选中后可改个显示名` : d.description) : d.problems.join('；')}
                  onClick={() => usable && toggleDef(d)}>
                  <Avatar m={{ name: d.name, def: { avatar: d.avatar } }} size="sm" />
                  <div>
                    <b>{d.name}{taken && <span className="tag">已有同名</span>}</b>
                    <small>{usable ? `${d.model}${d.effort ? ' · ' + d.effort : ''}${d.access === 'read' ? ' · 只读' : ''}` : `不可用：${d.problems[0]}`}</small>
                  </div>
                  <span className="tag">{DEF_SCOPE_LABEL[d.scope]}</span>
                </div>
              );
            })}
            {!defs.length && <div className="muted small">没有可用角色。</div>}
          </div>
        )}
        {pickedDefs.length > 0 && (
          <div className="field member-model-picks">
            <label className="field-label">
              <span>已选角色的显示名与模型</span>
              <span className="opt">可自定义群内名称（防多人同角色重名），或当场切换模型</span>
            </label>
            {pickedDefs.map(defId => {
              const d = defs?.find(x => x.id === defId);
              if (!d) return null;
              return (
                <div key={defId} className="member-role-row">
                  <input value={defNames[defId] ?? ''} maxLength={32} placeholder={d.name} aria-label={`${d.name} 显示名`}
                    onChange={e => setDefNames({ ...defNames, [defId]: e.target.value })} />
                  {availCatalogModels.length > 0 && (
                    <select value={defModels[defId] ?? ''} onChange={e => setDefModels({ ...defModels, [defId]: e.target.value })}>
                      <option value="">自动推荐（{d.model ?? '按本机可用模型'}）</option>
                      {availCatalogModels.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
                    </select>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {sections.map(s => {
          const free = s.models.filter(m => !takenNames.has(m.id));
          return (
            <Fragment key={s.runtime}>
              <div className="provider">直接拉模型 · {s.label}{!s.available && <span className="muted"> · {s.reason ?? '不可用'}</span>}</div>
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
              {s.available && !free.length && <div className="muted small">这一类的模型都已在群里。</div>}
            </Fragment>
          );
        })}
        {(!targetNodeId ? !hubCatalog.loaded : !(targetNodeId in nodeCatalogs)) && (
          <div className="muted small field-gap">正在检测{targetNode ? `「${targetNode.name}」` : '本机'}的 Claude Code、Codex、Kiro、Antigravity……</div>
        )}

        {aiCount > 0 && (
          <>
            <div className="field member-dir-box">
              <label className="field-label">
                <span>为所选 AI 绑定目录</span>
                <span className="opt">选填 · 点下方最近目录一键填入，加入后也可随时修改</span>
              </label>
              <DirListEditor dirs={dirs} onChange={setDirs} quickDirs={quickDirs} ownerDirs={ownerDirs}
                nodeId={targetNodeId} allowFor={allowForHere}
                hint="默认「直接修改」：多个 AI/群聊可同时工作，不互斥锁死；需要隔离时选 worktree 或本群分支。" />
            </div>
            <GuardrailsEditor
              value={guard}
              onChange={next => { setGuard(next); setGuardDirty(true); }}
              allowUnsetCeiling={!targetNodeId}
              isRemoteNode={!!targetNodeId}
              onNodeDefaults={targetNodeId ? () => actions.openModal('computers') : undefined}
            />
          </>
        )}
      </>}

      {canManage && <>
        <div className="provider">邀请同事</div>
        <div className="agent-grid">
          {candidates.map(u => (
            <div key={u.id} className={`agent-card ${selUsers.includes(u.id) ? 'on' : ''}`}
              onClick={() => setSelUsers(selUsers.includes(u.id) ? selUsers.filter(x => x !== u.id) : [...selUsers, u.id])}>
              <Avatar m={{ ...u, kind: 'human' }} size="sm" online={u.online} /><div><b>{u.name}</b><small>{u.online ? '在线' : '离线'}</small></div>
            </div>
          ))}
        </div>
        {!candidates.length && <div className="muted small">没有可添加的同事。先在左侧「团队」里生成邀请链接。</div>}
      </>}

      {error && <div className="error">{error}</div>}
      <div className="modal-foot"><button type="button" className="btn ghost" onClick={onClose}>取消</button>
        <button type="button" className="btn primary" disabled={busy || !count} onClick={run}>添加{count ? ` ${count} 位` : ''}</button></div>
    </Modal>
  );
}
