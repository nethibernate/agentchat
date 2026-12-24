import {
  isReservedName, NAME_RULE, PERMISSION_TIERS,
  type AgentDefInfo, type DirAccess, type DirMode, type MemberDirPlan, type NodeInfo, type PermissionTier,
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

export interface PendingHumanDraft {
  userId: string;
  accountName: string;
  name: string;               // editable per-group display name (defaults to accountName)
  baseDescription: string;    // account-level default description
  description: string;        // editable per-group description (pre-filled with baseDescription)
}

export interface PendingAgentDraft {
  uid: string;
  kind: 'role' | 'model';
  sourceId: string;           // def.id or model.id
  nodeId: string | null;      // pinned computer when added (null = Hub local)
  name: string;               // display name in group
  baseName: string;           // role.name or model.id
  baseDescription: string;    // role.description or '' for bare model
  description: string;        // per-group specialty description (pre-filled with baseDescription)
  avatar: string;             // role.avatar or ''
  access: 'read' | 'write';   // role.access or 'write'
  defModel: string;           // role's available auto-recommended model id ('' when unavailable)
  defModelWanted?: string;    // role's configured model name(s) for display when unavailable
  defModelProblem?: string;   // reason why default model is unavailable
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

// Structural problems in the .md file itself (bad YAML, missing frontmatter, invalid name).
// Roles with structural problems cannot be added; roles with only a missing/unavailable
// default model CAN be added and reassigned to an available model in the right pane.
export function roleFileProblems(d: Pick<AgentDefInfo, 'problems' | 'fileProblems' | 'modelProblem' | 'model'>): string[] {
  if (d.fileProblems !== undefined) return d.fileProblems;
  if (d.modelProblem) return d.problems.filter(p => p !== d.modelProblem);
  return d.model ? d.problems : [];
}

// Whether a role's default model is missing or unavailable on the target computer.
export function roleModelIssue(
  d: Pick<AgentDefInfo, 'models' | 'model' | 'modelProblem'>,
  availableModelIds?: ReadonlySet<string>,
): string | null {
  if (d.modelProblem) return d.modelProblem;
  if (!d.model) {
    return d.models.length
      ? `默认模型「${d.models.join('、')}」在当前电脑不可用，请重新选择`
      : '当前电脑没有可用的默认模型，请手动选择';
  }
  if (availableModelIds && !availableModelIds.has(d.model)) {
    return `默认模型「${d.model}」在当前电脑不可用，请重新选择`;
  }
  return null;
}

export const cleanOneLineDesc = (s: string) => s.replace(/[\r\n\t]+/g, ' ').replace(/ {2,}/g, ' ').trim();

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

export interface PendingAgentValidation {
  errors: string[];
  nodeError: string | null;
  modelError: string | null;
  nameError: string | null;
  descError: string | null;
}

export function validatePendingAgentDetailed(
  item: Pick<PendingAgentDraft, 'uid' | 'name' | 'nodeId'> & Partial<Pick<PendingAgentDraft, 'kind' | 'sourceId' | 'defModel' | 'defModelWanted' | 'defModelProblem' | 'modelId' | 'description'>>,
  opts: {
    existingMemberNames: ReadonlySet<string>;
    creatorName?: string;
    selectedHumanNames: ReadonlySet<string>;
    allItems: ReadonlyArray<Pick<PendingAgentDraft, 'uid' | 'name'>>;
    onlineNodeIds?: ReadonlySet<string>;
    nodeNameOf?: (nodeId: string) => string;
    availableModelIds?: ReadonlySet<string>;
  },
): PendingAgentValidation {
  let nodeError: string | null = null;
  if (item.nodeId && opts.onlineNodeIds && !opts.onlineNodeIds.has(item.nodeId)) {
    nodeError = `电脑「${opts.nodeNameOf?.(item.nodeId) ?? item.nodeId}」当前不在线`;
  }

  let modelError: string | null = null;
  if (item.kind !== undefined) {
    const effModel = item.kind === 'role'
      ? (item.modelId || item.defModel || '')
      : (item.modelId || item.sourceId || '');
    if (!effModel) {
      modelError = item.defModelProblem
        || (item.defModelWanted ? `默认模型「${item.defModelWanted}」不可用，请重新选择` : '默认模型不可用，请先选择一个可用模型');
    } else if (opts.availableModelIds && !opts.availableModelIds.has(effModel)) {
      modelError = item.kind === 'role' && !item.modelId
        ? `默认模型「${effModel}」在当前电脑不可用，请重新选择`
        : `模型「${effModel}」在当前电脑不可用，请重新选择`;
    }
  }

  let nameError: string | null = null;
  const nm = item.name.trim();
  if (!nm) {
    nameError = '显示名不能为空';
  } else if (!NAME_RULE.test(nm)) {
    nameError = '名称 1–32 个字符，不能包含空格或 @';
  } else if (isReservedName(nm)) {
    nameError = '「all」和「所有人」用于 @所有人，不能作为名字';
  } else if (opts.creatorName && nm === opts.creatorName) {
    nameError = `与你的本群昵称「${opts.creatorName}」重名`;
  } else if (opts.existingMemberNames.has(nm)) {
    nameError = `群里已经有叫「${nm}」的成员`;
  } else if (opts.selectedHumanNames.has(nm)) {
    nameError = `与待邀请同事「${nm}」重名`;
  } else if (opts.allItems.some(x => x.uid !== item.uid && x.name.trim() === nm)) {
    nameError = `待加入清单里已有同名「${nm}」`;
  }

  let descError: string | null = null;
  if ((item.description ?? '').trim().length > 500) {
    descError = '专长说明不能超过 500 字';
  }

  const errors = [nodeError, modelError, nameError, descError].filter((x): x is string => !!x);
  return { errors, nodeError, modelError, nameError, descError };
}

export function validatePendingHuman(
  human: Pick<PendingHumanDraft, 'userId' | 'name' | 'description'>,
  opts: {
    existingMemberNames: ReadonlySet<string>;
    creatorName?: string;
    allHumans: ReadonlyArray<Pick<PendingHumanDraft, 'userId' | 'name'>>;
    allItems: ReadonlyArray<Pick<PendingAgentDraft, 'uid' | 'name'>>;
  },
): string[] {
  const errs: string[] = [];
  const nm = human.name.trim();
  if (!nm) {
    errs.push('群内昵称不能为空');
  } else if (!NAME_RULE.test(nm)) {
    errs.push('名称 1–32 个字符，不能包含空格或 @');
  } else if (isReservedName(nm)) {
    errs.push('「all」和「所有人」用于 @所有人，不能作为名字');
  } else if (opts.creatorName && nm === opts.creatorName) {
    errs.push(`与你的本群昵称「${opts.creatorName}」重名`);
  } else if (opts.existingMemberNames.has(nm)) {
    errs.push(`群里已经有叫「${nm}」的成员`);
  } else if (opts.allHumans.some(x => x.userId !== human.userId && x.name.trim() === nm)) {
    errs.push(`待邀请同事里已有同名「${nm}」`);
  } else if (opts.allItems.some(x => x.name.trim() === nm)) {
    errs.push(`与待加入 AI「${nm}」重名`);
  }
  if (cleanOneLineDesc(human.description).length > 200) {
    errs.push('成员说明不能超过 200 字');
  }
  return errs;
}

export function validatePendingAgent(
  item: Pick<PendingAgentDraft, 'uid' | 'name' | 'nodeId'> & Partial<Pick<PendingAgentDraft, 'kind' | 'sourceId' | 'defModel' | 'defModelWanted' | 'defModelProblem' | 'modelId' | 'description'>>,
  opts: {
    existingMemberNames: ReadonlySet<string>;
    creatorName?: string;
    selectedHumanNames: ReadonlySet<string>;
    allItems: ReadonlyArray<Pick<PendingAgentDraft, 'uid' | 'name'>>;
    onlineNodeIds?: ReadonlySet<string>;
    nodeNameOf?: (nodeId: string) => string;
    availableModelIds?: ReadonlySet<string>;
  },
): string[] {
  return validatePendingAgentDetailed(item, opts).errors;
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

const serializeHumanDrafts = (humans: readonly PendingHumanDraft[]) =>
  humans.map(h => {
    const nm = h.name.trim();
    const desc = cleanOneLineDesc(h.description);
    const baseDesc = cleanOneLineDesc(h.baseDescription);
    const descPatch = baseDesc
      ? (desc !== baseDesc ? { description: desc } : {})
      : (desc ? { description: desc } : {});
    return {
      userId: h.userId,
      ...(nm && nm !== h.accountName ? { name: nm } : {}),
      ...descPatch,
    };
  });

const isHumanDraftList = (arr: readonly (string | PendingHumanDraft)[]): arr is readonly PendingHumanDraft[] =>
  arr.length > 0 && typeof arr[0] !== 'string';

export function buildMembersPayload(items: PendingAgentDraft[], users: string[] | PendingHumanDraft[]) {
  const agents = items.map(it => {
    const customName = it.name.trim();
    const trimmedDesc = cleanOneLineDesc(it.description ?? '');
    const baseDesc = cleanOneLineDesc(it.baseDescription ?? '');
    const descPatch = it.kind === 'role'
      ? (trimmedDesc !== baseDesc ? { description: trimmedDesc } : {})
      : (trimmedDesc ? { description: trimmedDesc } : {});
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
        ...descPatch,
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
      ...descPatch,
      ...(it.nodeId ? { nodeId: it.nodeId } : {}),
      ...(it.effort ? { effort: it.effort } : {}),
      ...(serializedDirs.length ? { dirs: serializedDirs } : {}),
      ...guardPatch,
    };
  });
  if (isHumanDraftList(users)) {
    return { userIds: [] as string[], humans: serializeHumanDrafts(users), agents };
  }
  return { userIds: users as string[], agents };
}

export function buildCreateGroupMembersPayload(
  items: PendingAgentDraft[],
  users: string[] | PendingHumanDraft[],
  ownerUid: string | null,
  creator?: { accountName: string; name: string; baseDescription: string; description: string },
) {
  const built = buildMembersPayload(items, users);
  const ownerIndex = ownerUid ? items.findIndex(it => it.uid === ownerUid) : -1;
  const creatorPatch: { creatorName?: string; creatorDescription?: string } = {};
  if (creator) {
    const cn = creator.name.trim();
    if (cn && cn !== creator.accountName) creatorPatch.creatorName = cn;
    const cd = cleanOneLineDesc(creator.description);
    const cb = cleanOneLineDesc(creator.baseDescription);
    if (cb ? cd !== cb : !!cd) creatorPatch.creatorDescription = cd;
  }
  return {
    ...(built.userIds.length ? { userIds: built.userIds } : {}),
    ...('humans' in built && built.humans?.length ? { humans: built.humans } : {}),
    ...(built.agents.length ? { agents: built.agents } : {}),
    ...(ownerIndex >= 0 ? { ownerIndex } : {}),
    ...creatorPatch,
  };
}
