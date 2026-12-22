import {
  isReservedName, NAME_RULE, PERMISSION_TIERS,
  type DirAccess, type DirMode, type MemberDirPlan, type NodeInfo, type PermissionTier,
} from '@agentchat/shared';

// Pure draft helpers for the split-workbench MembersModal ("Plan A"):
//   - Each pending AI card owns its own nodeId, dirs, model/effort, and guardrails.
//   - Switching target computers never wipes already-configured right-pane cards.
//   - Unedited guardrails are omitted from the submit payload so the server
//     authoritatively inherits computer defaults.

export interface DirDraft {
  path: string;
  mode: DirMode;
  access: DirAccess;
  branch?: string;
  sparse: string;
}

export interface GuardrailDraft {
  ceiling: PermissionTier | null;
  shareDiff: boolean;
  budget: string;
}

export interface PendingAgentDraft {
  uid: string;
  kind: 'role' | 'model';
  sourceId: string;           // def.id or model.id
  nodeId: string | null;      // pinned computer when added (null = Hub local)
  name: string;               // display name in group
  baseName: string;           // role.name or model.id
  avatar: string;             // role.avatar or ''
  access: 'read' | 'write';   // role.access or 'write'
  defModel: string;           // role's auto-recommended model id (display hint)
  defEffort: string;          // role's default effort (preserved when switching models if supported)
  modelId: string;            // '' for role auto-recommend, or explicit model id
  effort: string;             // optional effort override
  dirs: DirDraft[];
  guard: GuardrailDraft;
  guardDirty: boolean;
  showGuard: boolean;
  showManualDir: boolean;
  manualPath: string;
}

const normDir = (p: string) => {
  const t = p.trim();
  if (!t) return '';
  if (/^[\\/]+$/.test(t)) return '/';
  return t.replace(/[\\/]+$/, '').toLowerCase();
};

export const sameDirPath = (a: string, b: string) => normDir(a) === normDir(b);

export const toDirDrafts = (dirs: (Pick<MemberDirPlan, 'path' | 'mode' | 'access'> & Partial<Pick<MemberDirPlan, 'branch' | 'sparse'>>)[] = []): DirDraft[] =>
  dirs.map(d => ({
    path: d.path,
    mode: d.mode ?? 'direct',
    access: d.access ?? 'write',
    branch: d.branch ?? '',
    sparse: (d.sparse ?? []).join(', '),
  }));

export const serializeDirDrafts = (dirs: DirDraft[]) =>
  dirs.filter(d => d.path.trim()).map(d => {
    const isRead = d.access === 'read';
    const mode: DirMode = isRead ? 'direct' : d.mode;
    const branch = mode === 'branch' ? (d.branch ?? '').trim() : '';
    const sparse = mode === 'branch' ? d.sparse.split(/[,，、;；\n]+/).map(s => s.trim()).filter(Boolean) : [];
    return {
      path: d.path.trim(),
      access: d.access,
      mode,
      ...(branch ? { branch } : {}),
      ...(sparse.length ? { sparse } : {}),
    };
  });

export function defaultGuardrailForNode(node: Pick<NodeInfo, 'ceiling' | 'shareDiff' | 'groupBudgetUsd'> | undefined): GuardrailDraft {
  return node
    ? { ceiling: node.ceiling, shareDiff: node.shareDiff, budget: String(node.groupBudgetUsd) }
    : { ceiling: null, shareDiff: true, budget: '0' };
}

export function formatGuardSummary(
  item: Pick<PendingAgentDraft, 'nodeId' | 'guard' | 'guardDirty'>,
  node: Pick<NodeInfo, 'ceiling' | 'shareDiff' | 'groupBudgetUsd'> | undefined,
): string {
  const eff = item.guardDirty ? item.guard : defaultGuardrailForNode(node);
  const ceilLabel = eff.ceiling ? PERMISSION_TIERS[eff.ceiling].label : '随群设置';
  const numBudget = Math.max(0, Number(eff.budget) || 0);
  const prefix = item.guardDirty ? '已覆盖' : (item.nodeId ? '继承电脑默认' : '随群默认');
  return `${prefix}：${ceilLabel} · ${eff.shareDiff ? '传 diff' : '不传 diff'} · ${numBudget > 0 ? `$${numBudget}` : '不限额'}`;
}

export function suggestMemberName(base: string, meName: string, taken: ReadonlySet<string>): string {
  const cleanBase = base.trim().replace(/[\s@]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'AI';
  if (!taken.has(cleanBase) && !isReservedName(cleanBase)) return cleanBase;
  // Cap suffix length so `<base>-<me>` always fits within NAME_RULE's 32-char limit.
  const cleanMe = (meName.replace(/[\s@]+/g, '') || '2').slice(0, 12);
  const withMe = `${cleanBase.slice(0, Math.max(1, 32 - cleanMe.length - 1))}-${cleanMe}`;
  if (!taken.has(withMe) && !isReservedName(withMe)) return withMe;
  for (let i = 2; i < 100; i++) {
    const suf = `-${i}`;
    const cand = `${cleanBase.slice(0, 32 - suf.length)}${suf}`;
    if (!taken.has(cand) && !isReservedName(cand)) return cand;
  }
  return cleanBase;
}

export function validatePendingAgent(
  item: Pick<PendingAgentDraft, 'uid' | 'name' | 'nodeId'>,
  opts: {
    existingMemberNames: ReadonlySet<string>;
    selectedHumanNames: ReadonlySet<string>;
    allItems: ReadonlyArray<Pick<PendingAgentDraft, 'uid' | 'name'>>;
    onlineNodeIds?: ReadonlySet<string>;
    nodeNameOf?: (nodeId: string) => string;
  },
): string[] {
  const errs: string[] = [];
  if (item.nodeId && opts.onlineNodeIds && !opts.onlineNodeIds.has(item.nodeId)) {
    errs.push(`电脑「${opts.nodeNameOf?.(item.nodeId) ?? item.nodeId}」当前不在线`);
  }
  const nm = item.name.trim();
  if (!nm) {
    errs.push('显示名不能为空');
  } else if (!NAME_RULE.test(nm)) {
    errs.push('名称 1–32 个字符，不能包含空格或 @');
  } else if (isReservedName(nm)) {
    errs.push('「all」和「所有人」用于 @所有人，不能作为名字');
  } else if (opts.existingMemberNames.has(nm)) {
    errs.push(`群里已经有叫「${nm}」的成员`);
  } else if (opts.selectedHumanNames.has(nm)) {
    errs.push(`与待邀请同事「${nm}」重名`);
  } else if (opts.allItems.some(x => x.uid !== item.uid && x.name.trim() === nm)) {
    errs.push(`待加入清单里已有同名「${nm}」`);
  }
  return errs;
}

export function copyDirsForRole(dirs: DirDraft[], targetAccess: 'read' | 'write'): DirDraft[] {
  return dirs.filter(d => d.path.trim()).map(d => ({
    ...d,
    access: targetAccess === 'read' ? 'read' : d.access,
    mode: targetAccess === 'read' ? 'direct' : d.mode,
    branch: targetAccess === 'read' ? '' : (d.branch ?? ''),
    sparse: targetAccess === 'read' ? '' : d.sparse,
  }));
}

export function buildMembersPayload(items: PendingAgentDraft[], userIds: string[]) {
  return {
    userIds,
    agents: items.map(it => {
      const customName = it.name.trim();
      const serializedDirs = serializeDirDrafts(it.dirs);
      const guardPatch = it.guardDirty
        ? {
          ceiling: it.guard.ceiling,
          shareDiff: it.guard.shareDiff,
          groupBudgetUsd: Math.max(0, Number(it.guard.budget) || 0),
        }
        : {};
      if (it.kind === 'role') {
        return {
          def: it.sourceId,
          ...(customName ? { name: customName } : {}),
          ...(it.nodeId ? { nodeId: it.nodeId } : {}),
          ...(it.modelId ? { modelId: it.modelId } : {}),
          ...(it.effort ? { effort: it.effort } : {}),
          ...(serializedDirs.length ? { dirs: serializedDirs } : {}),
          ...guardPatch,
        };
      }
      return {
        id: it.modelId || it.sourceId,
        ...(customName ? { name: customName } : {}),
        ...(it.nodeId ? { nodeId: it.nodeId } : {}),
        ...(it.effort ? { effort: it.effort } : {}),
        ...(serializedDirs.length ? { dirs: serializedDirs } : {}),
        ...guardPatch,
      };
    }),
  };
}

export function buildCreateGroupMembersPayload(
  items: PendingAgentDraft[],
  userIds: string[],
  ownerUid: string | null,
) {
  const { agents } = buildMembersPayload(items, userIds);
  const ownerIndex = ownerUid ? items.findIndex(it => it.uid === ownerUid) : -1;
  return {
    ...(userIds.length ? { userIds } : {}),
    ...(agents.length ? { agents } : {}),
    ...(ownerIndex >= 0 ? { ownerIndex } : {}),
  };
}
