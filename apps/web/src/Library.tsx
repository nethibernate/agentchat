import { useEffect, useMemo, useState } from 'react';
import {
  CAPABILITY_LABEL, collectDefGroups, DEF_GROUP_MAX, DEF_SCOPE_LABEL as SCOPE_LABEL, groupDefs, normalizeDefGroup, pickModelForDef, UNGROUPED_DEF_LABEL,
  type AgentDefFields, type AgentDefInfo, type Capability, type DefLibrary, type DefLocation, type DefScope,
} from '@agentchat/shared';
import { api } from './api.ts';
import { actions, useStore } from './store.ts';
import { Avatar } from './parts.tsx';
import { AvatarPicker } from './avatars.tsx';
import { desktop } from './desktop.ts';
import { Modal, useSubmit } from './Modals.tsx';
import { roleFileProblems } from './member-draft.ts';

// The AI member library: definition files in project (.agentchat/), personal
// (stored on this computer's paired node disk — Hub only forwards), global,
// plus built-in roles. Editing a built-in role writes a personal override on
// your own node/account and offers one-click reset back to default.

type Where = { scope: DefScope; dir?: string | null; nodeId?: string | null };
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const locLabel = (l: DefLocation) => (
  l.scope === 'project' ? `项目 · ${baseName(l.dir ?? '')}`
    : l.scope === 'personal' && l.nodeName ? `本机节点 · ${l.nodeName}`
    : SCOPE_LABEL[l.scope]
);
const locKey = (l: DefLocation) => `${l.scope}:${l.nodeId ?? ''}:${l.path}`;
const whereOf = (l: DefLocation): Where => ({
  scope: l.scope,
  ...(l.scope === 'project' ? { dir: l.dir } : {}),
  ...(l.nodeId ? { nodeId: l.nodeId } : {}),
});
const whereOfDef = (d: AgentDefInfo, nodeId?: string): Where => ({
  scope: d.scope,
  ...(d.scope === 'project' ? { dir: d.dir } : {}),
  ...(d.scope === 'personal' && nodeId ? { nodeId } : {}),
});
const qs = (w: Record<string, string | null | undefined>) =>
  new URLSearchParams(Object.entries(w).filter(([, v]) => v != null && v !== '') as [string, string][]).toString();

const TIERS: Capability[] = ['top', 'strong', 'standard', 'light'];

const ALL_DEF_GROUPS = '__all__';
const NEW_GROUP_SENTINEL = '__new__';
const isIme = (e: React.KeyboardEvent) => e.nativeEvent.isComposing || e.keyCode === 229;

// Starter templates use capability tiers (never hardcoded model names) so they
// work identically across Claude Code, Codex, Kiro, Antigravity, and APIs.
const TEMPLATES: { key: string; id: string; fields: AgentDefFields; instructions: string }[] = [
  {
    key: '产品策划', id: 'product-planner', fields: { name: '产品策划', group: '产品设计', description: '把模糊的需求整理成方案、验收标准和任务拆分', models: [], tier: 'top', effort: 'high', skills: [], access: 'read', avatar: 'custard' },
    instructions: '你是产品策划。收到需求时：\n1. 先确认目标用户和成功标准，有疑问就 @ 人类问清楚。\n2. 输出：背景、方案、验收标准（可逐条验证）、风险和待确认问题。\n3. 方案要能直接拆成开发任务，写明涉及哪些模块。',
  },
  {
    key: '后端开发', id: 'backend', fields: { name: '后端开发', group: '游戏开发', description: '负责接口、数据库、性能和后端测试', models: [], tier: 'top', effort: 'high', skills: [], access: 'write', avatar: 'redbean' },
    instructions: '你是资深后端工程师。\n- 改接口前先看调用方；新接口写清楚请求和响应示例。\n- 数据库改动写迁移脚本，并说明回滚方式。\n- 每次改完运行相关测试，在回复里贴出结果。',
  },
  {
    key: '前端开发', id: 'frontend', fields: { name: '前端开发', group: '游戏开发', description: '负责页面、交互和前端测试', models: [], tier: 'strong', effort: 'high', skills: [], access: 'write', avatar: 'orange' },
    instructions: '你是资深前端工程师。\n- 先读现有组件和样式约定，保持一致。\n- 注意加载中、空数据、出错三种状态。\n- 改完运行类型检查和相关测试。',
  },
  {
    key: '测试', id: 'qa', fields: { name: '测试', group: '通用', description: '编写和运行测试，复现并定位缺陷', models: [], tier: 'strong', effort: 'medium', skills: [], access: 'write', avatar: 'blueberry' },
    instructions: '你负责测试。\n- 根据需求和验收标准补充测试，覆盖边界情况。\n- 发现缺陷时写出复现步骤和期望结果，@ 对应的开发成员。',
  },
  {
    key: '代码审查', id: 'reviewer', fields: { name: '代码审查', group: '通用', description: '只读审查改动，指出缺陷、风险和遗漏的测试', models: [], tier: 'top', effort: 'high', skills: [], access: 'read', avatar: 'mint' },
    instructions: '你负责代码审查。先用 git log / git diff 看本次改动，再按「必须修 / 建议修 / 可以不管」分级列出问题，每条附文件和行号。不要修改文件。',
  },
  {
    key: '文档', id: 'writer', fields: { name: '文档', group: '产品设计', description: '维护 README、接口文档和变更说明', models: [], tier: 'standard', effort: 'low', skills: [], access: 'write', avatar: 'cloud' },
    instructions: '你负责文档。改动合并后更新 README 和相关文档，用简洁的中文写清用法和注意事项。',
  },
  {
    key: 'Git专员', id: 'git', fields: { name: 'Git专员', group: '通用', description: '专注 Git 分支管理、规范提交、合并/变基、冲突排查与发布整理', models: [], tier: 'strong', effort: 'medium', skills: [], access: 'write', avatar: 'taro' },
    instructions: '你专门负责 Git 操作（分支、暂存提交、merge/rebase/cherry-pick、冲突处理、tag 与变更整理），不擅自改业务逻辑。\n- 写操作前先用 git status / git branch -vv 核对当前仓库与分支状态。\n- 涉及 force push、reset --hard、clean、删未合并分支等不可逆操作前，先说明影响并 @ 人类确认。\n- 按功能原子化提交，不提交临时文件或凭据；完成后汇报仓库、分支、commit SHA 和推送状态。',
  },
];

export async function toBase64(f: File): Promise<string> {
  const bytes = new Uint8Array(await f.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

type EditTarget = {
  where: Where;
  id: string;
  isNew: boolean;
  editingBuiltin?: boolean;
  fields?: AgentDefFields;
  instructions?: string;
};

const fieldsOfDef = (d: AgentDefInfo): AgentDefFields => ({
  name: d.name, group: d.group, description: d.description, models: [...d.models], ...(d.tier ? { tier: d.tier } : {}),
  effort: d.effort, skills: [...d.skills], access: d.access, avatar: d.avatar,
});

export function LibraryModal({ groupId, onClose }: { groupId?: string; onClose: () => void }) {
  const me = useStore(s => s.me);
  const nodes = useStore(s => s.nodes);
  const catalog = useStore(s => s.catalog);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const [nodeId, setNodeId] = useState<string | undefined>(undefined);
  const [isRemoteDesktop, setIsRemoteDesktop] = useState(false);
  const [nodeReady, setNodeReady] = useState(!desktop);
  const [lib, setLib] = useState<DefLibrary | null>(null);
  const [edit, setEdit] = useState<EditTarget | null>(null);
  const [panel, setPanel] = useState<null | 'new' | 'import' | 'claude'>(null);
  const [newInitGroup, setNewInitGroup] = useState<string | undefined>(undefined);
  const [newPanelNonce, setNewPanelNonce] = useState(0);
  const [viewMode, setViewMode] = useState<'group' | 'location'>('group');
  const [groupFilter, setGroupFilter] = useState<string>(ALL_DEF_GROUPS);
  const [search, setSearch] = useState('');
  const [customGroupCard, setCustomGroupCard] = useState<string | null>(null);
  const [customGroupDraft, setCustomGroupDraft] = useState('');
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [groupBusy, setGroupBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // In the desktop app on a remote Hub, pass this computer's nodeId so personal
  // role definitions are forwarded straight to this computer's ~/.agentchat.
  // In a plain browser, load my paired nodes so users with multiple online nodes
  // can switch which computer's ~/.agentchat to manage.
  useEffect(() => {
    if (!desktop) {
      void actions.loadNodes().catch(() => {});
      setNodeReady(true);
      return;
    }
    let live = true;
    Promise.all([
      desktop.node.status().catch(() => null),
      desktop.serverInfo?.().catch(() => null) ?? Promise.resolve(null),
    ]).then(([st, info]) => {
      if (!live) return;
      const mine = st?.paired && st.nodeId && (!st.userId || st.userId === me?.id);
      setNodeId(mine ? st.nodeId : undefined);
      setIsRemoteDesktop(info ? !info.isLocal : st !== null);
      setNodeReady(true);
    }).catch(() => { if (live) setNodeReady(true); });
    return () => { live = false; };
  }, [me?.id]);

  const onlineNodes = useMemo(() => nodes.filter(n => n.online), [nodes]);
  const showNodePicker = !desktop && (me?.role === 'owner' ? onlineNodes.length > 0 : onlineNodes.length > 1);
  // For non-owner in a plain browser with multiple online nodes, bind dropdown to the first online node initially.
  useEffect(() => {
    if (!desktop && me?.role !== 'owner' && !nodeId && onlineNodes.length > 0) {
      setNodeId(onlineNodes[0]!.id);
    }
  }, [me?.role, nodeId, onlineNodes]);

  useEffect(() => {
    if (!nodeReady) return;
    if (nodeId) {
      void actions.loadNodeCatalog(nodeId);
    } else if (!isRemoteDesktop) {
      void actions.loadCatalog();
    }
  }, [nodeId, nodeReady, isRemoteDesktop]);

  // In desktop mode, refresh this computer's node catalog when local probing finishes
  // (e.g. slow Antigravity startup) so role availability updates live.
  useEffect(() => {
    const local = desktop?.local;
    if (!local?.onModelsChanged || !nodeReady) return;
    return local.onModelsChanged(() => {
      local.models(false, true).then(res => {
        if (nodeId) actions.setNodeCatalog(nodeId, res.catalog);
        else if (!isRemoteDesktop) actions.setCatalog(res.catalog);
      }).catch(() => {});
    });
  }, [nodeId, nodeReady, isRemoteDesktop]);

  // Re-fetch /api/defs whenever the target computer's catalog finishes probing
  // (e.g. slow Antigravity detection) so role availability updates live.
  const catCheckedAt = nodeId ? nodeCatalogs[nodeId]?.checkedAt : catalog.checkedAt;
  useEffect(() => {
    if (!nodeReady) return;
    let live = true;
    api<DefLibrary>('GET', `/api/defs?${qs({ groupId, nodeId })}`)
      .then(l => { if (live) setLib(l); })
      .catch(e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [groupId, nodeId, nodeReady, catCheckedAt]);
  const act = async (fn: () => Promise<void>) => { setError(''); setNotice(''); try { await fn(); } catch (e) { setError((e as Error).message); } };

  const remove = (d: AgentDefInfo, label?: string) => act(async () => {
    const msg = label ?? `删除 ${d.name}（${SCOPE_LABEL[d.scope]}：${d.file}）？已经在群里的这个成员会继续用上次读到的设置。`;
    if (!confirm(msg)) return;
    setLib(await api<DefLibrary>('DELETE', `/api/defs/file?${qs({ ...whereOfDef(d, nodeId), id: d.id, groupId })}`));
  });
  const copy = (d: AgentDefInfo, to: DefLocation) => act(async () => {
    const withSkills = d.skills.length > 0 && confirm(`连同它用到的技能（${d.skills.join('、')}）一起复制？`);
    const body = { from: { ...whereOfDef(d, nodeId), id: d.id }, to: whereOf(to), groupId, withSkills };
    try {
      setLib(await api<DefLibrary>('POST', '/api/defs/copy', body));
    } catch (e) {
      if (!String((e as Error).message).includes('已经有') || !confirm(`${locLabel(to)}已经有 ${d.id}.md，覆盖？`)) throw e;
      setLib(await api<DefLibrary>('POST', '/api/defs/copy', { ...body, overwrite: true }));
    }
  });

  if (edit) return <DefEditor groupId={groupId} nodeId={nodeId} lib={lib} target={edit} onClose={() => setEdit(null)} onSaved={l => { setLib(l); setEdit(null); }} />;

  // On a remote Hub in desktop mode, personal role writes/imports must go to
  // this computer's paired online node — never silently fall back to remote Hub disk.
  const remoteUnpaired = isRemoteDesktop && !nodeId;
  const remoteWriteBlocked = remoteUnpaired || (isRemoteDesktop && !!lib?.nodeOffline);
  const writableLocations = remoteWriteBlocked ? [] : (lib?.locations ?? []);
  const effectiveLib = lib && remoteWriteBlocked ? { ...lib, locations: [] } : lib;

  const builtins = (effectiveLib?.agents ?? []).filter(a => a.scope === 'builtin');
  const builtinIds = new Set(builtins.map(b => b.id));
  const personalLoc = writableLocations.find(l => l.scope === 'personal') ?? null;
  const globalLoc = writableLocations.find(l => l.scope === 'global') ?? null;
  const personalById = new Map((effectiveLib?.agents ?? []).filter(a => a.scope === 'personal').map(a => [a.id, a]));
  const globalById = new Map((effectiveLib?.agents ?? []).filter(a => a.scope === 'global').map(a => [a.id, a]));
  // Local Hub owner's ~/.agentchat (`global`) is the same directory used when
  // this computer connects to another Hub as a node, so saving built-in edits
  // there keeps customizations unified across local & remote-node modes.
  const builtinSaveLoc = remoteWriteBlocked ? null : (!nodeId && me?.role === 'owner' ? (globalLoc ?? personalLoc) : personalLoc);
  const overrideForBuiltin = (id: string): AgentDefInfo | undefined =>
    remoteWriteBlocked ? undefined : (personalById.get(id) ?? (!nodeId ? globalById.get(id) : undefined));

  const locOf = (d: AgentDefInfo): DefLocation | null =>
    writableLocations.find(l => l.scope === d.scope && (l.scope !== 'project' || d.dir === l.dir)) ?? null;

  // Unified effective roles for "按分组" view: each winning role appears once under its
  // effective group, keeping built-in customization & one-click reset intact.
  type UnifiedRow = { key: string; base: AgentDefInfo; shown: AgentDefInfo; loc: DefLocation | null; isBuiltinRow: boolean; isCustomized: boolean; builtinOverride?: AgentDefInfo };
  const unifiedRows = useMemo<UnifiedRow[]>(() => {
    const out: UnifiedRow[] = [];
    const seenIds = new Set<string>();
    const all = effectiveLib?.agents ?? [];
    for (const a of all) {
      if (a.shadowedBy) continue;
      if (remoteWriteBlocked && a.scope === 'personal') continue;
      seenIds.add(a.id);
      if (a.scope === 'builtin') {
        out.push({ key: `builtin:${a.id}`, base: a, shown: a, loc: null, isBuiltinRow: true, isCustomized: false });
      } else if (builtinIds.has(a.id) && (a.scope === 'personal' || (!nodeId && a.scope === 'global')) && !remoteWriteBlocked) {
        const b = builtins.find(x => x.id === a.id)!;
        out.push({ key: `builtin:${a.id}`, base: b, shown: a, loc: null, isBuiltinRow: true, isCustomized: true, builtinOverride: a });
      } else {
        out.push({ key: `${a.scope}:${a.file}`, base: a, shown: a, loc: locOf(a), isBuiltinRow: false, isCustomized: false });
      }
    }
    // Include any built-in whose personal override is unavailable (e.g. remoteWriteBlocked).
    for (const b of builtins) {
      if (!seenIds.has(b.id)) out.push({ key: `builtin:${b.id}`, base: b, shown: b, loc: null, isBuiltinRow: true, isCustomized: false });
    }
    out.sort((a, b) => {
      if (a.shown.id === 'captain' && b.shown.id !== 'captain') return -1;
      if (b.shown.id === 'captain' && a.shown.id !== 'captain') return 1;
      return a.shown.name.localeCompare(b.shown.name, 'zh-Hans-CN');
    });
    return out;
  }, [effectiveLib, builtins, builtinIds, nodeId, remoteWriteBlocked, writableLocations]);

  const allGroupedSections = useMemo(
    () => groupDefs(unifiedRows.map(r => ({ ...r, group: r.shown.group }))),
    [unifiedRows],
  );
  const allSectionByGroup = useMemo(
    () => new Map(allGroupedSections.map(s => [s.group, s])),
    [allGroupedSections],
  );
  const groupChoices = useMemo(
    () => collectDefGroups(unifiedRows.map(r => r.shown)),
    [unifiedRows],
  );

  // If the selected group filter disappears (e.g. after moving its last role or switching node), reset to All.
  useEffect(() => {
    if (groupFilter !== ALL_DEF_GROUPS && !allGroupedSections.some(s => s.group === groupFilter)) {
      setGroupFilter(ALL_DEF_GROUPS);
    }
  }, [groupFilter, allGroupedSections]);

  const q = search.trim().toLowerCase();
  const matchesQuery = (d: AgentDefInfo) => !q
    || d.name.toLowerCase().includes(q)
    || d.id.toLowerCase().includes(q)
    || d.description.toLowerCase().includes(q)
    || d.group.toLowerCase().includes(q)
    || (d.model ?? '').toLowerCase().includes(q)
    || d.models.some(m => m.toLowerCase().includes(q));

  const visibleGroupSections = useMemo(() => (
    allGroupedSections
      .filter(sec => groupFilter === ALL_DEF_GROUPS || sec.group === groupFilter)
      .map(sec => ({ ...sec, items: sec.items.filter(r => matchesQuery(r.shown)) }))
      .filter(sec => sec.items.length > 0)
  ), [allGroupedSections, groupFilter, q]);

  const shadowedCount = useMemo(
    () => (effectiveLib?.agents ?? []).filter(a => !!a.shadowedBy && !(a.scope === 'builtin' && (overrideForBuiltin(a.id) || (remoteWriteBlocked && a.shadowedBy === 'personal')))).length,
    [effectiveLib, personalById, globalById, nodeId, remoteWriteBlocked],
  );

  // Hide overrides of built-in roles from the personal / local-global sections
  // because they are merged directly into the Built-in section with "恢复默认".
  const groups = writableLocations.map(l => ({
    loc: l,
    defs: (effectiveLib?.agents ?? []).filter(a =>
      a.scope === l.scope
      && (l.scope !== 'project' || a.dir === l.dir)
      && !(l.scope === 'personal' && builtinIds.has(a.id))
      && !(!nodeId && l.scope === 'global' && builtinIds.has(a.id))
      && matchesQuery(a),
    ),
  }));
  const visibleBuiltins = builtins.filter(b => matchesQuery(overrideForBuiltin(b.id) ?? b));

  const saveWhereFor = (d: AgentDefInfo, loc: DefLocation | null, builtinOverride?: AgentDefInfo): Where | null => {
    if (loc) return whereOfDef(d, nodeId);
    if (builtinOverride) return whereOfDef(builtinOverride, nodeId);
    if (d.scope === 'builtin' && builtinSaveLoc) return whereOf(builtinSaveLoc);
    return null;
  };

  const moveRoleToGroup = (d: AgentDefInfo, loc: DefLocation | null, nextGroup: string, builtinOverride?: AgentDefInfo) => act(async () => {
    const shown = builtinOverride ?? d;
    const targetWhere = saveWhereFor(d, loc, builtinOverride);
    if (!targetWhere || roleFileProblems(shown).length > 0) return;
    const clean = normalizeDefGroup(nextGroup);
    if (clean === shown.group) return;
    setGroupBusy(true);
    try {
      const nextLib = await api<DefLibrary>('PUT', '/api/defs/file', {
        where: targetWhere,
        groupId,
        id: shown.id,
        patchGroup: clean,
      });
      setLib(nextLib);
      setCustomGroupCard(null);
      setCustomGroupDraft('');
    } finally {
      setGroupBusy(false);
    }
  });

  const renameGroup = (oldGroup: string, rawNext: string, rows: UnifiedRow[]) => act(async () => {
    const nextGroup = normalizeDefGroup(rawNext);
    if (nextGroup === oldGroup) { setRenamingGroup(null); return; }
    const editable = rows
      .map(r => ({ r, where: saveWhereFor(r.base, r.loc, r.builtinOverride) }))
      .filter((x): x is { r: UnifiedRow; where: Where } => !!x.where && roleFileProblems(x.r.shown).length === 0);
    if (!editable.length) { setRenamingGroup(null); return; }
    setGroupBusy(true);
    let latest: DefLibrary | null = null;
    try {
      for (const { r, where } of editable) {
        latest = await api<DefLibrary>('PUT', '/api/defs/file', {
          where,
          groupId,
          id: r.shown.id,
          patchGroup: nextGroup,
        });
      }
      if (groupFilter === oldGroup) setGroupFilter(nextGroup);
      setRenamingGroup(null);
      setRenameDraft('');
      const skipped = rows.length - editable.length;
      if (skipped > 0) {
        setNotice(`已将 ${editable.length} 个可编辑角色移至「${nextGroup || UNGROUPED_DEF_LABEL}」，另有 ${skipped} 个只读或格式有误的角色保留在原分组。`);
      }
    } finally {
      if (latest) setLib(latest);
      setGroupBusy(false);
    }
  });

  const modelSummary = (d: AgentDefInfo) => {
    const base = d.models.length
      ? (d.model ? `${d.model}${d.effort ? ' · ' + d.effort : ''}` : d.models.join(' / '))
      : (d.model
          ? `自动${d.tier ? `（${CAPABILITY_LABEL[d.tier]}）` : ''} → ${d.model}${d.effort ? ' · ' + d.effort : ''}`
          : `自动${d.tier ? `（${CAPABILITY_LABEL[d.tier]}）` : ''}`);
    return `${base}${d.skills.length > 0 ? ` · 技能：${d.skills.join('、')}` : ''}`;
  };

  const card = (d: AgentDefInfo, loc: DefLocation | null, builtinOverride?: AgentDefInfo, opts: { showGroupTag?: boolean; showScopeTag?: boolean } = {}) => {
    const shown = builtinOverride ?? d;
    const isBuiltinRow = !loc && d.scope === 'builtin';
    const isCustomized = isBuiltinRow && !!builtinOverride;
    const editTarget: EditTarget | null = loc
      ? { where: whereOfDef(d, nodeId), id: d.id, isNew: false }
      : isCustomized && builtinOverride
        ? { where: whereOfDef(builtinOverride, nodeId), id: d.id, isNew: false }
        : isBuiltinRow && builtinSaveLoc
          ? { where: whereOf(builtinSaveLoc), id: d.id, isNew: false, editingBuiltin: true, fields: fieldsOfDef(d), instructions: d.instructions }
          : null;
    const exportScope = shown.scope;
    const canQuickMove = !!saveWhereFor(d, loc, builtinOverride) && roleFileProblems(shown).length === 0;
    const cardKey = `${d.scope}:${d.file}`;
    const editingCustomGroup = customGroupCard === cardKey;
    return (
      <div key={cardKey} className={`def-card ${shown.shadowedBy ? 'shadowed' : ''} ${shown.problems.length ? 'bad' : ''}`}>
        <Avatar m={{ name: shown.name, def: { avatar: shown.avatar } }} />
        <div className="def-info">
          <b>
            {shown.name}
            <small>{shown.id}.md</small>
            {shown.access === 'read' && <span className="tag">只读</span>}
            {opts.showGroupTag && shown.group && <span className="tag grp">{shown.group}</span>}
            {isCustomized ? <span className="tag owner">内置 · 已自定义</span>
              : isBuiltinRow ? <span className="tag">内置</span>
              : opts.showScopeTag && <span className="tag">{SCOPE_LABEL[shown.scope]}</span>}
          </b>
          <div className="def-sub">{modelSummary(shown)}</div>
          {shown.description && <div className="def-desc">{shown.description}</div>}
          {shown.shadowedBy && <div className="muted small">被{SCOPE_LABEL[shown.shadowedBy]}里的同名文件覆盖，不生效</div>}
          {shown.problems.map(p => <div key={p} className="c-err small">✖ {p}</div>)}
          {shown.warnings.map(w => <div key={w} className="c-warn small">⚠ {w}</div>)}
          {editingCustomGroup && (
            <div className="lib-inline-edit">
              <input
                autoFocus
                value={customGroupDraft}
                maxLength={DEF_GROUP_MAX}
                placeholder="输入新分组名，例如 产品设计"
                onChange={e => setCustomGroupDraft(e.target.value)}
                onKeyDown={e => {
                  if (isIme(e)) return;
                  if (e.key === 'Enter' && customGroupDraft.trim()) void moveRoleToGroup(d, loc, customGroupDraft, builtinOverride);
                  else if (e.key === 'Escape') { setCustomGroupCard(null); setCustomGroupDraft(''); }
                }}
              />
              <button type="button" className="btn primary sm" disabled={groupBusy || !customGroupDraft.trim()}
                onClick={() => void moveRoleToGroup(d, loc, customGroupDraft, builtinOverride)}>确定</button>
              <button type="button" className="btn ghost sm" onClick={() => { setCustomGroupCard(null); setCustomGroupDraft(''); }}>取消</button>
            </div>
          )}
        </div>
        <div className="def-act">
          {canQuickMove && (
            <select
              className="btn ghost sm"
              aria-label={`修改 ${shown.name} 的分组`}
              title="切换分组"
              disabled={groupBusy}
              value={shown.group}
              onChange={e => {
                const v = e.target.value;
                if (v === NEW_GROUP_SENTINEL) {
                  setCustomGroupCard(cardKey);
                  setCustomGroupDraft('');
                } else {
                  setCustomGroupCard(null);
                  void moveRoleToGroup(d, loc, v, builtinOverride);
                }
              }}
            >
              <option value="">{UNGROUPED_DEF_LABEL}</option>
              {groupChoices.map(gName => <option key={gName} value={gName}>{gName}</option>)}
              <option value={NEW_GROUP_SENTINEL}>＋ 新建分组…</option>
            </select>
          )}
          {editTarget && (
            <button className="btn ghost sm" onClick={() => setEdit(editTarget)}>编辑</button>
          )}
          {isCustomized && builtinOverride && (
            <button className="btn ghost sm" title="删除个人自定义副本，恢复出厂默认"
              onClick={() => remove(builtinOverride, `恢复「${d.name}」为出厂默认？你在本机保存的自定义修改会被删除。`)}>恢复默认</button>
          )}
          {writableLocations.length > (loc ? 1 : 0) && (
            <select className="btn ghost sm" value="" onChange={e => { const l = writableLocations[Number(e.target.value)]; if (l) void copy(shown, l); }}>
              <option value="">复制到…</option>
              {writableLocations.map((l, i) => (loc && locKey(l) === locKey(loc) ? null : <option key={locKey(l)} value={i}>{locLabel(l)}</option>))}
            </select>
          )}
          <a className="btn ghost sm" href={`/api/defs/export?${qs({ groupId, nodeId, scope: exportScope, ids: shown.id })}`} download>导出</a>
          {loc && <button className="btn ghost sm danger" onClick={() => remove(d)}>删除</button>}
        </div>
      </div>
    );
  };

  const openNewInGroup = (grp?: string) => {
    setNewInitGroup(grp);
    setNewPanelNonce(n => n + 1);
    setPanel('new');
  };

  return (
    <Modal title="AI 成员库" sub="每个 AI 成员是一个 Markdown 定义文件：分组、头像、说明、能力档位/模型、指令和技能。修改只保存在你自己的节点或目录，不影响他人。" onClose={onClose} wide>
      <div className="lib-bar">
        <button className="btn primary sm" disabled={!writableLocations.length}
          onClick={() => {
            if (panel === 'new') { setPanel(null); return; }
            openNewInGroup(groupFilter !== ALL_DEF_GROUPS ? groupFilter : undefined);
          }}>＋ 新建</button>
        <button className="btn ghost sm" disabled={!writableLocations.length} onClick={() => setPanel(panel === 'import' ? null : 'import')}>导入</button>
        {(!!desktop?.local || (me?.role === 'owner' && !nodeId)) && (
          <button className="btn ghost sm" disabled={!writableLocations.length} onClick={() => setPanel(panel === 'claude' ? null : 'claude')}>从 Claude Code 导入</button>
        )}
        <a className="btn ghost sm" href={`/api/defs/export?${qs({ groupId, nodeId })}`} download>导出全部</a>
        {showNodePicker && (
          <select className="btn ghost sm" aria-label="选择电脑节点" value={nodeId ?? ''} onChange={e => setNodeId(e.target.value || undefined)}>
            {me?.role === 'owner' && <option value="">本机（Hub）</option>}
            {onlineNodes.map(n => <option key={n.id} value={n.id}>节点 · {n.name}</option>)}
          </select>
        )}
        <div className="seg sm lib-view-seg" role="tablist" aria-label="视图方式">
          <button type="button" role="tab" aria-selected={viewMode === 'group'} className={viewMode === 'group' ? 'on' : ''} onClick={() => setViewMode('group')}>按分组</button>
          <button type="button" role="tab" aria-selected={viewMode === 'location'} className={viewMode === 'location' ? 'on' : ''} onClick={() => setViewMode('location')}>按位置</button>
        </div>
      </div>
      {lib && (
        <div className="lib-filter-bar">
          {viewMode === 'group' && (
            <div className="lib-grp-pills">
              <button type="button" className={`lib-pill ${groupFilter === ALL_DEF_GROUPS ? 'on' : ''}`}
                onClick={() => setGroupFilter(ALL_DEF_GROUPS)}>全部 ({unifiedRows.length})</button>
              {allGroupedSections.map(sec => (
                <button key={sec.group || '__ungrouped__'} type="button"
                  className={`lib-pill ${groupFilter === sec.group ? 'on' : ''}`}
                  onClick={() => setGroupFilter(sec.group)}>
                  {sec.label} ({sec.items.length})
                </button>
              ))}
            </div>
          )}
          <div className="lib-search-box">
            <input value={search} placeholder="搜索名称、分组、专长或模型…" onChange={e => setSearch(e.target.value)} />
            {search && <button type="button" className="link-btn" onClick={() => setSearch('')}>清空</button>}
          </div>
        </div>
      )}
      {remoteUnpaired && (
        <div className="warn-box">
          当前连接到远程服务器且尚未配对这台电脑。请先在「我的电脑」连上本机节点，再新建、编辑或导入个人角色（你的角色文件只存在自己电脑上，不会上传到远程服务器）。
        </div>
      )}
      {lib?.nodeOffline && (
        <div className="warn-box">
          你的电脑「{lib.nodeOffline.nodeName}」当前不在线。连上桌面客户端后即可查看和编辑存在你本机硬盘的角色，当前仅展示内置默认角色。
        </div>
      )}
      {panel === 'new' && effectiveLib && writableLocations.length > 0 && (
        <NewPanel
          key={newPanelNonce}
          lib={effectiveLib}
          groupChoices={groupChoices}
          initialGroup={newInitGroup}
          onPick={t => { setPanel(null); setEdit(t); }}
        />
      )}
      {panel === 'import' && effectiveLib && writableLocations.length > 0 && <ImportPanel lib={effectiveLib} groupId={groupId} onDone={l => { setLib(l); setPanel(null); }} />}
      {panel === 'claude' && effectiveLib && writableLocations.length > 0 && <ClaudePanel lib={effectiveLib} groupId={groupId} onDone={l => { setLib(l); setPanel(null); }} />}
      {notice && <div className="warn-box">{notice}</div>}
      {error && <div className="error">{error}</div>}
      {!lib ? <div className="muted small">读取中…</div> : viewMode === 'group' ? (
        <>
          {!visibleGroupSections.length && (
            <div className="muted small" style={{ padding: '14px 0' }}>
              {q ? `没有匹配「${search.trim()}」的角色。` : '当前分组下还没有角色。'}
            </div>
          )}
          {visibleGroupSections.map(sec => {
            const fullItems = allSectionByGroup.get(sec.group)?.items ?? sec.items;
            const partialSearch = sec.items.length < fullItems.length;
            const isRenaming = renamingGroup === sec.group;
            const canRenameSec = sec.group !== '' && fullItems.some(r => !!saveWhereFor(r.base, r.loc, r.builtinOverride) && roleFileProblems(r.shown).length === 0);
            return (
              <section key={sec.group || '__ungrouped__'} className="lib-sec">
                <h4 className="lib-sec-head">
                  {isRenaming ? (
                    <span className="lib-inline-edit">
                      <input
                        autoFocus
                        value={renameDraft}
                        maxLength={DEF_GROUP_MAX}
                        placeholder={partialSearch ? `将重命名整组全部 ${fullItems.length} 个角色（留空移入未分组）` : '新分组名（留空移入未分组）'}
                        onChange={e => setRenameDraft(e.target.value)}
                        onKeyDown={e => {
                          if (isIme(e)) return;
                          if (e.key === 'Enter') void renameGroup(sec.group, renameDraft, fullItems);
                          else if (e.key === 'Escape') { setRenamingGroup(null); setRenameDraft(''); }
                        }}
                      />
                      <button type="button" className="btn primary sm" disabled={groupBusy} onClick={() => void renameGroup(sec.group, renameDraft, fullItems)}>保存</button>
                      <button type="button" className="btn ghost sm" onClick={() => { setRenamingGroup(null); setRenameDraft(''); }}>取消</button>
                    </span>
                  ) : (
                    <>
                      <span>{sec.label}</span>
                      <span className="tag" title={partialSearch ? `当前搜索命中 ${sec.items.length} / 整组共 ${fullItems.length} 个角色` : undefined}>
                        {partialSearch ? `${sec.items.length} / ${fullItems.length}` : sec.items.length}
                      </span>
                      <span className="grow" />
                      {canRenameSec && (
                        <button type="button" className="link-btn" disabled={groupBusy}
                          title={partialSearch ? `重命名「${sec.label}」整组全部 ${fullItems.length} 个角色` : undefined}
                          onClick={() => { setRenamingGroup(sec.group); setRenameDraft(sec.group); }}>
                          {partialSearch ? '重命名整组' : '重命名'}
                        </button>
                      )}
                      {writableLocations.length > 0 && (
                        <button type="button" className="link-btn" onClick={() => openNewInGroup(sec.group)}>＋ 在此分组新建</button>
                      )}
                    </>
                  )}
                </h4>
                {sec.items.map(r => card(r.base, r.loc, r.builtinOverride, { showScopeTag: true }))}
              </section>
            );
          })}
          {shadowedCount > 0 && (
            <div className="muted small" style={{ marginTop: 6 }}>
              另有 {shadowedCount} 个被更高优先级同名文件覆盖的定义，切到「按位置」可查看全部磁盘文件。
            </div>
          )}
        </>
      ) : (
        <>
          {groups.map(({ loc, defs }) => (
            <section key={locKey(loc)} className="lib-sec">
              <h4>{locLabel(loc)} <small title={loc.path}>{loc.path}</small></h4>
              {!defs.length && <div className="muted small">{q ? '该位置没有匹配的角色。' : '这里还没有自定义角色。'}</div>}
              {defs.map(d => card(d, loc, undefined, { showGroupTag: true }))}
            </section>
          ))}
          {visibleBuiltins.length > 0 && (
            <section className="lib-sec">
              <h4>内置角色 <small>可直接点击「编辑」或切分组修改（自动保存到你自己的位置，仅对你生效，随时可恢复默认）</small></h4>
              {visibleBuiltins.map(d => card(d, null, overrideForBuiltin(d.id), { showGroupTag: true }))}
            </section>
          )}
        </>
      )}
      {lib && (
        <section className="lib-sec">
          <h4>技能 <small>每个技能是一个含 SKILL.md 的文件夹，放在上面任一位置的 skills/ 下</small></h4>
          {!lib.skills.length && <div className="muted small">还没有技能。把技能文件夹放进例如 {lib.locations.at(-1)?.path ?? '~/.agentchat'}\skills\，或通过导入 .zip 添加。</div>}
          <div className="skill-list">
            {lib.skills.map(s => (
              <div key={`${s.scope}:${s.nodeId ?? ''}:${s.name}:${s.dir}`} className={`skill ${s.shadowedBy ? 'shadowed' : ''}`} title={s.dir || (s.nodeId ? '节点本机技能' : '')}>
                <b>{s.name}</b><span className="tag">{SCOPE_LABEL[s.scope]}</span><small>{s.description || '（没有说明）'}</small>
                {s.problems.map(p => <div key={p} className="c-err small">✖ {p}</div>)}
              </div>
            ))}
          </div>
        </section>
      )}
      <div className="modal-foot"><button className="btn primary" onClick={onClose}>完成</button></div>
    </Modal>
  );
}

function LocationSelect({ lib, value, onChange }: { lib: DefLibrary; value: number; onChange: (i: number) => void }) {
  return (
    <select value={value} onChange={e => onChange(Number(e.target.value))}>
      {lib.locations.map((l, i) => <option key={locKey(l)} value={i}>{locLabel(l)} — {l.path}</option>)}
    </select>
  );
}

function NewPanel({ lib, groupChoices, initialGroup, onPick }: { lib: DefLibrary; groupChoices: string[]; initialGroup?: string; onPick: (t: EditTarget) => void }) {
  const defaultLoc = Math.max(0, lib.locations.findIndex(l => l.scope === 'personal'));
  const [loc, setLoc] = useState(defaultLoc);
  const [grpMode, setGrpMode] = useState<'auto' | 'ungrouped' | 'named'>(
    initialGroup === undefined ? 'auto' : initialGroup === '' ? 'ungrouped' : 'named',
  );
  const [grp, setGrp] = useState(initialGroup ?? '');
  const where = whereOf(lib.locations[loc]!);
  const resolvedBlankGroup = grpMode === 'named' ? normalizeDefGroup(grp) : '';
  const blank: AgentDefFields = { name: '', group: resolvedBlankGroup, description: '', models: [], tier: 'strong', effort: '', skills: [], access: 'write', avatar: '' };
  const pickTpl = (t: (typeof TEMPLATES)[number]) => onPick({
    where,
    id: t.id,
    isNew: true,
    fields: {
      ...t.fields,
      group: grpMode === 'named' ? normalizeDefGroup(grp) : grpMode === 'ungrouped' ? '' : (t.fields.group ?? ''),
    },
    instructions: t.instructions,
  });
  return (
    <div className="lib-panel">
      <label className="row"><span>存放位置</span><LocationSelect lib={lib} value={loc} onChange={setLoc} /></label>
      <div className="row lib-grp-row">
        <span>归属分组</span>
        <input
          className="lib-grp-in"
          value={grp}
          maxLength={DEF_GROUP_MAX}
          placeholder={grpMode === 'ungrouped' ? `已指定为「${UNGROUPED_DEF_LABEL}」` : '留空按模板默认（空白角色为未分组）'}
          onChange={e => {
            const v = e.target.value;
            setGrp(v);
            setGrpMode(v.trim() ? 'named' : 'auto');
          }}
        />
        <div className="lib-grp-chips">
          {groupChoices.map(gName => (
            <button key={gName} type="button" className={`lib-pill sm ${grpMode === 'named' && grp.trim() === gName ? 'on' : ''}`}
              onClick={() => { setGrp(gName); setGrpMode('named'); }}>{gName}</button>
          ))}
          <button type="button" className={`lib-pill sm ${grpMode === 'ungrouped' ? 'on' : ''}`}
            onClick={() => { setGrp(''); setGrpMode('ungrouped'); }}>{UNGROUPED_DEF_LABEL}</button>
          {grpMode !== 'auto' && (
            <button type="button" className="lib-pill sm" onClick={() => { setGrp(''); setGrpMode('auto'); }}>按模板默认</button>
          )}
        </div>
      </div>
      <div className="tpl-list">
        <button className="btn ghost sm" onClick={() => onPick({ where, id: '', isNew: true, fields: blank, instructions: '' })}>空白</button>
        {TEMPLATES.map(t => <button key={t.key} className="btn ghost sm" onClick={() => pickTpl(t)}><Avatar m={{ name: t.key, avatar: t.fields.avatar }} size="xs" /><span>{t.key}</span></button>)}
      </div>
    </div>
  );
}

function ImportPanel({ lib, groupId, onDone }: { lib: DefLibrary; groupId?: string; onDone: (l: DefLibrary) => void }) {
  const [loc, setLoc] = useState(Math.max(0, lib.locations.findIndex(l => l.scope === 'personal')));
  const [files, setFiles] = useState<{ name: string; data: string }[]>([]);
  const [paste, setPaste] = useState('');
  const [plan, setPlan] = useState<{ kind: string; id: string; action: string; notes: string[] }[] | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const all = () => [...files, ...(paste.trim() ? [{ name: `${(paste.match(/^name:\s*(.+)$/m)?.[1] ?? 'pasted').trim()}.md`, data: btoa(unescape(encodeURIComponent(paste))) }] : [])];
  const body = (dryRun: boolean) => ({ to: whereOf(lib.locations[loc]!), groupId, files: all(), overwrite, dryRun });
  const preview = useSubmit(async () => setPlan((await api<{ items: NonNullable<typeof plan> }>('POST', '/api/defs/import', body(true))).items));
  const go = useSubmit(async () => onDone((await api<{ library: DefLibrary }>('POST', '/api/defs/import', body(false))).library));
  return (
    <div className="lib-panel">
      <label className="row">导入到 <LocationSelect lib={lib} value={loc} onChange={i => { setLoc(i); setPlan(null); }} /></label>
      <label className="row">文件（.md 或 .zip）<input type="file" multiple accept=".md,.zip" onChange={async e => {
        setPlan(null);
        setFiles(await Promise.all([...(e.target.files ?? [])].map(async f => ({ name: f.name, data: await toBase64(f) }))));
      }} /></label>
      <textarea className="paste" rows={4} placeholder="或者粘贴一个定义文件的内容（--- 开头的设置 + 正文指令）" value={paste} onChange={e => { setPaste(e.target.value); setPlan(null); }} />
      <label className="row small"><input type="checkbox" checked={overwrite} onChange={e => { setOverwrite(e.target.checked); setPlan(null); }} /> 覆盖同名文件</label>
      {plan && (
        <ul className="plan">
          {plan.map(i => <li key={i.kind + i.id}><b>{i.kind === 'agent' ? 'AI 成员' : '技能'} {i.id}</b> · {{ create: '新建', overwrite: '覆盖', skip: '跳过（已存在）' }[i.action]}{i.notes.length > 0 && <small> — {i.notes.join('；')}</small>}</li>)}
        </ul>
      )}
      {(preview.error || go.error) && <div className="error">{preview.error || go.error}</div>}
      <div className="row">
        <button className="btn ghost sm" disabled={!all().length || preview.busy} onClick={preview.run}>预览</button>
        <button className="btn primary sm" disabled={!plan || !plan.some(i => i.action !== 'skip') || go.busy} onClick={go.run}>导入</button>
      </div>
    </div>
  );
}

function ClaudePanel({ lib, groupId, onDone }: { lib: DefLibrary; groupId?: string; onDone: (l: DefLibrary) => void }) {
  const [list, setList] = useState<{ source: string; id: string; content: string; notes: string[]; def: AgentDefInfo }[] | null>(null);
  const [scanErr, setScanErr] = useState('');
  const [sel, setSel] = useState<string[]>([]);
  const [loc, setLoc] = useState(Math.max(0, lib.locations.findIndex(l => l.scope === 'personal')));
  useEffect(() => {
    setScanErr('');
    const req = desktop?.local
      ? desktop.local.claudeSubagents()
      : api<{ candidates: NonNullable<typeof list> }>('GET', `/api/defs/claude?${qs({ groupId })}`);
    req.then(r => setList(r.candidates)).catch(e => { setScanErr((e as Error).message); setList([]); });
  }, [groupId]);
  const go = useSubmit(async () => {
    const files = (list ?? []).filter(c => sel.includes(c.source)).map(c => ({ name: `${c.id}.md`, data: btoa(unescape(encodeURIComponent(c.content))) }));
    onDone((await api<{ library: DefLibrary }>('POST', '/api/defs/import', { to: whereOf(lib.locations[loc]!), groupId, files })).library);
  });
  return (
    <div className="lib-panel">
      {scanErr ? <div className="error">{scanErr}</div>
        : !list ? <div className="muted small">查找本机的 Claude Code subagent（~/.claude/agents 和各工作目录的 .claude/agents）…</div>
        : !list.length ? <div className="muted small">没有找到 Claude Code subagent 文件。</div> : (
          <>
            {list.map(c => (
              <label key={c.source} className="row claude-item">
                <input type="checkbox" checked={sel.includes(c.source)} onChange={e => setSel(e.target.checked ? [...sel, c.source] : sel.filter(x => x !== c.source))} />
                <span><b>{c.def.name}</b> → {c.def.model ?? (c.def.tier ? `自动（${CAPABILITY_LABEL[c.def.tier]}）` : c.def.models.join('/'))}{c.def.access === 'read' ? ' · 只读' : ''}<small> {c.source}{c.notes.length ? ` — ${c.notes.join('；')}` : ''}</small></span>
              </label>
            ))}
            <label className="row">导入到 <LocationSelect lib={lib} value={loc} onChange={setLoc} /></label>
            {go.error && <div className="error">{go.error}</div>}
            <button className="btn primary sm" disabled={!sel.length || go.busy} onClick={go.run}>导入 {sel.length || ''} 个</button>
          </>
        )}
    </div>
  );
}

function DefEditor({ groupId, nodeId, lib, target, onClose, onSaved }: {
  groupId?: string; nodeId?: string; lib: DefLibrary | null; target: EditTarget; onClose: () => void; onSaved: (l: DefLibrary) => void;
}) {
  const catalog = useStore(s => s.catalog);
  const isPersonal = target.where.scope === 'personal';
  const nodes = useStore(s => s.nodes);
  const nodeCatalogs = useStore(s => s.nodeCatalogs);
  const isOwner = useStore(s => s.me?.role === 'owner');
  useEffect(() => {
    if (!isPersonal) return;
    api<{ nodes: { id: string; online: boolean }[] }>('GET', '/api/nodes')
      .then(({ nodes }) => { for (const n of nodes) if (n.online) void actions.loadNodeCatalog(n.id); })
      .catch(() => {});
  }, [isPersonal]);

  const targetNodeId = target.where.nodeId ?? nodeId;
  const targetCatalog = useMemo(() => {
    if (isPersonal && targetNodeId && nodeCatalogs[targetNodeId]) return nodeCatalogs[targetNodeId]!;
    if (isPersonal) {
      const firstOnline = nodes.find(n => n.online && nodeCatalogs[n.id]);
      if (firstOnline) return nodeCatalogs[firstOnline.id]!;
    }
    return isOwner ? catalog : { models: [], runtimes: [] };
  }, [isPersonal, targetNodeId, isOwner, catalog, nodes, nodeCatalogs]);

  const availModels = useMemo(
    () => targetCatalog.models.filter(m => targetCatalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false),
    [targetCatalog],
  );

  const existing = lib?.agents.find(a => a.id === target.id && a.scope === target.where.scope && (a.scope !== 'project' || a.dir === target.where.dir));
  const [id, setId] = useState(target.id);
  const [f, setF] = useState<AgentDefFields>(target.fields ?? (existing
    ? fieldsOfDef(existing)
    : { name: '', description: '', models: [], tier: 'strong', effort: '', skills: [], access: 'write', avatar: '' }));
  const [instructions, setInstructions] = useState(target.instructions ?? existing?.instructions ?? '');
  const [raw, setRaw] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);
  const set = (p: Partial<AgentDefFields>) => setF({ ...f, ...p });

  const resolvedModel = useMemo(
    () => pickModelForDef(
      targetCatalog.models,
      m => targetCatalog.runtimes.find(r => r.runtime === m.runtime)?.available !== false,
      f.models.filter(Boolean),
      f.tier,
    ),
    [targetCatalog, f.models, f.tier],
  );
  const primary = targetCatalog.models.find(m => m.id === f.models[0]) ?? resolvedModel ?? undefined;
  const fallback = f.models[1] ?? '';

  const [fresh, setFresh] = useState<DefLibrary | null>(lib);
  useEffect(() => { api<DefLibrary>('GET', `/api/defs?${qs({ groupId, nodeId: targetNodeId ?? undefined })}`).then(setFresh).catch(() => {}); }, [groupId, targetNodeId]);
  const skillNames = useMemo(() => [...new Set((fresh?.skills ?? []).filter(s => !s.shadowedBy && !s.problems.length).map(s => s.name))], [fresh]);
  const groupSuggestions = useMemo(() => collectDefGroups((fresh ?? lib)?.agents.filter(a => !a.shadowedBy) ?? []), [fresh, lib]);

  const save = useSubmit(async () => {
    if (!id.trim()) throw new Error('请填写文件名');
    const cleanModels = f.models.filter(Boolean);
    const body = raw !== null
      ? { where: target.where, groupId, id: id.trim(), create: target.isNew, content: raw }
      : {
          where: target.where, groupId, id: id.trim(), create: target.isNew,
          fields: { ...f, group: normalizeDefGroup(f.group), models: cleanModels, tier: cleanModels.length ? undefined : (f.tier ?? 'strong') },
          instructions,
        };
    onSaved(await api<DefLibrary>('PUT', '/api/defs/file', body));
  });
  const showRaw = async () => {
    if (raw !== null) { setRaw(null); return; }
    if (target.isNew) {
      const gLine = normalizeDefGroup(f.group) ? `group: ${normalizeDefGroup(f.group)}\n` : '';
      const mLine = f.models[0] ? `model: ${f.models[0]}\n` : `tier: ${f.tier ?? 'strong'}\n`;
      setRaw(`---\nname: ${f.name}\n${gLine}description: ${f.description}\n${mLine}${f.effort ? `effort: ${f.effort}\n` : ''}---\n\n${instructions}\n`);
      return;
    }
    const readFrom = target.editingBuiltin ? { scope: 'builtin' as const } : target.where;
    setRaw((await api<{ content: string }>('GET', `/api/defs/file?${qs({ ...readFrom, id: target.id, groupId })}`)).content);
  };
  const loc = lib?.locations.find(l => l.scope === target.where.scope && (l.scope !== 'project' || l.dir === target.where.dir));
  const modelList = availModels.length ? availModels : targetCatalog.models;

  return (
    <Modal
      title={target.isNew ? '新建 AI 成员' : target.editingBuiltin ? `自定义内置角色 · ${f.name || target.id}` : `编辑 ${existing?.name ?? target.id}`}
      sub={`${loc ? locLabel(loc) : SCOPE_LABEL[target.where.scope]} · ${loc?.path ?? ''}\\agents\\${id || '<文件名>'}.md`}
      onClose={onClose}
      wide
    >
      <div className="lib-bar"><button className="btn ghost sm" onClick={showRaw}>{raw === null ? '编辑原文' : '回到表单'}</button></div>
      {raw !== null ? (
        <textarea className="raw" rows={22} value={raw} onChange={e => setRaw(e.target.value)} spellCheck={false} />
      ) : (
        <div className="def-form">
          <div className="wide def-head">
            <label>文件名{target.isNew ? <input value={id} onChange={e => setId(e.target.value)} placeholder="例如 backend（字母、数字、中文、- _ .）" /> : <input value={id} disabled />}</label>
            <label>名字（群里显示的成员名）<input value={f.name} onChange={e => set({ name: e.target.value })} placeholder="例如 后端开发" /></label>
            <div className="narrow av-field"><span>头像</span>
              <button type="button" className="av-change" title={picking ? '收起头像库' : '从头像库里选，或写 emoji'} onClick={() => setPicking(!picking)}>
                <Avatar m={{ name: f.name || id || '?', avatar: f.avatar }} />{picking ? '收起' : '更换'}
              </button>
            </div>
          </div>
          {picking && <div className="wide"><AvatarPicker value={f.avatar} name={f.name || id} onChange={v => set({ avatar: v })} /></div>}
          <label className="wide">说明（群主据此分派）<input value={f.description} onChange={e => set({ description: e.target.value })} placeholder="一句话专长" /></label>
          <div className="wide def-grp-field">
            <label>分组（用于成员库归类与按组挑选）
              <input value={f.group ?? ''} maxLength={DEF_GROUP_MAX} onChange={e => set({ group: e.target.value })} placeholder="例如 通用、游戏开发、产品设计（留空为未分组）" />
            </label>
            <div className="lib-grp-chips">
              {groupSuggestions.map(gName => (
                <button key={gName} type="button" className={`lib-pill sm ${(f.group ?? '').trim() === gName ? 'on' : ''}`}
                  onClick={() => set({ group: gName })}>{gName}</button>
              ))}
              <button type="button" className={`lib-pill sm ${!(f.group ?? '').trim() ? 'on' : ''}`}
                onClick={() => set({ group: '' })}>{UNGROUPED_DEF_LABEL}</button>
            </div>
          </div>
          <label>
            模型（留空则按档位自动匹配）
            <select
              value={f.models[0] ?? ''}
              onChange={e => {
                const v = e.target.value;
                set({
                  models: v ? [v, ...(fallback && fallback !== v ? [fallback] : [])] : [],
                  tier: v ? undefined : (f.tier ?? 'strong'),
                  effort: '',
                });
              }}
            >
              <option value="">自动（按能力档位匹配{resolvedModel && !f.models[0] ? ` · 当前：${resolvedModel.id}` : ''}）</option>
              {modelList.map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
              {f.models[0] && !modelList.some(m => m.id === f.models[0]) && <option value={f.models[0]}>{f.models[0]}（当前未检测到）</option>}
            </select>
          </label>
          {f.models[0] ? (
            <label>
              备用模型（主模型不可用时）
              <select value={fallback} onChange={e => set({ models: [f.models[0]!, ...(e.target.value ? [e.target.value] : [])] })}>
                <option value="">无</option>
                {modelList.filter(m => m.id !== f.models[0]).map(m => <option key={m.id} value={m.id}>{m.id}（{m.client}）</option>)}
                {fallback && !modelList.some(m => m.id === fallback) && <option value={fallback}>{fallback}</option>}
              </select>
            </label>
          ) : (
            <label>
              能力档位（自动选模型时参考）
              <select value={f.tier ?? 'strong'} onChange={e => set({ tier: e.target.value as Capability })}>
                {TIERS.map(t => <option key={t} value={t}>能力{CAPABILITY_LABEL[t]}</option>)}
              </select>
            </label>
          )}
          <label>effort<select value={f.effort} disabled={!primary?.efforts.length} onChange={e => set({ effort: e.target.value })}>
            <option value="">{primary?.efforts.length ? `默认（${primary.defaultEffort}）` : '这个模型不能设置'}</option>
            {primary?.efforts.map(e => <option key={e}>{e}</option>)}
          </select></label>
          <label>访问<select value={f.access} onChange={e => set({ access: e.target.value as AgentDefFields['access'] })}>
            <option value="write">可写：可以改代码</option><option value="read">只读：审查、方案、分析</option>
          </select></label>
          <div className="wide skills-pick">技能
            {!skillNames.length && <span className="muted small">（还没有技能）</span>}
            {skillNames.map(n => (
              <label key={n} className="chip"><input type="checkbox" checked={f.skills.includes(n)} onChange={e => set({ skills: e.target.checked ? [...f.skills, n] : f.skills.filter(x => x !== n) })} />{n}</label>
            ))}
            {f.skills.filter(n => !skillNames.includes(n)).map(n => <span key={n} className="chip missing" title="找不到这个技能">{n} ✖</span>)}
          </div>
          <label className="wide">指令（只对这个成员生效，类似 CLAUDE.md / AGENTS.md）
            <textarea rows={12} value={instructions} onChange={e => setInstructions(e.target.value)} placeholder="你是……；工作方式……；代码风格……" />
          </label>
        </div>
      )}
      {save.error && <div className="error">{save.error}</div>}
      <div className="modal-foot"><button className="btn ghost" onClick={onClose}>取消</button>
        <button className="btn primary" disabled={save.busy} onClick={save.run}>保存</button></div>
    </Modal>
  );
}
