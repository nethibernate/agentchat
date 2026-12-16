import assert from 'node:assert/strict';
import test from 'node:test';
import { canManageGroup, isReservedName, mentionsAll, type Approval, type Group, type Message, type ToolCall } from '@agentchat/shared';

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

const mkGroup = (over: Partial<Group> = {}): Group => ({
  id: 'g1', workspaceId: 'w1', mode: 'solo', featureBranch: '', name: '测试群', goal: '', phase: 0,
  createdBy: 'u1', ownerId: null, ownerBy: null, state: 'idle', unread: 0,
  permission: 'default', rules: [], budgetUsd: 20, spentUsd: 0, turnBudgetUsd: 0, rounds: 0,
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
    members: [{ id: 'm1', kind: 'agent', userId: null, myAgentId: null, name: '小助', model: 'sonnet', runtime: 'claude-code', effort: null, def: null, context: null, state: 'idle', duty: '', avatar: '' }],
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

  assert.equal(canManageGroup({ mode: 'solo', createdBy: 'u2' }, bob), false);
  assert.equal(canManageGroup({ mode: 'solo', createdBy: 'u1' }, owner), true);
  assert.equal(canManageGroup({ mode: 'collab', createdBy: 'u2' }, bob), true);
  assert.equal(canManageGroup({ mode: 'collab', createdBy: 'u2' }, carol), false);
  assert.equal(canManageGroup({ mode: 'collab', createdBy: 'u2' }, owner), true);

  assert.equal(mentionsAll('@all 请看下'), true);
  assert.equal(mentionsAll('麻烦 @所有人 确认'), true);
  assert.equal(mentionsAll('@alice 你好'), false);
  assert.equal(mentionsAll('@all-hands 开会'), false);
  assert.equal(isReservedName('ALL'), true);
  assert.equal(isReservedName('所有人'), true);
  assert.equal(isReservedName('alice'), false);
});
