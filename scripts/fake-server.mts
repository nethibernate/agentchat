// A server with a fake AI, for looking at the web UI without spending anything.
// It makes a throwaway git repository, a creator "alice" (password password123),
// a workspace and a group, and has the fake AI change a few files, so the chat
// shows a real merge card and diff. Later turns change more files.
//   npm run build && npx tsx scripts/fake-server.mts [port]     (default 8797)
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { buildApp } from '../apps/server/src/app.ts';
import { callTool, FakeAdapter } from '../apps/server/src/agents/fake.ts';
import type { AgentEvent, TurnRequest } from '../apps/server/src/agents/adapter.ts';

const port = Number(process.argv[2] ?? process.env.PORT ?? 8797);
const dir = mkdtempSync(join(tmpdir(), 'agentchat-fake-'));
const repo = join(dir, 'demo');
mkdirSync(join(repo, 'src'), { recursive: true });
const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=demo', '-c', 'user.email=demo@local', ...args], { cwd: repo, encoding: 'utf8' });
git('init', '-q', '-b', 'main');
writeFileSync(join(repo, 'README.md'), '# demo\n\n一个用来看界面的小项目。\n');
writeFileSync(join(repo, 'src', 'math.ts'), [
  'export function add(a: number, b: number) {', '  return a + b;', '}', '',
  'export function average(xs: number[]) {', '  let sum = 0;', '  for (const x of xs) sum += x;', '  return sum / xs.length;', '}', '',
].join('\n'));
git('add', '-A');
git('commit', '-q', '-m', 'init');

let round = 0;
const turn = async function* (req: TurnRequest): AsyncIterable<AgentEvent> {
  const wt = req.cwds[0]!;
  // An answer to its question: just acknowledge.
  if (/回答「/.test(req.prompt.split('\n').filter(l => l.startsWith('[#')).pop() ?? '')) {
    const text = '收到，就按你选的做。';
    yield { type: 'session', id: 'fake-session' };
    yield { type: 'segment' };
    yield { type: 'text_delta', text };
    yield { type: 'result', text, isError: false, costUsd: 0.01, durationMs: 400 };
    return;
  }
  round++;
  // The first turn uses the group tools people see in the side panel and the trays.
  if (round === 1) {
    await callTool(req, 'set_goal', { goal: 'average 对空数组和 NaN 给出清楚的错误，并有测试覆盖' });
    await callTool(req, 'record_decision', { text: '错误信息用中文' });
    await callTool(req, 'create_tasks', { tasks: [{ title: '补 average 的边界测试', assignee: 'claude-opus-5.5', detail: '空数组、含 NaN、只有一个数三种情况，各写一个用例。', files: ['src/math.ts', 'src/*.test.ts'] }] });
    await callTool(req, 'create_member', { name: '审查', description: '只读审查改动', instructions: '先看 git diff，再分级列出问题。', model: 'claude-haiku-5.5', access: 'read', reason: '改完需要有人审查' });
    await callTool(req, 'ask_human', { question: '空数组时抛错还是返回 NaN？', options: [{ label: '抛错', description: '调用方必须处理' }, { label: '返回 NaN', description: '和 JavaScript 的习惯一致' }] });
  }
  const math = join(wt, 'src', 'math.ts');
  writeFileSync(math, readFileSync(math, 'utf8')
    .replace('export function average(xs: number[]) {\n', `export function average(xs: number[]) {\n  if (!xs.length) throw new Error('average of nothing');\n  if (xs.some(Number.isNaN)) throw new Error('NaN in input (round ${round})');\n`));
  writeFileSync(join(wt, 'src', `math${round}.test.ts`), `import { average } from './math';\n\ntest('round ${round}', () => {\n  expect(average([1, 2, 3])).toBe(2);\n});\n`);
  if (round === 1) writeFileSync(join(wt, 'logo.bin'), Buffer.from([0, 1, 2, 3, 0, 255]));
  const text = [
    `第 ${round} 轮改好了：`,
    '',
    '- `average` 遇到空数组和 NaN 会抛错，错误信息里写明原因；',
    `- 新增 \`src/math${round}.test.ts\`，覆盖正常情况。`,
    '',
    '没有改 `add`。下一步可以请代码审查看一下。',
  ].join('\n');
  yield { type: 'session', id: 'fake-session' };
  yield { type: 'segment' };
  yield { type: 'tool_call', id: `e${round}`, name: 'Edit', input: { file_path: math } };
  yield { type: 'tool_result', id: `e${round}`, ok: true };
  yield { type: 'text_delta', text };
  yield { type: 'result', text, isError: false, costUsd: 0.01, durationMs: 1200 };
};
const fake = new FakeAdapter(req => turn(req));

const root = resolve(import.meta.dirname, '..');
const { app } = await buildApp({
  dbFile: join(dir, 'agentchat.db'), webDist: join(root, 'apps/web/dist'), worktreeRoot: join(dir, 'wt'),
  adapters: { 'claude-code': fake, codex: fake, acp: fake, api: fake }, detectRuntimes: false, globalDefsDir: join(dir, 'global'), themesDir: join(dir, 'themes'), triage: null,
});
await app.listen({ port, host: '127.0.0.1' });

// Set things up through the API, as the browser would.
let cookie = '';
const call = async (method: string, url: string, payload?: unknown) => {
  const r = await app.inject({ method: method as 'GET', url, payload: payload as object, headers: cookie ? { cookie } : {} });
  const set = r.headers['set-cookie'];
  if (set) cookie = String(Array.isArray(set) ? set[0] : set).split(';')[0]!;
  if (r.statusCode >= 400) throw new Error(`${method} ${url} → ${r.statusCode} ${r.body}`);
  return r.json();
};
await call('POST', '/api/setup', { name: 'alice', password: 'password123' });
const ws = (await call('POST', '/api/workspaces', { name: 'demo', dirs: [repo] })).workspace;
const g = (await call('POST', '/api/groups', { workspaceId: ws.id, name: '界面演示' })).group;
await call('POST', `/api/groups/${g.id}/members`, { agents: [{ id: 'claude-opus-5.5' }] });
await call('POST', `/api/groups/${g.id}/messages`, { body: 'average 遇到空数组和 NaN 要抛错，顺便补个测试' });

console.log(`AgentChat with a fake AI: http://127.0.0.1:${port}  (alice / password123)`);
console.log(`data and repository: ${dir}`);
