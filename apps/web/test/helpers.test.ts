import assert from 'node:assert/strict';
import test from 'node:test';
import { canManageGroup, isReservedName, memberDescription, mentionsAll, NAME_RULE, type Approval, type Group, type Message, type ToolCall } from '@agentchat/shared';

// Minimal browser globals so web modules can be imported cleanly under Node.
const g = globalThis as Record<string, unknown>;
if (!g.window) g.window = { dispatchEvent() {}, addEventListener() {}, removeEventListener() {} };
if (!g.localStorage) {
  const mem = new Map<string, string>();
  g.localStorage = {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); },
  };
}
if (!g.document) g.document = { visibilityState: 'visible' };

const { cleanDirectives, plainLine } = await import('../src/RichText.tsx');
const { parseDiff, quoteLines } = await import('../src/Diff.tsx');
const { fmtDuration, liveStep, stepKind, stepsSummary } = await import('../src/Process.tsx');
const { preview, sortGroups } = await import('../src/GroupList.tsx');
const {
  buildCreateGroupMembersPayload, buildMembersPayload, copyDirsForRole, defaultGuardrailForNode, formatGuardSummary,
  roleFileProblems, roleModelIssue, sameDirPath, serializeDirDrafts, suggestMemberName, validatePendingAgent,
  validatePendingAgentDetailed, validatePendingHuman,
} = await import('../src/member-draft.ts');
const { assignFolderColors, computeFolderCodes } = await import('../src/folder-ui.ts');

const mkGroup = (over: Partial<Group> = {}): Group => ({
  id: 'g1', folderId: null, collabFlow: false, featureBranch: '', name: '测试群', goal: '', phase: 0,
  createdBy: 'u1', ownerId: null, ownerBy: null, state: 'idle', unread: 0,
  permission: 'default', rules: [], budgetUsd: 20, spentUsd: 0, turnBudgetUsd: 0, rounds: 0, maxRounds: 20,
  ownerInvite: 'allow', ownerCreate: 'approve', listen: true,
  docs: [], worktrees: [], members: [], tasks: [], approvals: [], questions: [],
  decisions: [], queued: [], lastMessage: null, createdAt: 1, ...over,
});

const mkMsg = (over: Partial<Message> = {}): Message => ({
  id: 1, groupId: 'g1', senderId: 'm1', kind: 'text', body: '', mentions: [],
  status: 'done', meta: {}, createdAt: 1000, ...over,
});

test('RichText: cleanDirectives converts Codex citations and strips empty ones', () => {
  const md = [
    '见表格 :codex-file-citation{path="C:/work/data/表.xlsx" sheet="服务端" range="D23:J74"}',
    '及源码 ::codex-file-citation{file="src/app.ts" start="10" end="25"}',
    '忽略空指令 :codex-empty{}   ',
  ].join('\n');
  assert.equal(
    cleanDirectives(md),
    '见表格  `📎 表.xlsx · 服务端!D23:J74`\n及源码  `📎 app.ts · 10–25`\n忽略空指令',
  );
  // Backticks inside directive attributes must not break inline-code fencing.
  assert.equal(cleanDirectives(':codex-file-citation{path="a/b`c.ts" line="7"}'), ' `📎 bc.ts · 7`');
});

test('RichText: plainLine skips fences/rules/table separators and strips markdown markup', () => {
  const md = [
    '```ts',
    '---',
    '| --- | --- |',
    '## [实现方案](https://example.com) · **已完成** `ok`',
    '第二行',
  ].join('\n');
  assert.equal(plainLine(md), '实现方案 · 已完成 ok');
  assert.equal(plainLine('> - 列表内容'), '- 列表内容');
  assert.equal(plainLine('12. 编号条目'), '编号条目');
});

test('Diff: parseDiff tracks old/new line numbers and drops file headers', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 1111111..2222222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,4 @@ export function f() {',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    '\\ No newline at end of file',
  ].join('\n');
  const lines = parseDiff(diff);
  assert.deepEqual(lines, [
    { kind: 'hunk', text: '@@ -10,3 +10,4 @@ export function f() {' },
    { kind: 'ctx', text: 'const a = 1;', old: 10, new: 10 },
    { kind: 'del', text: 'const b = 2;', old: 11 },
    { kind: 'add', text: 'const b = 3;', new: 11 },
    { kind: 'add', text: 'const c = 4;', new: 12 },
    { kind: 'note', text: 'No newline at end of file' },
  ]);

  // Range quote handles reversed Shift+click selection (to < from).
  const quoted = quoteLines('src/a.ts', 'abcdef1234567890', lines, 4, 2);
  assert.equal(
    quoted,
    '`src/a.ts:11-12`（abcdef1）\n> - const b = 2;\n> + const b = 3;\n> + const c = 4;',
  );

  // Deleted-only lines cite old line numbers.
  const delOnly = quoteLines('src/a.ts', 'abcdef1234567890', lines, 2, 2);
  assert.equal(delOnly, '`src/a.ts` 旧版第 11 行（已删除）（abcdef1）\n> - const b = 2;');

  // Selecting only a hunk header produces nothing.
  assert.equal(quoteLines('src/a.ts', 'abcdef1', lines, 0, 0), '');
});

test('Process: stepKind, stepsSummary, liveStep, and fmtDuration', () => {
  assert.equal(stepKind('建任务'), 'group');
  assert.equal(stepKind('apply_patch'), 'edit');
  assert.equal(stepKind('PowerShell'), 'cmd');
  assert.equal(stepKind('Agent'), 'agent');
  assert.equal(stepKind('WebSearch'), 'read');
  assert.equal(stepKind('mcp__ide__read_file'), 'read');
  assert.equal(stepKind('mcp__ide__write_file'), 'other');

  const tools: ToolCall[] = [
    { id: '1', name: 'Read', summary: 'a.ts', status: 'ok' },
    { id: '2', name: 'Edit', summary: 'a.ts', status: 'ok' },
    { id: '3', name: 'Bash', summary: 'npm test', status: 'error' },
  ];
  assert.equal(stepsSummary(tools), '3 步 · 读 1 · 改 1 · 命令 1 · 1 失败');

  assert.equal(liveStep(mkMsg({ status: 'done' })), null);
  assert.equal(liveStep(mkMsg({ status: 'streaming' })), '思考中');
  assert.equal(liveStep(mkMsg({ status: 'streaming', meta: { tools } })), '思考中 · 已 3 步');
  assert.equal(
    liveStep(mkMsg({ status: 'streaming', meta: { tools: [...tools, { id: '4', name: 'Bash', summary: 'git status', status: 'running' }] } })),
    'Bash git status · 第 4 步',
  );
  const waiting: Approval = {
    id: 'ap1', memberId: 'm1', tool: 'Bash', detail: 'rm -rf dist\nsecond line',
    kind: 'command', reason: '删除目录', state: 'pending',
  };
  assert.equal(liveStep(mkMsg({ status: 'streaming', meta: { tools } }), waiting), '等待批准：Bash rm -rf dist');

  assert.equal(fmtDuration(450), '0.5s');
  assert.equal(fmtDuration(12_400), '12s');
  assert.equal(fmtDuration(125_000), '2m 5s');
});

test('GroupList: sortGroups prioritizes state buckets and preview cleans system notices', () => {
  const gIdle1 = mkGroup({ id: 'idle1', state: 'idle' });
  const gDone = mkGroup({ id: 'done', state: 'done' });
  const gRun = mkGroup({ id: 'run', state: 'running' });
  const gNeed = mkGroup({ id: 'need', state: 'need-user' });
  const gIdle2 = mkGroup({ id: 'idle2', state: 'idle' });
  assert.deepEqual(
    sortGroups([gIdle1, gDone, gRun, gNeed, gIdle2]).map(g => g.id),
    ['need', 'run', 'idle1', 'idle2', 'done'],
  );

  const g = mkGroup({
    members: [{ id: 'm1', kind: 'agent', userId: null, name: '小助', model: 'sonnet', runtime: 'claude-code', effort: null, def: null, context: null, state: 'idle', duty: '', avatar: '' }],
  });
  assert.equal(preview(g, null), '');
  assert.equal(preview(g, mkMsg({ kind: 'system', senderId: null, body: '🚀 alice 把本群分支推送到了 origin' })), 'alice 把本群分支推送到了 origin');
  assert.equal(preview(g, mkMsg({ senderId: 'm1', status: 'error', body: '超预算' })), '小助：出错 · 超预算');
  assert.equal(preview(g, mkMsg({ senderId: 'gone', body: 'hello' })), '已退出：hello');
});

test('shared helpers: canManageGroup, mentionsAll, and isReservedName', () => {
  const owner = { id: 'u1', role: 'owner' as const };
  const bob = { id: 'u2', role: 'member' as const };
  const carol = { id: 'u3', role: 'member' as const };

  assert.equal(canManageGroup({ createdBy: 'u1' }, bob), false);
  assert.equal(canManageGroup({ createdBy: 'u1' }, owner), true);
  assert.equal(canManageGroup({ createdBy: 'u2' }, bob), true);
  assert.equal(canManageGroup({ createdBy: 'u2' }, carol), false);
  assert.equal(canManageGroup({ createdBy: 'u2' }, owner), true);

  assert.equal(mentionsAll('@all 请看下'), true);
  assert.equal(mentionsAll('麻烦 @所有人 确认'), true);
  assert.equal(mentionsAll('@alice 你好'), false);
  assert.equal(mentionsAll('@all-hands 开会'), false);
  assert.equal(isReservedName('ALL'), true);
  assert.equal(isReservedName('所有人'), true);
  assert.equal(isReservedName('alice'), false);
});

test('member-draft: suggestMemberName, validatePendingAgent, copyDirsForRole, and per-AI buildMembersPayload', () => {
  // Name suggestions avoid existing members, reserved names, duplicate suffixes, and 32-char overflow.
  const taken = new Set(['alice', '服务器开发', '服务器开发-alice']);
  assert.equal(suggestMemberName('客户端开发', 'alice', taken), '客户端开发');
  assert.equal(suggestMemberName('服务器开发', 'alice', taken), '服务器开发-2');
  assert.equal(suggestMemberName('all', 'alice', new Set()), 'all-alice');
  assert.equal(suggestMemberName('my model @v2', 'alice', new Set()), 'my-model-v2');
  assert.equal(suggestMemberName(' @@@ ', 'alice', new Set()), 'AI');
  const longUser = 'a'.repeat(32);
  const longSuggested = suggestMemberName('服务器开发', longUser, new Set(['服务器开发']));
  assert.ok(longSuggested.length <= 32 && NAME_RULE.test(longSuggested), `must satisfy NAME_RULE: ${longSuggested}`);

  // Root-path normalization edge cases.
  assert.equal(sameDirPath('/', ''), false);
  assert.equal(sameDirPath('/', '///'), true);
  assert.equal(sameDirPath('D:\\', 'd:/'), true);
  assert.equal(sameDirPath('D:\\game\\', 'd:\\game'), true);

  // Validation catches offline node, empty, reserved, existing member, selected human, and duplicate cart names.
  const commonOpts = {
    existingMemberNames: new Set(['alice', 'Captain']),
    selectedHumanNames: new Set(['小王']),
    allItems: [
      { uid: '1', name: '服务端' },
      { uid: '2', name: '服务端' },
    ],
    onlineNodeIds: new Set(['node-online']),
    nodeNameOf: (id: string) => (id === 'node-off' ? '离线笔记本' : id),
  };
  assert.match(validatePendingAgent({ uid: 'x', name: '前端', nodeId: 'node-off' }, commonOpts)[0] ?? '', /离线笔记本.*不在线/);
  assert.match(validatePendingAgent({ uid: 'x', name: '', nodeId: null }, commonOpts)[0] ?? '', /不能为空/);
  assert.match(validatePendingAgent({ uid: 'x', name: 'bad name', nodeId: null }, commonOpts)[0] ?? '', /空格/);
  assert.match(validatePendingAgent({ uid: 'x', name: 'all', nodeId: null }, commonOpts)[0] ?? '', /@所有人/);
  assert.match(validatePendingAgent({ uid: 'x', name: 'Captain', nodeId: null }, commonOpts)[0] ?? '', /群里已经有/);
  assert.match(validatePendingAgent({ uid: 'x', name: '小王', nodeId: null }, commonOpts)[0] ?? '', /待邀请同事/);
  assert.match(validatePendingAgent({ uid: '1', name: '服务端', nodeId: null }, commonOpts)[0] ?? '', /待加入清单/);
  assert.deepEqual(validatePendingAgent({ uid: '3', name: '前端', nodeId: 'node-online' }, commonOpts), []);

  // copyDirsForRole clamps write/branch dirs to read-only direct when target role is read-only.
  const srcDirs = [
    { path: 'D:\\game\\server', access: 'write' as const, mode: 'branch' as const, branch: 'feat/a', sparse: 'src, proto' },
    { path: 'D:\\game\\client', access: 'read' as const, mode: 'direct' as const, branch: '', sparse: '' },
  ];
  assert.deepEqual(copyDirsForRole(srcDirs, 'read'), [
    { path: 'D:\\game\\server', access: 'read', mode: 'direct', branch: '', sparse: '' },
    { path: 'D:\\game\\client', access: 'read', mode: 'direct', branch: '', sparse: '' },
  ]);
  assert.deepEqual(serializeDirDrafts(srcDirs), [
    { path: 'D:\\game\\server', access: 'write', mode: 'branch', branch: 'feat/a', sparse: ['src', 'proto'] },
    { path: 'D:\\game\\client', access: 'read', mode: 'direct' },
  ]);

  // buildMembersPayload keeps per-AI nodeId & dirs independent, omits unedited guardrails & descriptions, and includes overridden ones.
  const laptop = { ceiling: 'default' as const, shareDiff: false, groupBudgetUsd: 5 };
  const payload = buildMembersPayload([
    {
      uid: 'a1', kind: 'role', sourceId: 'server', nodeId: null, name: '服务端', baseName: '服务器开发',
      baseDescription: '负责后端开发', description: '负责后端开发',
      avatar: '', access: 'write', defModel: 'claude-opus', defEffort: 'high', modelId: '', effort: '',
      dirs: [{ path: 'D:\\game\\server', access: 'write', mode: 'direct', branch: '', sparse: '' }],
      guard: defaultGuardrailForNode(undefined), guardDirty: false, showGuard: false, showManualDir: false, manualPath: '',
    },
    {
      uid: 'a2', kind: 'role', sourceId: 'client', nodeId: 'node-laptop', name: '客户端-alice', baseName: '客户端开发',
      baseDescription: '通用客户端开发', description: '负责拉取客户端仓库 git 与策划配置表',
      avatar: '', access: 'write', defModel: 'claude-sonnet', defEffort: 'medium', modelId: 'codex-5.3', effort: 'high',
      dirs: [{ path: 'E:\\work\\client', access: 'write', mode: 'branch', branch: 'feat/ui', sparse: 'Assets/Scripts' }],
      guard: { ceiling: 'full', shareDiff: true, budget: '8' }, guardDirty: true, showGuard: false, showManualDir: false, manualPath: '',
    },
    {
      uid: 'a3', kind: 'model', sourceId: 'claude-opus', nodeId: 'node-laptop', name: '架构师', baseName: 'claude-opus',
      baseDescription: '', description: '负责协议设计与联调把关',
      avatar: '', access: 'write', defModel: 'claude-opus', defEffort: '', modelId: 'claude-opus', effort: 'high',
      dirs: [],
      guard: defaultGuardrailForNode(laptop), guardDirty: false, showGuard: false, showManualDir: false, manualPath: '',
    },
  ], ['u-wang']);

  assert.deepEqual(payload.userIds, ['u-wang']);
  assert.equal(payload.agents.length, 3);
  // Item 1: Hub local, unedited guardrails & description omitted!
  assert.deepEqual(payload.agents[0], {
    def: 'server', name: '服务端',
    dirs: [{ path: 'D:\\game\\server', access: 'write', mode: 'direct' }],
  });
  // Item 2: Remote laptop, custom description + explicit model override + branch + sparse + overridden guardrails!
  assert.deepEqual(payload.agents[1], {
    def: 'client', name: '客户端-alice', description: '负责拉取客户端仓库 git 与策划配置表',
    nodeId: 'node-laptop', modelId: 'codex-5.3', effort: 'high',
    dirs: [{ path: 'E:\\work\\client', access: 'write', mode: 'branch', branch: 'feat/ui', sparse: ['Assets/Scripts'] }],
    ceiling: 'full', shareDiff: true, groupBudgetUsd: 8,
  });
  // Item 3: Bare model on remote laptop with custom name & description, unedited guardrails omitted!
  assert.deepEqual(payload.agents[2], {
    id: 'claude-opus', name: '架构师', description: '负责协议设计与联调把关', nodeId: 'node-laptop', effort: 'high',
  });
  assert.match(formatGuardSummary({ nodeId: 'node-laptop', guard: defaultGuardrailForNode(laptop), guardDirty: false }, laptop), /继承电脑默认：.*不传 diff.*\$5/);
  assert.match(formatGuardSummary({ nodeId: 'node-laptop', guard: { ceiling: 'full', shareDiff: true, budget: '8' }, guardDirty: true }, laptop), /已覆盖：.*传 diff.*\$8/);

  // buildCreateGroupMembersPayload omits empty arrays, maps ownerUid → ownerIndex (for roles & bare models), and ignores stale/null ownerUid.
  assert.deepEqual(buildCreateGroupMembersPayload([], [], null), {});
  const createItems = [
    {
      uid: 'c1', kind: 'role' as const, sourceId: 'captain', nodeId: null, name: '群主', baseName: '群主',
      baseDescription: '统筹推进', description: '统筹推进',
      avatar: '', access: 'write' as const, defModel: 'claude-opus', defEffort: 'high', modelId: '', effort: '',
      dirs: [{ path: 'D:\\game\\server', access: 'write' as const, mode: 'direct' as const, branch: '', sparse: '' }],
      guard: defaultGuardrailForNode(undefined), guardDirty: false, showGuard: false, showManualDir: false, manualPath: '',
    },
    {
      uid: 'c2', kind: 'model' as const, sourceId: 'claude-sonnet', nodeId: 'node-laptop', name: '主力', baseName: 'claude-sonnet',
      baseDescription: '', description: '',
      avatar: '', access: 'write' as const, defModel: 'claude-sonnet', defEffort: '', modelId: 'claude-sonnet', effort: 'medium',
      dirs: [],
      guard: defaultGuardrailForNode(laptop), guardDirty: false, showGuard: false, showManualDir: false, manualPath: '',
    },
  ];
  assert.deepEqual(buildCreateGroupMembersPayload(createItems, ['u-wang'], 'c2'), {
    userIds: ['u-wang'],
    agents: [
      { def: 'captain', name: '群主', dirs: [{ path: 'D:\\game\\server', access: 'write', mode: 'direct' }] },
      { id: 'claude-sonnet', name: '主力', nodeId: 'node-laptop', effort: 'medium' },
    ],
    ownerIndex: 1,
  });
  assert.deepEqual(buildCreateGroupMembersPayload(createItems, [], null), {
    agents: [
      { def: 'captain', name: '群主', dirs: [{ path: 'D:\\game\\server', access: 'write', mode: 'direct' }] },
      { id: 'claude-sonnet', name: '主力', nodeId: 'node-laptop', effort: 'medium' },
    ],
  });
  assert.equal('ownerIndex' in buildCreateGroupMembersPayload(createItems, [], 'missing-uid'), false);
});

test('member-draft: decoupled role model validation, file vs model problems, and memberDescription helper', () => {
  // Structural file problems stay blocked; model-only problems allow adding to cart & flagging red until reassigned.
  assert.deepEqual(
    roleFileProblems({ problems: ['缺少 frontmatter'], fileProblems: ['缺少 frontmatter'], modelProblem: null, model: null }),
    ['缺少 frontmatter'],
  );
  assert.deepEqual(
    roleFileProblems({ problems: ['gpt-missing 在这台电脑上不可用'], fileProblems: [], modelProblem: 'gpt-missing 在这台电脑上不可用', model: null }),
    [],
  );
  assert.match(
    roleModelIssue({ models: ['gpt-missing'], model: null, modelProblem: 'gpt-missing 在这台电脑上不可用' }) ?? '',
    /gpt-missing/,
  );
  // Even when server returned lenient personal model, catalog availability check catches missing model on target host.
  const avail = new Set(['claude-sonnet', 'codex-5.3']);
  assert.equal(roleModelIssue({ models: ['claude-sonnet'], model: 'claude-sonnet', modelProblem: null }, avail), null);
  assert.match(roleModelIssue({ models: ['node-only'], model: 'node-only', modelProblem: null }, avail) ?? '', /node-only.*不可用/);

  // Detailed validation flags missing model red (without blaming name), then clears once reassigned.
  const opts = {
    existingMemberNames: new Set(['alice']),
    selectedHumanNames: new Set<string>(),
    allItems: [{ uid: 'r1', name: '客户端Git专员' }],
    availableModelIds: avail,
  };
  const bad = validatePendingAgentDetailed(
    { uid: 'r1', kind: 'role', sourceId: 'git', nodeId: null, name: '客户端Git专员', defModel: '', defModelWanted: 'gpt-missing', defModelProblem: '写的模型都不认识：gpt-missing', modelId: '', description: '负责拉取客户端 git' },
    opts,
  );
  assert.ok(bad.modelError && /gpt-missing/.test(bad.modelError));
  assert.equal(bad.nameError, null);
  assert.equal(bad.descError, null);
  assert.equal(bad.errors.length, 1);

  const fixed = validatePendingAgentDetailed(
    { uid: 'r1', kind: 'role', sourceId: 'git', nodeId: null, name: '客户端Git专员', defModel: '', defModelWanted: 'gpt-missing', defModelProblem: '写的模型都不认识：gpt-missing', modelId: 'codex-5.3', description: '负责拉取客户端 git' },
    opts,
  );
  assert.deepEqual(fixed.errors, []);

  // Explicitly clearing a role's description sends empty string override; >500 chars fails validation.
  const clearPayload = buildMembersPayload([{
    uid: 'r1', kind: 'role', sourceId: 'git', nodeId: null, name: '客户端Git专员', baseName: 'Git专员',
    baseDescription: '通用 Git 操作', description: '', avatar: '', access: 'write',
    defModel: 'claude-sonnet', defEffort: '', modelId: 'codex-5.3', effort: '',
    dirs: [], guard: defaultGuardrailForNode(undefined), guardDirty: false, showGuard: false, showManualDir: false, manualPath: '',
  }], []);
  assert.equal((clearPayload.agents[0] as any).description, '');
  const overLen = validatePendingAgentDetailed(
    { uid: 'r1', kind: 'model', sourceId: 'codex-5.3', nodeId: null, name: '助手', modelId: 'codex-5.3', description: 'x'.repeat(501) },
    opts,
  );
  assert.match(overLen.descError ?? '', /500/);

  // Shared memberDescription helper: override wins over role default; explicit '' override hides role default; bare models work too.
  assert.equal(memberDescription({ description: null, def: { id: 'git', scope: 'builtin', modelId: 'm', description: '默认说明', access: 'write', avatar: '' } }), '默认说明');
  assert.equal(memberDescription({ description: '客户端专用', def: { id: 'git', scope: 'builtin', modelId: 'm', description: '默认说明', access: 'write', avatar: '' } }), '客户端专用');
  assert.equal(memberDescription({ description: '', def: { id: 'git', scope: 'builtin', modelId: 'm', description: '默认说明', access: 'write', avatar: '' } }), '');
  assert.equal(memberDescription({ description: '裸模型说明', def: null }), '裸模型说明');
  assert.equal(memberDescription({ description: null, def: null }), '');
  // Human members: per-group override wins over account-level userDescription; explicit '' hides it.
  assert.equal(memberDescription({ description: null, userDescription: '游戏策划', def: null }), '游戏策划');
  assert.equal(memberDescription({ description: '本群负责战斗表', userDescription: '游戏策划', def: null }), '本群负责战斗表');
  assert.equal(memberDescription({ description: '', userDescription: '游戏策划', def: null }), '');
});

test('member-draft: human nicknames, per-group descriptions, validation, and payload serialization', () => {
  const humanA = { userId: 'u-a', accountName: 'A', name: '策划A', baseDescription: '游戏策划', description: '负责战斗与配置表' };
  const humanB = { userId: 'u-b', accountName: 'B', name: 'B', baseDescription: '客户端开发', description: '客户端开发' };
  const humanC = { userId: 'u-c', accountName: 'C', name: 'C', baseDescription: '测试', description: '' };

  // Validation: valid nickname & description pass; reserved/bad/duplicate/too-long fail cleanly.
  const baseOpts = {
    existingMemberNames: new Set(['已存在成员']),
    allHumans: [humanA, humanB],
    allItems: [{ uid: 'a1', name: '服务端' }],
  };
  assert.deepEqual(validatePendingHuman(humanA, baseOpts), []);
  assert.match(validatePendingHuman({ ...humanA, name: '所有人' }, baseOpts)[0] ?? '', /@所有人/);
  assert.match(validatePendingHuman({ ...humanA, name: '策划 A' }, baseOpts)[0] ?? '', /空格|@/);
  assert.match(validatePendingHuman({ ...humanA, name: 'B' }, baseOpts)[0] ?? '', /已有同名/);
  assert.match(validatePendingHuman({ ...humanA, name: '服务端' }, baseOpts)[0] ?? '', /重名/);
  assert.match(validatePendingHuman({ ...humanA, name: '已存在成员' }, baseOpts)[0] ?? '', /已经有叫/);
  assert.match(validatePendingHuman({ ...humanA, name: '胖虫-服务端' }, { ...baseOpts, existingMemberNames: new Set(), creatorName: '胖虫-服务端' })[0] ?? '', /你的本群昵称/);
  assert.match(validatePendingAgentDetailed(
    { uid: 'a1', name: '胖虫-服务端', nodeId: null },
    { existingMemberNames: new Set(), creatorName: '胖虫-服务端', selectedHumanNames: new Set(), allItems: [{ uid: 'a1', name: '胖虫-服务端' }] },
  ).nameError ?? '', /你的本群昵称/);
  assert.match(validatePendingHuman({ ...humanA, description: 'x'.repeat(201) }, baseOpts)[0] ?? '', /200/);

  // buildMembersPayload with PendingHumanDraft[]: emits `humans` with only changed nickname/description.
  const addPayload = buildMembersPayload([], [humanA, humanB, humanC]);
  assert.deepEqual(addPayload, {
    userIds: [],
    agents: [],
    humans: [
      { userId: 'u-a', name: '策划A', description: '负责战斗与配置表' },
      { userId: 'u-b' },
      { userId: 'u-c', description: '' },
    ],
  });

  // buildCreateGroupMembersPayload with creator override + PendingHumanDraft[].
  const createPayload = buildCreateGroupMembersPayload([], [humanA, humanB], null, {
    accountName: '胖虫', name: '胖虫-服务端', baseDescription: '后端', description: '负责服务端联调',
  });
  assert.deepEqual(createPayload, {
    humans: [
      { userId: 'u-a', name: '策划A', description: '负责战斗与配置表' },
      { userId: 'u-b' },
    ],
    creatorName: '胖虫-服务端',
    creatorDescription: '负责服务端联调',
  });
  // Unchanged creator nickname & description are omitted cleanly.
  assert.deepEqual(
    buildCreateGroupMembersPayload([], [], null, {
      accountName: '胖虫', name: '胖虫', baseDescription: '后端', description: '后端',
    }),
    {},
  );
});

test('folder-ui: disambiguated monograms and distinct auto color assignment', () => {
  // Same-prefix English & CJK folders disambiguate cleanly.
  const codes = computeFolderCodes([
    { id: 'kr', name: 'kingrush' },
    { id: 'kt', name: 'kingdomtd' },
    { id: 'ks', name: 'king-tools' },
    { id: 'c1', name: '核心功能' },
    { id: 'c2', name: '核心排查' },
  ]);
  assert.equal(codes.get('kr'), 'Kr');
  assert.equal(codes.get('kt'), 'Kd');
  assert.equal(codes.get('ks'), 'KT');
  assert.equal(codes.get('c1'), '核功');
  assert.equal(codes.get('c2'), '核排');

  // Three-way prefix collision resolves all three distinctly.
  const three = computeFolderCodes([
    { id: 'a', name: 'kingrush' },
    { id: 'b', name: 'kingdomtd' },
    { id: 'c', name: 'kingdata' },
  ]);
  assert.equal(new Set([three.get('a'), three.get('b'), three.get('c')]).size, 3);

  // Prefix + duplicate names terminate cleanly; separators are skipped and ASCII initials stay capitalized with CJK.
  const edge = computeFolderCodes([
    { id: 'p1', name: 'king' },
    { id: 'p2', name: 'kingrush' },
    { id: 'd1', name: 'same' },
    { id: 'd2', name: 'same' },
    { id: 's1', name: 'v1_server' },
    { id: 's2', name: 'v10_server' },
    { id: 'h1', name: 'a-b' },
    { id: 'h2', name: 'a--b' },
    { id: 'm1', name: 'k1客户端' },
    { id: 'm2', name: 'k1服务端' },
  ]);
  assert.equal(edge.get('p1'), 'Kg');
  assert.equal(edge.get('p2'), 'Kr');
  assert.equal(edge.get('d1'), 'Sa');
  assert.equal(edge.get('d2'), 'Sa');
  assert.equal(edge.get('s1'), 'Vs');
  assert.equal(edge.get('s2'), 'V0');
  assert.equal(edge.get('h1'), 'AB');
  assert.equal(edge.get('h2'), 'AB');
  assert.equal(edge.get('m1'), 'K客');
  assert.equal(edge.get('m2'), 'K服');

  // Auto colors respect explicit picks and avoid collisions across siblings.
  const colors = assignFolderColors([
    { id: 'kr', name: 'kingrush', color: 'rose' },
    { id: 'kt', name: 'kingdomtd', color: null },
    { id: 'ks', name: 'king-tools', color: undefined },
    { id: 'c1', name: '核心功能', color: null },
    { id: 'c2', name: '核心排查', color: null },
    { id: 'c3', name: '日常杂项', color: null },
  ]);
  assert.equal(colors.get('kr'), 'rose');
  assert.equal(new Set(colors.values()).size, 6);
});
