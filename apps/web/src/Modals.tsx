import { Fragment, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDefInfo, AgentModel, Catalog, DefLibrary, DirAccess, DirMode, FolderColor, Group, GroupFolder, Member, MemberDirPlan, NodeInfo, RecentDir, Runtime } from '@agentchat/shared';
import { canManageGroup, CAPTAIN_DEF, DEF_SCOPE_LABEL, DOC_LIMITS, FOLDER_COLORS, groupDefs, isReservedName, NAME_RULE, PERMISSION_TIERS, pickModelForDef, type PermissionTier } from '@agentchat/shared';
import { assignFolderColors, computeFolderCodes, FOLDER_COLOR_LABELS, FOLDER_EMOJIS } from './folder-ui.ts';
import { api } from './api.ts';
import { actions, ALL_FOLDERS, useStore } from './store.ts';
import { Avatar, repoName } from './parts.tsx';
import { Icon } from './Icon.tsx';
import { desktop } from './desktop.ts';
import { TagChips } from './Models.tsx';
import { ROLE_DESC_PRESETS } from './Team.tsx';
import {
  buildCreateGroupMembersPayload, buildMembersPayload, cleanOneLineDesc, copyDirsForRole, defaultGuardrailForNode, formatGuardSummary,
  roleFileProblems, roleModelIssue, sameDirPath, serializeDirDrafts, suggestMemberName, toDirDrafts,
  validatePendingAgentDetailed, validatePendingHuman,
  type DirDraft, type GuardrailDraft, type PendingAgentDraft, type PendingAgentValidation, type PendingHumanDraft,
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

export function Modal({ title, sub, children, onClose, wide, size, className }: { title: string; sub?: string; children: ReactNode; onClose: () => void; wide?: boolean; size?: 'md' | 'wide' | 'workbench'; className?: string }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [onClose]);
  // On <body>, so a dialog opened from a panel that hides on narrow screens
  // (the inspector) stays on screen.
  const sizeCls = wide || size === 'wide' ? 'wide' : size === 'workbench' ? 'workbench' : size === 'md' ? 'md' : '';
  const cls = [sizeCls, className ?? ''].filter(Boolean).join(' ');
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

export function FolderModal({ folder, onClose, onSaved }: { folder?: GroupFolder; onClose: () => void; onSaved?: (saved: GroupFolder) => void }) {
  const folders = useStore(s => s.folders);
  const folderNav = useStore(s => s.folderNav);
  const [name, setName] = useState(folder?.name ?? '');
  const [color, setColor] = useState<FolderColor | null>(folder?.color ?? null);
  const [icon, setIcon] = useState<string>(folder?.icon ?? '');

  const previewId = folder?.id ?? '__preview__';
  const previewName = name.trim() || '新分组';
  const previewList = folder
    ? folders.map(f => (f.id === folder.id ? { ...f, name: previewName, color } : f))
    : [...folders, { id: previewId, name: previewName, color }];
  const previewColor = assignFolderColors(previewList).get(previewId) ?? 'blue';
  const previewCode = computeFolderCodes(previewList).get(previewId) ?? previewName.slice(0, 2);

  const { busy, error, run } = useSubmit(async () => {
    const { folder: saved } = await api<{ folder: GroupFolder }>(
      folder ? 'PATCH' : 'POST',
      folder ? `/api/folders/${folder.id}` : '/api/folders',
      { name: name.trim(), color, icon: icon || null },
    );
    actions.onEvent({ type: 'folder.upserted', folder: saved });
    if (!folder && folderNav === 'rail') actions.selectFolder(saved.id);
    onSaved?.(saved);
    onClose();
  });
  const del = useSubmit(async () => {
    if (!folder || !confirm(`删除分组「${folder.name}」？里面的群聊不会被删除，会保留在未分组中。`)) return;
    await api('DELETE', `/api/folders/${folder.id}`);
    actions.onEvent({ type: 'folder.deleted', folderId: folder.id });
    onClose();
  });
  return (
    <Modal title={folder ? '分组设置' : '新建分组'} sub="分组只用于整理你自己的群聊列表，不影响群里其他人，也不绑定代码目录。" onClose={onClose}>
      <div className="folder-preview">
        <span className={`rf-badge fc-${previewColor}`}>{icon || previewCode}</span>
        <div className="folder-preview-text">
          <b>{previewName}</b>
          <small>未选图标时，左侧栏收起自动用差异缩写「{previewCode}」，树形模式显示色点</small>
        </div>
      </div>
      <div className="field">
        <label>分组名称</label>
        <input value={name} maxLength={60} placeholder="例如：kingrush、kingdomtd、核心功能" autoFocus
          onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && !isIme(e) && name.trim() && run()} />
      </div>
      <div className="field">
        <label className="field-label">
          <span>色标</span>
          <span className="opt">{color ? FOLDER_COLOR_LABELS[color] : `自动分配（${FOLDER_COLOR_LABELS[previewColor]}）`}</span>
        </label>
        <div className="folder-swatches" role="radiogroup" aria-label="分组色标">
          <button type="button" role="radio" aria-checked={color === null} className={`f-sw-auto ${color === null ? 'on' : ''}`}
            onClick={() => setColor(null)}>自动</button>
          {FOLDER_COLORS.map(c => (
            <button key={c} type="button" role="radio" aria-checked={color === c}
              className={`f-sw fc-${c} ${color === c ? 'on' : ''}`} title={FOLDER_COLOR_LABELS[c]} aria-label={FOLDER_COLOR_LABELS[c]}
              onClick={() => setColor(c)} />
          ))}
        </div>
      </div>
      <div className="field">
        <label className="field-label">
          <span>图标</span>
          <span className="opt">{icon ? `已选 ${icon}` : '可选，不选则用文字缩写 / 色点'}</span>
        </label>
        <div className="folder-emojis" role="radiogroup" aria-label="分组图标">
          {FOLDER_EMOJIS.map(em => (
            <button key={em || 'auto'} type="button" role="radio" aria-checked={icon === em}
              className={`f-em ${icon === em ? 'on' : ''}`} title={em || '自动（不设图标）'}
              onClick={() => setIcon(em)}>{em || 'Aa'}</button>
          ))}
          {icon && !(FOLDER_EMOJIS as readonly string[]).includes(icon) && (
            <button type="button" role="radio" aria-checked className="f-em on" title={`当前图标 ${icon}`}>{icon}</button>
          )}
        </div>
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

// A role whose .md file itself is valid can always be added to the workbench
// (if its default model is missing/unavailable, the right pane flags it red until reassigned).
const canAddRoleDef = (d: AgentDefInfo) => roleFileProblems(d).length === 0;
// Auto-seeding Captain on create-group only happens when Captain's default model is ready right away.
const autoSeedUsable = (d: AgentDefInfo, availModelIds?: ReadonlySet<string>) =>
  canAddRoleDef(d) && !roleModelIssue(d, availModelIds);
// Guard Enter shortcuts against Chinese/Japanese/Korean IME composition confirmation.
const isIme = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

// ---- Shared Plan A Split-Workbench (powers both GroupModal and MembersModal) ----
// Left pane: light tabs (AI 角色 / 裸模型 / 同事) + live search.
// Right pane: independent per-AI accordion cards (each pins its own nodeId,
// dirs, model/effort, and optional guardrail overrides) + colleague pill strip.
// In `create` mode, any AI card in the right pane can be toggled as 👑 群主
// (defaulting to built-in Captain when usable) and non-owner cards can inherit
// the right-pane owner's directories live before the group is even created.

const DIR_MODE_SHORT: Record<DirMode, string> = { direct: '直接', worktree: 'worktree', branch: '分支' };

interface MemberWorkbenchProps {
  mode: 'create' | 'add';
  title: string;
  sub: string;
  modalClassName?: string;
  groupId?: string;
  groupMembers?: Member[];
  existingOwnerMember?: Member;
  canManage: boolean;
  allowEmptySubmit?: boolean;
  submitDisabled?: boolean;
  submitLabel: (count: number, busy: boolean) => string;
  emptyCartTitle: string;
  emptyCartDesc: string;
  header?: ReactNode;
  onLibrary?: () => void;
  onClose: () => void;
  onSubmit: (res: {
    items: PendingAgentDraft[];
    humans: PendingHumanDraft[];
    ownerUid: string | null;
    creator?: { accountName: string; name: string; baseDescription: string; description: string };
  }) => Promise<void>;
  submitTriggerRef?: MutableRefObject<(() => void) | null>;
}

function MemberWorkbench({
  mode, title, sub, modalClassName, groupId, groupMembers, existingOwnerMember,
  canManage, allowEmptySubmit = false, submitDisabled = false, submitLabel,
  emptyCartTitle, emptyCartDesc, header, onLibrary, onClose, onSubmit, submitTriggerRef,
}: MemberWorkbenchProps) {
  const me = useStore(s => s.me)!;
  const isOwner = me.role === 'owner';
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
  const [roleGroup, setRoleGroup] = useState<string>('__all__');
  const [narrowTab, setNarrowTab] = useState<'pick' | 'cart'>('pick');
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<PendingAgentDraft[]>([]);
  const [activeUid, setActiveUid] = useState<string | null>(null);
  const [ownerUid, setOwnerUid] = useState<string | null>(null);
  const [selHumans, setSelHumans] = useState<PendingHumanDraft[]>([]);
  const [activeHumanId, setActiveHumanId] = useState<string | null>(null);
  const [showCreatorEdit, setShowCreatorEdit] = useState(false);
  const [creatorName, setCreatorName] = useState(me.name);
  const [creatorDesc, setCreatorDesc] = useState(() => cleanOneLineDesc(me.description ?? ''));
  const creatorDescTouched = useRef(false);
  const [localError, setLocalError] = useState('');
  const uidSeq = useRef(1);
  const autoSeedSig = useRef<string | null>(null);
  const cartTouched = useRef(false);

  // Sync creator's default account description if loadUsers updates it before editing.
  useEffect(() => {
    if (!creatorDescTouched.current) setCreatorDesc(cleanOneLineDesc(me.description ?? ''));
  }, [me.description]);

  // Discover paired computer nodes once on open.
  useEffect(() => {
    void actions.loadUsers();
    void actions.loadRecentDirs();
    if (isOwner) void actions.loadCatalog();
    let live = true;
    (async () => {
      let hereId: string | null = null;
      if (desktop) {
        const st = await desktop.node.status().catch(() => null);
        if (st?.paired && st.nodeId && (!st.userId || st.userId === me.id)) hereId = st.nodeId;
      }
      if (!live) return;
      setHereNodeId(hereId);
      const list = await actions.loadNodes().catch(() => [] as NodeInfo[]);
      if (!live) return;
      const onlineHere = hereId && list.some(n => n.id === hereId && n.online) ? hereId : null;
      const firstOnline = list.find(n => n.online)?.id ?? null;
      // Hub owner defaults to Hub local unless running from a remote paired desktop;
      // regular members always run on their paired online node.
      const picked = isOwner ? (onlineHere ?? null) : (onlineHere ?? firstOnline);
      setTargetNodeId(picked);
      if (mode === 'add' && !isOwner && !picked && canManage) setLeftTab('users');
      setNodeInitDone(true);
    })().catch(() => { if (live) setNodeInitDone(true); });
    return () => { live = false; };
  }, [mode, isOwner, me.id, canManage]);

  // Lazy-load catalog & recent dirs for the currently selected computer
  // WITHOUT clearing already-configured items in the right pane!
  useEffect(() => {
    if (!nodeInitDone || !targetNodeId) return;
    let live = true;
    void actions.loadNodeCatalog(targetNodeId);
    api<{ dirs: RecentDir[] }>('GET', `/api/recent-dirs?nodeId=${encodeURIComponent(targetNodeId)}`)
      .then(r => { if (live) setRecentByNode(prev => ({ ...prev, [targetNodeId]: r.dirs })); })
      .catch(() => { if (live) setRecentByNode(prev => ({ ...prev, [targetNodeId]: prev[targetNodeId] ?? [] })); });
    return () => { live = false; };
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
    params.set('strictModel', '1');
    if (groupId && isOwner && !targetNodeId) params.set('groupId', groupId);
    if (targetNodeId) params.set('nodeId', targetNodeId);
    const q = params.toString();
    let live = true;
    api<DefLibrary>('GET', q ? `/api/defs?${q}` : '/api/defs')
      .then(l => {
        if (!live) return;
        const rows = l.agents.filter(a => !a.shadowedBy);
        if (mode === 'create') {
          const rank = (a: AgentDefInfo) => (a.id === CAPTAIN_DEF ? 0 : a.scope === 'builtin' ? 1 : 2);
          rows.sort((a, b) => rank(a) - rank(b));
        }
        setDefsByNode(prev => ({ ...prev, [key]: rows }));
      })
      .catch(() => { if (live) setDefsByNode(prev => ({ ...prev, [key]: [] })); });
    return () => { live = false; };
  }, [nodeInitDone, targetNodeId, isOwner, groupId, activeCatCheckedAt, mode]);

  const members = groupMembers ?? [];
  const inGroup = new Set(mode === 'add' ? members.map(m => m.userId) : [me.id]);
  const candidates = users.filter(u => !inGroup.has(u.id) && !u.disabled);
  const activeSelHumans = canManage ? selHumans.filter(h => candidates.some(c => c.id === h.userId)) : [];
  const effCreatorName = mode === 'create' ? (creatorName.trim() || me.name) : me.name;
  const existingMemberNames = new Set(mode === 'add' ? members.map(m => m.name) : []);
  const selectedHumanNames = new Set(
    activeSelHumans.map(h => h.name.trim()).filter(Boolean),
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
  const catalogLoadedFor = (nodeId: string | null): boolean =>
    nodeId ? (nodeId in nodeCatalogs && nodeCatalogs[nodeId] !== null) : !!hubCatalog.loaded;
  const availModelsFor = (nodeId: string | null) => {
    const c = catalogFor(nodeId);
    return c.models.filter(m => c.runtimes.find(r => r.runtime === m.runtime)?.available !== false);
  };
  const availModelIdsFor = (nodeId: string | null): ReadonlySet<string> | undefined =>
    catalogLoadedFor(nodeId) ? new Set(availModelsFor(nodeId).map(m => m.id)) : undefined;

  // In create mode, auto-seed usable built-in Captain as the default owner before
  // the user touches the cart; switching target computers before editing the cart
  // smoothly follows the selected computer so Captain never stays stuck on an old host.
  const activeAvailIds = availModelIdsFor(targetNodeId);
  const activeAvailKey = activeAvailIds ? [...activeAvailIds].sort().join('\0') : '';
  useEffect(() => {
    if (mode !== 'create' || !nodeInitDone || cartTouched.current) return;
    if (!canAddAi) {
      if (autoSeedSig.current !== null) {
        autoSeedSig.current = null;
        setItems([]);
        setOwnerUid(null);
        setActiveUid(null);
      }
      return;
    }
    if (currentDefs === null) {
      if (autoSeedSig.current !== null && !autoSeedSig.current.startsWith(`${targetKey}\0`)) {
        autoSeedSig.current = null;
        setItems([]);
        setOwnerUid(null);
        setActiveUid(null);
      }
      return;
    }
    const captain = currentDefs.find(a => a.id === CAPTAIN_DEF);
    const usable = !!(captain && autoSeedUsable(captain, activeAvailIds));
    if (!usable) {
      if (autoSeedSig.current !== null && !autoSeedSig.current.startsWith(`${targetKey}\0`)) {
        autoSeedSig.current = null;
        setItems([]);
        setOwnerUid(null);
        setActiveUid(null);
      }
      return;
    }
    const sig = `${targetKey}\0${captain.model ?? ''}\0${captain.effort ?? ''}`;
    if (autoSeedSig.current === sig) return;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const uid = `ag-${uidSeq.current++}`;
    const taken = new Set<string>([effCreatorName]);
    const draft: PendingAgentDraft = {
      uid,
      kind: 'role',
      sourceId: captain.id,
      nodeId: targetNodeId,
      name: suggestMemberName(captain.name, effCreatorName, taken),
      baseName: captain.name,
      baseDescription: cleanOneLineDesc(captain.description),
      description: cleanOneLineDesc(captain.description),
      avatar: captain.avatar,
      access: captain.access,
      defModel: captain.model ?? '',
      defModelWanted: '',
      defModelProblem: '',
      defEffort: captain.effort ?? '',
      modelId: '',
      effort: '',
      dirs: [],
      guard: defaultGuardrailForNode(node),
      guardDirty: false,
      showGuard: false,
      showManualDir: false,
      manualPath: '',
    };
    autoSeedSig.current = sig;
    setItems([draft]);
    setOwnerUid(uid);
    setActiveUid(uid);
  }, [mode, nodeInitDone, canAddAi, targetKey, targetNodeId, currentDefs, effCreatorName, nodes, activeAvailKey]);

  // Keep activeUid & ownerUid valid whenever items are removed.
  useEffect(() => {
    if (activeUid && !items.some(x => x.uid === activeUid)) {
      setActiveUid(items[0]?.uid ?? null);
    }
    if (ownerUid && !items.some(x => x.uid === ownerUid)) {
      setOwnerUid(null);
    }
  }, [items, activeUid, ownerUid]);

  const quickDirsFor = (nodeId: string | null) => {
    const groupDirs = members.flatMap(m => (m.kind === 'agent' && (m.nodeId ?? null) === (nodeId ?? null) ? (m.dirs ?? []).map(d => d.path) : []));
    const cartDirs = items.flatMap(x => ((x.nodeId ?? null) === (nodeId ?? null) ? x.dirs.map(d => d.path.trim()).filter(Boolean) : []));
    const recentList = nodeId ? (recentByNode[nodeId] ?? []) : hubRecentDirs;
    const out: string[] = [];
    for (const p of [...groupDirs, ...cartDirs, ...recentList.map(r => r.path)]) {
      if (p && !out.some(x => sameDir(x, p))) out.push(p);
    }
    return out;
  };

  const activeCatalog = catalogFor(targetNodeId);
  const sections = modelSections(activeCatalog);
  const allRoleGroups = groupDefs(currentDefs ?? []);
  useEffect(() => {
    if (roleGroup !== '__all__' && currentDefs !== null && !allRoleGroups.some(g => g.group === roleGroup)) {
      setRoleGroup('__all__');
    }
  }, [roleGroup, currentDefs, allRoleGroups]);
  const q = search.trim().toLowerCase();
  const filteredDefs = (currentDefs ?? []).filter(d => (
    (roleGroup === '__all__' || d.group === roleGroup)
    && (!q || d.name.toLowerCase().includes(q) || d.id.toLowerCase().includes(q) || d.group.toLowerCase().includes(q) || d.description.toLowerCase().includes(q) || (d.model ?? '').toLowerCase().includes(q) || d.models.some(m => m.toLowerCase().includes(q)))
  ));
  const groupedFilteredDefs = groupDefs(filteredDefs);
  const filteredSections = sections
    .map(s => ({ ...s, models: s.models.filter(m => !q || m.id.toLowerCase().includes(q) || m.client.toLowerCase().includes(q) || (m.provider ?? '').toLowerCase().includes(q) || (m.note ?? '').toLowerCase().includes(q)) }))
    .filter(s => !q || s.models.length > 0);

  const draftOwner = mode === 'create' && ownerUid ? items.find(x => x.uid === ownerUid) : undefined;
  const draftOwnerDirs = draftOwner ? draftOwner.dirs.filter(d => d.path.trim()) : [];
  const nodeNameOf = (nodeId: string | null) => (nodeId ? (nodes.find(n => n.id === nodeId)?.name ?? '远程电脑') : '本机 Hub');
  const showComputerBadges = new Set(items.map(x => x.nodeId ?? '')).size > 1
    || items.some(x => (x.nodeId ?? null) !== (targetNodeId ?? null));
  const activeAvailModels = availModelsFor(targetNodeId);

  const buildRoleDraft = (d: AgentDefInfo, uid: string, taken: Set<string>, node: NodeInfo | undefined): PendingAgentDraft => {
    const modelWarn = roleModelIssue(d, availModelIdsFor(targetNodeId));
    const preDirs: DirDraft[] = (!targetNodeId && d.scope === 'project' && d.dir)
      ? [{ path: d.dir, access: (d.access === 'read' ? 'read' : 'write') as DirAccess, mode: 'direct' as DirMode, branch: '', sparse: '' }]
      : [];
    const name = suggestMemberName(d.name, effCreatorName, taken);
    taken.add(name);
    return {
      uid,
      kind: 'role',
      sourceId: d.id,
      nodeId: targetNodeId,
      name,
      baseName: d.name,
      baseDescription: cleanOneLineDesc(d.description),
      description: cleanOneLineDesc(d.description),
      avatar: d.avatar,
      access: d.access,
      defModel: modelWarn ? '' : (d.model ?? ''),
      defModelWanted: d.models.join(' / ') || (d.model ?? ''),
      defModelProblem: modelWarn ?? '',
      defEffort: d.effort ?? '',
      modelId: '',
      effort: '',
      dirs: preDirs,
      guard: defaultGuardrailForNode(node),
      guardDirty: false,
      showGuard: false,
      showManualDir: false,
      manualPath: '',
    };
  };

  const addRole = (d: AgentDefInfo) => {
    if (!canAddAi || !canAddRoleDef(d)) return;
    cartTouched.current = true;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const uid = `ag-${uidSeq.current++}`;
    setItems(prev => {
      const taken = new Set([...existingMemberNames, ...(mode === 'create' ? [effCreatorName] : []), ...selectedHumanNames, ...prev.map(x => x.name.trim()).filter(Boolean)]);
      return [...prev, buildRoleDraft(d, uid, taken, node)];
    });
    setActiveUid(uid);
    setLocalError('');
  };

  const inGroupRoleIds = new Set(mode === 'add' ? members.filter(m => m.kind === 'agent' && m.def?.id).map(m => m.def!.id) : []);
  const skipCaptainInBatch = mode === 'add' || !!ownerUid;
  const isBatchRoleEligible = (d: AgentDefInfo) =>
    canAddRoleDef(d) && !(d.id === CAPTAIN_DEF && skipCaptainInBatch);
  const isBatchRolePending = (d: AgentDefInfo, cart: readonly PendingAgentDraft[]) =>
    isBatchRoleEligible(d) && !inGroupRoleIds.has(d.id) && !cart.some(x => x.kind === 'role' && x.sourceId === d.id);

  const addRoleGroup = (defs: AgentDefInfo[]) => {
    if (!canAddAi) return;
    const toAdd = defs.filter(d => isBatchRolePending(d, items));
    if (!toAdd.length) return;
    cartTouched.current = true;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const planned = toAdd.map(d => ({ d, uid: `ag-${uidSeq.current++}` }));
    const firstUid = planned[0]!.uid;
    const captainPlan = mode === 'create' && !ownerUid ? planned.find(p => p.d.id === CAPTAIN_DEF) : undefined;
    setItems(prev => {
      const taken = new Set([...existingMemberNames, ...(mode === 'create' ? [effCreatorName] : []), ...selectedHumanNames, ...prev.map(x => x.name.trim()).filter(Boolean)]);
      const added: PendingAgentDraft[] = [];
      for (const { d, uid } of planned) {
        if (prev.some(x => x.kind === 'role' && x.sourceId === d.id)) continue;
        added.push(buildRoleDraft(d, uid, taken, node));
      }
      return added.length ? [...prev, ...added] : prev;
    });
    if (captainPlan) setOwnerUid(captainPlan.uid);
    setActiveUid(firstUid);
    setLocalError('');
  };

  const addModel = (m: AgentModel) => {
    if (!canAddAi) return;
    cartTouched.current = true;
    const node = targetNodeId ? nodes.find(n => n.id === targetNodeId) : undefined;
    const uid = `ag-${uidSeq.current++}`;
    setItems(prev => {
      const taken = new Set([...existingMemberNames, ...(mode === 'create' ? [effCreatorName] : []), ...selectedHumanNames, ...prev.map(x => x.name.trim()).filter(Boolean)]);
      const draft: PendingAgentDraft = {
        uid,
        kind: 'model',
        sourceId: m.id,
        nodeId: targetNodeId,
        name: suggestMemberName(m.id, effCreatorName, taken),
        baseName: m.id,
        baseDescription: '',
        description: '',
        avatar: '',
        access: 'write',
        defModel: m.id,
        defModelWanted: '',
        defModelProblem: '',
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
    cartTouched.current = true;
    setLocalError('');
    setItems(prev => prev.map(x => (x.uid === uid ? { ...x, ...patch } : x)));
  };

  const removeItem = (uid: string) => {
    cartTouched.current = true;
    setLocalError('');
    setItems(prev => prev.filter(x => x.uid !== uid));
  };

  const toggleUser = (uid: string) => {
    cartTouched.current = true;
    setLocalError('');
    setSelHumans(prev => {
      if (prev.some(h => h.userId === uid)) {
        if (activeHumanId === uid) setActiveHumanId(null);
        return prev.filter(h => h.userId !== uid);
      }
      const u = candidates.find(c => c.id === uid);
      if (!u) return prev;
      const baseDesc = cleanOneLineDesc(u.description ?? '');
      return [...prev, { userId: u.id, accountName: u.name, name: u.name, baseDescription: baseDesc, description: baseDesc }];
    });
  };

  const patchHuman = (uid: string, patch: Partial<Pick<PendingHumanDraft, 'name' | 'description'>>) => {
    cartTouched.current = true;
    setLocalError('');
    setSelHumans(prev => prev.map(h => (h.userId === uid ? { ...h, ...patch } : h)));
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
    cartTouched.current = true;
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
    const srcDirs = mode === 'create'
      ? (draftOwner && draftOwner.uid !== it.uid && (draftOwner.nodeId ?? null) === (it.nodeId ?? null) ? draftOwnerDirs : [])
      : (existingOwnerMember?.dirs?.length && (existingOwnerMember.nodeId ?? null) === (it.nodeId ?? null) ? toDirDrafts(existingOwnerMember.dirs) : []);
    if (!srcDirs.length) return;
    const incoming = copyDirsForRole(srcDirs, it.access);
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
    cartTouched.current = true;
    setItems(prev => prev.map(x => (
      x.uid !== expandedItem.uid && (x.nodeId ?? null) === (expandedItem.nodeId ?? null)
        ? { ...x, dirs: copyDirsForRole(srcDirs, x.access) }
        : x
    )));
  };

  // Derive live effective default model per role card (auto-heals even for background
  // computer cards as soon as that computer's catalog finishes probing) and run full validation.
  const liveRoleMeta = (it: PendingAgentDraft) => {
    const itAvailIds = availModelIdsFor(it.nodeId);
    if (it.kind !== 'role') return { effDefModel: it.defModel, effDefProblem: it.defModelProblem ?? '', itAvailIds };
    const liveDef = defsByNode[it.nodeId ?? '']?.find(d => d.id === it.sourceId);
    if (!liveDef) return { effDefModel: it.defModel, effDefProblem: it.defModelProblem ?? '', itAvailIds };
    if (catalogLoadedFor(it.nodeId)) {
      const picked = pickModelForDef(availModelsFor(it.nodeId), () => true, liveDef.models, liveDef.tier);
      if (picked) return { effDefModel: picked.id, effDefProblem: '', itAvailIds };
      const problem = liveDef.modelProblem
        || (liveDef.models.length ? `默认模型「${liveDef.models.join('、')}」在当前电脑不可用，请重新选择` : '当前电脑没有可用的默认模型，请手动选择');
      return { effDefModel: '', effDefProblem: problem, itAvailIds };
    }
    const issue = roleModelIssue(liveDef, undefined);
    return { effDefModel: issue ? '' : (liveDef.model ?? ''), effDefProblem: issue ?? '', itAvailIds };
  };

  const creatorErrors: string[] = [];
  if (mode === 'create') {
    const cn = creatorName.trim();
    if (!cn) creatorErrors.push('你的群内昵称不能为空');
    else if (!NAME_RULE.test(cn)) creatorErrors.push('名称 1–32 个字符，不能包含空格或 @');
    else if (isReservedName(cn)) creatorErrors.push('「all」和「所有人」用于 @所有人，不能作为名字');
    else if (activeSelHumans.some(h => h.name.trim() === cn)) creatorErrors.push(`与待邀请同事「${cn}」重名`);
    else if (items.some(x => x.name.trim() === cn)) creatorErrors.push(`与待加入 AI「${cn}」重名`);
    if (cleanOneLineDesc(creatorDesc).length > 200) creatorErrors.push('个人说明不能超过 200 字');
  }

  const humanErrorsById = new Map<string, string[]>();
  for (const h of activeSelHumans) {
    humanErrorsById.set(h.userId, validatePendingHuman(h, {
      existingMemberNames,
      creatorName: mode === 'create' ? effCreatorName : undefined,
      allHumans: activeSelHumans,
      allItems: items,
    }));
  }

  const validationByUid = new Map<string, PendingAgentValidation>();
  for (const it of items) {
    const { effDefModel, effDefProblem, itAvailIds } = liveRoleMeta(it);
    validationByUid.set(it.uid, validatePendingAgentDetailed(
      { ...it, defModel: effDefModel, defModelProblem: effDefProblem },
      {
        existingMemberNames,
        creatorName: mode === 'create' ? effCreatorName : undefined,
        selectedHumanNames,
        allItems: items,
        onlineNodeIds,
        nodeNameOf: id => nodeNameOf(id),
        availableModelIds: itAvailIds,
      },
    ));
  }
  const errorCount = (creatorErrors.length > 0 ? 1 : 0)
    + [...humanErrorsById.values()].filter(e => e.length > 0).length
    + [...validationByUid.values()].filter(v => v.errors.length > 0).length;

  const { busy, error, run } = useSubmit(async () => {
    if (creatorErrors.length > 0) {
      setShowCreatorEdit(true);
      setNarrowTab('cart');
      setLocalError(`请先修正你的群内资料：${creatorErrors[0]}`);
      return;
    }
    const firstBadHuman = activeSelHumans.find(h => (humanErrorsById.get(h.userId)?.length ?? 0) > 0);
    if (firstBadHuman) {
      const msg = humanErrorsById.get(firstBadHuman.userId)![0]!;
      setActiveHumanId(firstBadHuman.userId);
      setNarrowTab('cart');
      setLocalError(`请先修正同事「${firstBadHuman.name.trim() || firstBadHuman.accountName}」：${msg}`);
      return;
    }
    const firstBad = items.find(x => (validationByUid.get(x.uid)?.errors.length ?? 0) > 0);
    if (firstBad) {
      const msg = validationByUid.get(firstBad.uid)!.errors[0]!;
      setActiveUid(firstBad.uid);
      setNarrowTab('cart');
      setLocalError(`请先修正「${firstBad.name.trim() || firstBad.baseName}」：${msg}`);
      requestAnimationFrame(() => document.getElementById(`wb-card-${firstBad.uid}`)?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }));
      return;
    }
    setLocalError('');
    await onSubmit({
      items,
      humans: activeSelHumans,
      ownerUid: mode === 'create' ? ownerUid : null,
      ...(mode === 'create' ? {
        creator: {
          accountName: me.name,
          name: creatorName,
          baseDescription: cleanOneLineDesc(me.description ?? ''),
          description: creatorDesc,
        },
      } : {}),
    });
  });

  const count = activeSelHumans.length + items.length;
  const initialLoading = mode === 'create' && (!nodeInitDone || (canAddAi && currentDefs === null && !cartTouched.current));
  const submitBtnDisabled = busy || submitDisabled || initialLoading || (!allowEmptySubmit && !count);

  useEffect(() => {
    if (!submitTriggerRef) return;
    submitTriggerRef.current = () => { if (!submitBtnDisabled) void run(); };
    return () => { submitTriggerRef.current = null; };
  });

  const roleCountOf = (id: string) => items.filter(x => x.kind === 'role' && x.sourceId === id).length;
  const modelCountOf = (id: string) => items.filter(x => x.kind === 'model' && (x.modelId || x.sourceId) === id).length;

  const onSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key !== 'Enter' || isIme(e) || !canAddAi) return;
    e.preventDefault();
    if (leftTab === 'roles') {
      const hit = groupedFilteredDefs.flatMap(s => s.items).find(canAddRoleDef);
      if (hit) addRole(hit);
    } else if (leftTab === 'models') {
      const hit = filteredSections.find(s => s.available && s.models.length > 0)?.models[0];
      if (hit) addModel(hit);
    }
  };

  return (
    <Modal title={title} size="workbench" className={modalClassName} sub={sub} onClose={onClose}>
      {header}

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
          2. {mode === 'create' ? '初始成员' : '待加入清单'} ({count}){errorCount > 0 && <span className="wb-tab-err">⚠</span>}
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
                  <input value={search} placeholder={`搜索${leftTab === 'roles' ? '角色或分组' : '模型'}…（回车快速加入首位）`}
                    onChange={e => setSearch(e.target.value)} onKeyDown={onSearchKeyDown} />
                  {search && <button type="button" className="icon-btn wb-search-clr" aria-label="清空" onClick={() => setSearch('')}><Icon name="x" /></button>}
                </div>
                {leftTab === 'roles' && onLibrary && (
                  <button type="button" className="link-btn" onClick={onLibrary}>管理角色库…</button>
                )}
              </div>
            )}
            {leftTab === 'roles' && canAddAi && allRoleGroups.length > 1 && (
              <div className="wb-grp-pills">
                <button type="button" className={`lib-pill sm ${roleGroup === '__all__' ? 'on' : ''}`} onClick={() => setRoleGroup('__all__')}>
                  全部 ({currentDefs?.length ?? 0})
                </button>
                {allRoleGroups.map(sec => (
                  <button key={sec.group || '__ungrouped__'} type="button"
                    className={`lib-pill sm ${roleGroup === sec.group ? 'on' : ''}`}
                    onClick={() => setRoleGroup(sec.group)}>
                    {sec.label} ({sec.items.length})
                  </button>
                ))}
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
                  {groupedFilteredDefs.map(sec => {
                    const batchPool = sec.items.filter(isBatchRoleEligible);
                    const remaining = batchPool.filter(d => isBatchRolePending(d, items));
                    return (
                      <Fragment key={sec.group || '__ungrouped__'}>
                        {(allRoleGroups.length > 1 || sec.group) && (
                          <div className="wb-sec-h wb-sec-h-row">
                            <span>{sec.label} ({sec.items.length})</span>
                            {batchPool.length > 1 && (
                              remaining.length > 0 ? (
                                <button type="button" className="link-btn" onClick={() => addRoleGroup(sec.items)}>
                                  {remaining.length === batchPool.length && batchPool.length === sec.items.length ? '＋ 整组加入' : `＋ 加入其余 (${remaining.length})`}
                                </button>
                              ) : (
                                <span className="muted">已全部加入</span>
                              )
                            )}
                          </div>
                        )}
                        {sec.items.map(d => {
                          const fileErrs = roleFileProblems(d);
                          const canAdd = fileErrs.length === 0;
                          const modelWarn = canAdd ? roleModelIssue(d, activeAvailIds) : null;
                          const cnt = roleCountOf(d.id);
                          const taken = existingMemberNames.has(d.name);
                          return (
                            <div key={d.id} className={`wb-pick-item ${cnt ? 'picked' : ''} ${canAdd ? '' : 'off'}`}
                              title={!canAdd ? fileErrs.join('；') : [d.description, modelWarn ? `⚠ ${modelWarn}（可先加入，在右侧改选模型）` : '', taken ? '群里已有同名成员，加入后自动建议新名字' : ''].filter(Boolean).join('\n')}>
                              <Avatar m={{ name: d.name, def: { avatar: d.avatar } }} size="sm" />
                              <div className="wb-pick-info">
                                <div className="wb-pick-title">
                                  <b>{d.name}</b>
                                  {mode === 'create' && d.id === CAPTAIN_DEF && d.scope === 'builtin' && <span className="tag owner">推荐群主</span>}
                                  {d.access === 'read' && <span className="tag">只读</span>}
                                  {modelWarn && <span className="tag warn">需选模型</span>}
                                  {taken && <span className="tag warn">已有同名</span>}
                                  <span className="tag">{DEF_SCOPE_LABEL[d.scope]}</span>
                                </div>
                                <small>
                                  {!canAdd
                                    ? `文件有误：${fileErrs[0]}`
                                    : modelWarn
                                      ? `默认模型不可用（加入后改选）${d.description ? ` · ${d.description}` : ''}`
                                      : `${d.model}${d.effort ? ' · ' + d.effort : ''}${d.description ? ' · ' + d.description : ''}`}
                                </small>
                              </div>
                              <button type="button" className={`btn sm ${cnt ? 'wb-added-btn' : 'ghost'}`} disabled={!canAdd} onClick={() => addRole(d)}>
                                {cnt ? `＋再加 (${cnt})` : '＋加入'}
                              </button>
                            </div>
                          );
                        })}
                      </Fragment>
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
                  const on = activeSelHumans.some(h => h.userId === u.id);
                  return (
                    <div key={u.id} className={`wb-pick-item click ${on ? 'picked' : ''}`}
                      onClick={() => toggleUser(u.id)}>
                      <Avatar m={{ ...u, kind: 'human' }} size="sm" online={u.online} />
                      <div className="wb-pick-info">
                        <div className="wb-pick-title"><b>{u.name}</b></div>
                        <small>{u.online ? '在线' : '离线'}{u.description ? ` · ${u.description}` : ''}</small>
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
              {mode === 'create' ? '初始成员' : '待加入清单'}
              <small className="muted">
                {items.length
                  ? ` · ${items.length} 位 AI${mode === 'create' ? '（可指定一位群主）' : '（点击切换展开）'}`
                  : activeSelHumans.length ? ` · ${activeSelHumans.length} 位同事` : ' · 每位 AI 独立绑目录与防护'}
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
            {/* Creator's own in-group identity in create mode (compact 1-line bar, click to customize nickname/role) */}
            {mode === 'create' && (
              <div className={`wb-me-card ${creatorErrors.length ? 'has-err' : ''}`}>
                <div className="wb-me-head" onClick={() => setShowCreatorEdit(v => !v)}>
                  <Avatar m={{ name: effCreatorName, kind: 'human' }} size="xs" online />
                  <span className="wb-me-sum">
                    <b>{effCreatorName}</b>
                    <span className="muted">（你）</span>
                    {cleanOneLineDesc(creatorDesc) && <span className="wb-me-desc"> · {cleanOneLineDesc(creatorDesc)}</span>}
                    {creatorErrors.length > 0 && <span className="tag err">⚠ {creatorErrors[0]}</span>}
                  </span>
                  <button type="button" className="link-btn muted-link" onClick={e => { e.stopPropagation(); setShowCreatorEdit(v => !v); }}>
                    {showCreatorEdit ? '收起' : '改群昵称/说明'}
                  </button>
                </div>
                {showCreatorEdit && (
                  <div className="wb-human-edit">
                    <div className="wb-grid-2">
                      <label className="wb-field">
                        <span>我在本群的昵称</span>
                        <input value={creatorName} maxLength={32} placeholder={me.name}
                          className={creatorErrors.some(e => !e.includes('说明')) ? 'err-in' : ''}
                          onChange={e => { setCreatorName(e.target.value); setLocalError(''); }} />
                      </label>
                      <div className="wb-field">
                        <div className="wb-field-head">
                          <span>我在本群的职能说明</span>
                          {cleanOneLineDesc(creatorDesc) !== cleanOneLineDesc(me.description ?? '') && (
                            <button type="button" className="link-btn muted-link"
                              onClick={() => { creatorDescTouched.current = false; setCreatorDesc(cleanOneLineDesc(me.description ?? '')); }}>
                              恢复账号默认
                            </button>
                          )}
                        </div>
                        <input value={creatorDesc} maxLength={200}
                          className={creatorErrors.some(e => e.includes('说明')) ? 'err-in' : ''}
                          placeholder={me.description || '如：服务器开发，负责后端接口与部署'}
                          onChange={e => { creatorDescTouched.current = true; setCreatorDesc(e.target.value); setLocalError(''); }} />
                      </div>
                    </div>
                    <div className="role-chips">
                      {ROLE_DESC_PRESETS.map(p => (
                        <button key={p} type="button" className={`chip-btn ${cleanOneLineDesc(creatorDesc) === p ? 'primary-chip' : ''}`}
                          onClick={() => { creatorDescTouched.current = true; setCreatorDesc(p); }}>{p}</button>
                      ))}
                    </div>
                    {creatorErrors.length > 0 && <div className="error wb-card-err">{creatorErrors.join('；')}</div>}
                  </div>
                )}
              </div>
            )}

            {/* Colleague pill strip with inline per-group nickname & description editing */}
            {activeSelHumans.length > 0 && (() => {
              const editingH = activeSelHumans.find(h => h.userId === activeHumanId) ?? null;
              const editingHErrs = editingH ? (humanErrorsById.get(editingH.userId) ?? []) : [];
              return (
                <div className={`wb-users-card ${activeSelHumans.some(h => (humanErrorsById.get(h.userId)?.length ?? 0) > 0) ? 'has-err' : ''}`}>
                  <div className="wb-users-head">
                    <b>邀请同事加入群聊（{activeSelHumans.length}）</b>
                    <span className="muted small">点击名字可改群昵称和本群职能（如「策划A」）</span>
                  </div>
                  <div className="wb-user-pills">
                    {activeSelHumans.map(h => {
                      const hErrs = humanErrorsById.get(h.userId) ?? [];
                      const isEdit = activeHumanId === h.userId;
                      const hDesc = cleanOneLineDesc(h.description);
                      const renamed = h.name.trim() && h.name.trim() !== h.accountName;
                      return (
                        <span key={h.userId}
                          className={`wb-user-pill ${isEdit ? 'editing' : ''} ${hErrs.length ? 'err' : ''}`}
                          title={hErrs.length ? hErrs.join('；') : `${h.name.trim() || h.accountName}${renamed ? `（原名 ${h.accountName}）` : ''}${hDesc ? `：${hDesc}` : ''}\n点击修改本群昵称或说明`}>
                          <button type="button" className="wb-pill-lbl" onClick={() => setActiveHumanId(isEdit ? null : h.userId)}>
                            {hErrs.length > 0 && '⚠ '}
                            {h.name.trim() || h.accountName}
                            {hDesc && <em className="wb-pill-desc">· {hDesc}</em>}
                          </button>
                          <button type="button" aria-label={`移除 ${h.accountName}`} onClick={() => toggleUser(h.userId)}>✕</button>
                        </span>
                      );
                    })}
                  </div>
                  {editingH && (
                    <div className="wb-human-edit">
                      <div className="wb-grid-2">
                        <label className="wb-field">
                          <span>群内昵称 <small className="muted">（账号：{editingH.accountName}）</small></span>
                          <input value={editingH.name} maxLength={32} placeholder={editingH.accountName}
                            className={editingHErrs.some(e => !e.includes('说明')) ? 'err-in' : ''}
                            onChange={e => patchHuman(editingH.userId, { name: e.target.value })} />
                        </label>
                        <div className="wb-field">
                          <div className="wb-field-head">
                            <span>本群职能说明 <small className="muted">（群主据此分辨角色）</small></span>
                            {cleanOneLineDesc(editingH.description) !== cleanOneLineDesc(editingH.baseDescription) && (
                              <button type="button" className="link-btn muted-link"
                                onClick={() => patchHuman(editingH.userId, { description: editingH.baseDescription })}>
                                恢复账号默认
                              </button>
                            )}
                          </div>
                          <input value={editingH.description} maxLength={200}
                            placeholder={editingH.baseDescription || '如：游戏策划，负责需求确认与配置表'}
                            onChange={e => patchHuman(editingH.userId, { description: e.target.value })} />
                        </div>
                      </div>
                      <div className="role-chips">
                        {ROLE_DESC_PRESETS.map(p => (
                          <button key={p} type="button" className={`chip-btn ${cleanOneLineDesc(editingH.description) === p ? 'primary-chip' : ''}`}
                            onClick={() => patchHuman(editingH.userId, { description: p })}>{p}</button>
                        ))}
                      </div>
                      {editingHErrs.length > 0 && <div className="error wb-card-err">{editingHErrs.join('；')}</div>}
                    </div>
                  )}
                </div>
              );
            })()}

            {/* Empty placeholder ONLY when 0 AIs AND 0 colleagues */}
            {items.length === 0 && activeSelHumans.length === 0 && (
              <div className="wb-empty-cart">
                <b>{emptyCartTitle}</b>
                <p>{emptyCartDesc}</p>
                <div className="wb-empty-hints">
                  {canAddAi ? (
                    <span>
                      当前电脑：{nodeNameOf(targetNodeId)} · {targetNode
                        ? `默认 ${PERMISSION_TIERS[targetNode.ceiling].label} / ${targetNode.shareDiff ? '传 diff' : '不传 diff'} / ${targetNode.groupBudgetUsd > 0 ? `$${targetNode.groupBudgetUsd}` : '不限额'}`
                        : '随群权限'}
                    </span>
                  ) : (
                    <button type="button" className="wb-empty-link" onClick={() => actions.openModal('computers')}>
                      电脑未连接 · 点此打开「我的电脑」连接本机 →
                    </button>
                  )}
                  {mode === 'add' && canAddAi && existingOwnerMember && (existingOwnerMember.nodeId ?? null) === (targetNodeId ?? null) && (existingOwnerMember.dirs?.length ?? 0) > 0 && (
                    <span>群主目录：{existingOwnerMember.dirs!.map(d => repoName(d.path)).join('、')}</span>
                  )}
                </div>
              </div>
            )}

            {/* Independent Per-AI Accordion Cards */}
            {items.map(it => {
              const open = activeUid === it.uid;
              const isCardOwner = mode === 'create' && ownerUid === it.uid;
              const itNode = it.nodeId ? nodes.find(n => n.id === it.nodeId) : undefined;
              const { effDefModel, itAvailIds } = liveRoleMeta(it);
              const val = validationByUid.get(it.uid) ?? { errors: [], nodeError: null, modelError: null, nameError: null, descError: null };
              const errs = val.errors;
              const hasErr = errs.length > 0;
              const itModels = availModelsFor(it.nodeId);
              const pickedModelObj = itModels.find(m => m.id === (it.modelId || effDefModel));
              const effGuard = it.guardDirty ? it.guard : defaultGuardrailForNode(itNode);
              const tiers: (PermissionTier | null)[] = it.nodeId
                ? (effGuard.ceiling === 'bypass' ? ['readonly', 'default', 'full', 'bypass'] : ['readonly', 'default', 'full'])
                : [null, 'readonly', 'default', 'full', 'bypass'];
              const itQuickDirs = quickDirsFor(it.nodeId);
              const canInheritOwner = mode === 'create'
                ? !!(draftOwner && draftOwner.uid !== it.uid && (draftOwner.nodeId ?? null) === (it.nodeId ?? null) && draftOwnerDirs.length > 0)
                : !!(existingOwnerMember && (existingOwnerMember.nodeId ?? null) === (it.nodeId ?? null) && (existingOwnerMember.dirs?.length ?? 0) > 0);
              const canBrowse = !!(desktop && (!it.nodeId || it.nodeId === hereNodeId));
              const listId = `wb-dirs-${it.uid}`;
              const hasNamedModel = !!(it.modelId || effDefModel || it.defModelWanted || it.kind === 'model');
              const displayModel = it.modelId || effDefModel || it.defModelWanted || (it.kind === 'model' ? it.sourceId : '未选模型');
              const descEdited = cleanOneLineDesc(it.description) !== cleanOneLineDesc(it.baseDescription);
              const defModelReady = !!(effDefModel && (!itAvailIds || itAvailIds.has(effDefModel)));

              return (
                <div key={it.uid} id={`wb-card-${it.uid}`} className={`wb-card ${open ? 'open' : ''} ${isCardOwner ? 'is-owner' : ''} ${hasErr ? 'has-err' : ''}`}>
                  <div className="wb-card-head" onClick={() => setActiveUid(open ? null : it.uid)}>
                    <Avatar m={{ name: it.name || it.baseName, def: it.avatar ? { avatar: it.avatar } : null }} size="sm" owner={isCardOwner} />
                    <div className="wb-card-meta">
                      <div className="wb-card-top">
                        <b>{it.name.trim() || '（未命名）'}</b>
                        <span className={`wb-card-model ${val.modelError ? 'err' : ''}`}>
                          {val.modelError ? (hasNamedModel ? `${displayModel} · 失效` : '无可用模型') : displayModel}
                        </span>
                        {descEdited && <span className="tag" title={it.description.trim() || '已清空本群专长说明'}>已改说明</span>}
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
                    {mode === 'create' && (
                      <button
                        type="button"
                        className={`wb-owner-btn ${isCardOwner ? 'on' : ''}`}
                        title={isCardOwner ? '当前为本群群主，点击取消群主身份' : '设为本群群主（负责任务拆解与协调，进群后可随时更换）'}
                        onClick={e => {
                          e.stopPropagation();
                          cartTouched.current = true;
                          setOwnerUid(prev => (prev === it.uid ? null : it.uid));
                        }}
                      >
                        {isCardOwner ? '👑 群主' : '设为群主'}
                      </button>
                    )}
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
                            className={val.nameError ? 'err-in' : ''}
                            onChange={e => patchItem(it.uid, { name: e.target.value })} />
                        </label>
                        <label className="wb-field">
                          <span>使用模型{it.nodeId ? `（${nodeNameOf(it.nodeId)}）` : ''}</span>
                          <div className="wb-model-row">
                            <select value={it.modelId} className={val.modelError ? 'err-in' : ''} onChange={e => {
                              const nextMid = e.target.value;
                              const nextM = itModels.find(m => m.id === (nextMid || effDefModel));
                              const preferredEffort = it.effort || it.defEffort;
                              const nextEff = nextM?.efforts.length
                                ? (preferredEffort && nextM.efforts.includes(preferredEffort) ? preferredEffort : nextM.defaultEffort)
                                : '';
                              patchItem(it.uid, { modelId: nextMid, effort: it.kind === 'model' ? nextEff : (nextMid ? nextEff : '') });
                            }}>
                              {it.kind === 'role' && (
                                <option value="" disabled={!defModelReady}>
                                  {defModelReady
                                    ? `自动推荐（${effDefModel}）`
                                    : `⚠ 默认模型不可用${it.defModelWanted ? `（${it.defModelWanted}）` : ''} — 请选择模型`}
                                </option>
                              )}
                              {it.modelId && !itModels.some(m => m.id === it.modelId) && (
                                <option value={it.modelId} disabled>⚠ {it.modelId}（当前不可用）</option>
                              )}
                              {itModels.length === 0 && (
                                <option value="__empty__" disabled>
                                  {catalogLoadedFor(it.nodeId) ? '（这台电脑暂无可用模型，请先配置或登录 AI 工具）' : '（正在检测这台电脑的可用模型…）'}
                                </option>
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

                      {/* Per-group Specialty Description (works for both roles and bare models) */}
                      <div className="wb-field wb-desc-field">
                        <div className="wb-field-head">
                          <span>本群专长说明 <small className="muted">（群主据此分派任务，仅本群生效）</small></span>
                          {it.kind === 'role' && descEdited && (
                            <button type="button" className="link-btn muted-link"
                              onClick={() => patchItem(it.uid, { description: it.baseDescription })}>恢复角色默认</button>
                          )}
                          {it.kind === 'model' && it.description.trim() && (
                            <button type="button" className="link-btn muted-link"
                              onClick={() => patchItem(it.uid, { description: '' })}>清空</button>
                          )}
                        </div>
                        <input
                          value={it.description}
                          maxLength={500}
                          className={val.descError ? 'err-in' : ''}
                          placeholder={it.kind === 'role'
                            ? (it.baseDescription || '写明它在这个群负责什么，群主会据此分派任务')
                            : '选填：写明它在这个群负责什么（如：负责拉取客户端 git 与策划配置表），群主据此派活'}
                          onChange={e => patchItem(it.uid, { description: e.target.value })}
                        />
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
                              onKeyDown={e => { if (e.key === 'Enter' && !isIme(e)) { e.preventDefault(); addManualDir(it); } }} />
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
          {mode === 'create' ? (
            count === 0 ? (
              <span>暂未添加成员（可直接建空群，进群后随时添加）</span>
            ) : (
              <span>
                {items.length > 0 && (
                  <>
                    已选 <b>{items.length}</b> 位 AI
                    {draftOwner
                      ? <>（群主：<b>{draftOwner.name.trim() || draftOwner.baseName}</b>）</>
                      : items.length === 1 && activeSelHumans.length === 0
                        ? '（无群主 · 单 AI 自动回复）'
                        : '（暂不设群主）'}
                  </>
                )}
                {items.length > 0 && activeSelHumans.length > 0 ? ' · ' : ''}
                {activeSelHumans.length > 0 && <><b>{activeSelHumans.length}</b> 位同事</>}
              </span>
            )
          ) : (
            <span>
              已选 <b>{items.length}</b> 位 AI{activeSelHumans.length > 0 ? <>、<b>{activeSelHumans.length}</b> 位同事</> : null}
            </span>
          )}
          {errorCount > 0 && <span className="tag err">{errorCount} 项需修正</span>}
        </div>
        <div className="wb-foot-acts">
          {narrowTab === 'pick' && count > 0 && (
            <button type="button" className="btn ghost wb-narrow-next" onClick={() => setNarrowTab('cart')}>去配置 ({count}) →</button>
          )}
          <button type="button" className="btn ghost" onClick={onClose}>取消</button>
          <button type="button" className="btn primary" disabled={submitBtnDisabled} onClick={run}>
            {submitLabel(count, busy)}
          </button>
        </div>
      </div>
    </Modal>
  );
}

// ---- unified GroupModal: create group + pick multiple AI roles/models/colleagues + designate owner in one screen ----

export function GroupModal({ folderId: initialFolderId, onClose, onLibrary }: { folderId: string | null; onClose: () => void; onLibrary?: () => void }) {
  const me = useStore(s => s.me)!;
  const isHubOwner = me.role === 'owner';
  const folders = useStore(s => s.folders);
  const [name, setName] = useState('');
  const [folderId, setFolderId] = useState<string>(initialFolderId ?? '');
  const [branch, setBranch] = useState('');
  const [requirement, setRequirement] = useState('');
  const [starter, setStarter] = useState(false);
  const [collabFlow, setCollabFlow] = useState(false);
  const [permission, setPermission] = useState<PermissionTier>('default');
  const [showAdv, setShowAdv] = useState(false);
  const advWrapRef = useRef<HTMLDivElement>(null);
  const submitTriggerRef = useRef<(() => void) | null>(null);

  // Drop stale folderId if the folder was deleted elsewhere while this dialog was open.
  const effectiveFolderId = folders.some(f => f.id === folderId) ? folderId : '';

  // Close the floating advanced-options popover on outside click or Escape
  // (without dismissing the entire create-group modal).
  useEffect(() => {
    if (!showAdv) return;
    const onDown = (e: MouseEvent) => {
      if (advWrapRef.current && !advWrapRef.current.contains(e.target as Node)) setShowAdv(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopImmediatePropagation(); setShowAdv(false); }
    };
    document.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [showAdv]);

  const header = (
    <div className="wb-group-head" ref={advWrapRef}>
      <div className="wb-group-row">
        <label className="wb-field wb-group-name">
          <span>群名称</span>
          <input
            value={name}
            autoFocus
            placeholder="例如：订单导出功能"
            maxLength={60}
            onChange={e => setName(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !isIme(e) && name.trim()) {
                e.preventDefault();
                submitTriggerRef.current?.();
              }
            }}
          />
        </label>
        {folders.length > 0 && (
          <label className="wb-field wb-group-folder">
            <span>分组</span>
            <select value={effectiveFolderId} onChange={e => setFolderId(e.target.value)}>
              <option value="">不分组</option>
              {folders.map(f => <option key={f.id} value={f.id}>{f.icon ? `${f.icon} ${f.name}` : f.name}</option>)}
            </select>
          </label>
        )}
        <div className="wb-field wb-group-perm">
          <span>群权限</span>
          <div className="seg sm">
            {(['readonly', 'default', 'full', ...(isHubOwner ? ['bypass'] : [])] as PermissionTier[]).map(t => (
              <button key={t} type="button" className={permission === t ? 'on' : ''} title={PERMISSION_TIERS[t].desc}
                onClick={() => setPermission(t)}>{PERMISSION_TIERS[t].label}</button>
            ))}
          </div>
        </div>
      </div>

      <div className="wb-group-adv-bar">
        <button type="button" className={`wb-adv-toggle ${showAdv ? 'open' : ''}`} onClick={() => setShowAdv(v => !v)}>
          <span>{showAdv ? '▾' : '▸'} 协作流程与共享资料（选填）</span>
        </button>
        {(requirement.trim() || starter || collabFlow || branch.trim()) && (
          <div className="wb-adv-badges">
            {requirement.trim() && <span className="tag">已填需求</span>}
            {starter && <span className="tag">资料骨架</span>}
            {collabFlow && <span className="tag">四阶段流程</span>}
            {branch.trim() && <span className="tag" title={branch.trim()}>分支 {branch.trim()}</span>}
          </div>
        )}
        <span className="wb-perm-hint" title={PERMISSION_TIERS[permission].desc}>{PERMISSION_TIERS[permission].desc}</span>
      </div>

      {showAdv && (
        <div className="wb-group-adv">
          <div className="wb-group-adv-grid">
            <label className="wb-field">
              <span>需求说明 <small className="muted">（自动写入 需求.md）</small></span>
              <textarea rows={3} value={requirement} maxLength={DOC_LIMITS.body}
                placeholder="写下目标、范围或接口约定（可留空，建群后随时补充）"
                onChange={e => setRequirement(e.target.value)} />
            </label>
            <div className="wb-group-adv-right">
              <label className="node-check">
                <input type="checkbox" checked={starter} onChange={e => setStarter(e.target.checked)} />
                <span><b>初始化共享资料骨架</b>（需求.md、方案.md、联调.md）</span>
              </label>
              <label className="node-check">
                <input type="checkbox" checked={collabFlow} onChange={e => setCollabFlow(e.target.checked)} />
                <span><b>开启四阶段流程</b>（需求澄清 → 方案对齐 → 实现 → 联调）</span>
              </label>
              <label className="wb-field">
                <span>本群功能分支名 <small className="muted">（仅「本群分支」模式目录使用）</small></span>
                <input value={branch} placeholder="例如 feature/login-v2；留空自动生成" maxLength={200}
                  onChange={e => setBranch(e.target.value)} />
              </label>
            </div>
          </div>
          <div className="wb-group-adv-foot">
            <span>填写内容已自动暂存，收起后可直接继续挑选成员</span>
            <button type="button" className="btn ghost sm" onClick={() => setShowAdv(false)}>完成收起</button>
          </div>
        </div>
      )}
    </div>
  );

  return (
    <MemberWorkbench
      mode="create"
      title="新建群聊"
      sub="建群时可直接拉入多位 AI 角色、裸模型与同事，并可任选一位 AI 作为群主；每位 AI 独立绑定代码目录与防护。"
      modalClassName="wb-create"
      canManage
      allowEmptySubmit
      submitDisabled={!name.trim()}
      submitLabel={(_count, busy) => (busy ? '创建中…' : '创建群聊')}
      emptyCartTitle="暂未添加初始成员（可直接创建空群）"
      emptyCartDesc="从左侧点「＋加入」即可在建群时一次配齐 AI 成员与同事，并可任选一位 AI 设为群主；单 AI 不设群主也会自动回复。"
      header={header}
      onLibrary={onLibrary}
      onClose={onClose}
      submitTriggerRef={submitTriggerRef}
      onSubmit={async ({ items, humans, ownerUid, creator }) => {
        const membersPayload = buildCreateGroupMembersPayload(items, humans, ownerUid, creator);
        const { group } = await api<{ group: Group }>('POST', '/api/groups', {
          name: name.trim(),
          folderId: effectiveFolderId || null,
          permission,
          collabFlow,
          starterDocs: starter,
          requirement,
          ...(branch.trim() ? { featureBranch: branch.trim() } : {}),
          ...membersPayload,
        });
        if (items.some(it => !it.nodeId && it.dirs.some(d => d.path.trim()))) void actions.loadRecentDirs();
        actions.onEvent({ type: 'group.upserted', group });
        await actions.openGroup(group.id);
        onClose();
      }}
    />
  );
}

// ---- Plan A Split-Workbench MembersModal ----

export function MembersModal({ groupId, onClose, onLibrary }: { groupId: string; onClose: () => void; onLibrary?: () => void }) {
  const g = useStore(s => s.groups.find(x => x.id === groupId));
  const me = useStore(s => s.me)!;
  if (!g) return null;
  const canManage = canManageGroup(g, me);
  const ownerMember = g.members.find(m => m.id === g.ownerId);

  return (
    <MemberWorkbench
      mode="add"
      title={canManage ? '添加成员' : '拉 AI 进群'}
      sub={`「${g.name}」· 左侧挑选角色、模型或同事，右侧为每位 AI 独立绑定目录与安全防护`}
      groupId={groupId}
      groupMembers={g.members}
      existingOwnerMember={ownerMember}
      canManage={canManage}
      submitLabel={(count, busy) => (busy ? '添加中…' : `添加${count ? ` ${count} 位` : ''}`)}
      emptyCartTitle="从左侧挑选角色、模型或同事"
      emptyCartDesc="点「＋加入」后会立刻在这里展开配置卡，点一下常用目录即可完成绑定。"
      onLibrary={onLibrary}
      onClose={onClose}
      onSubmit={async ({ items, humans }) => {
        const payload = buildMembersPayload(items, humans);
        await api('POST', `/api/groups/${groupId}/members`, payload);
        if (items.some(it => !it.nodeId && it.dirs.some(d => d.path.trim()))) void actions.loadRecentDirs();
        onClose();
      }}
    />
  );
}
