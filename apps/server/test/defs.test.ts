import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync, strFromU8, zipSync, strToU8 } from 'fflate';
import { reply, type Script } from '../src/agents/fake.ts';
import { fromClaudeSubagent } from '../src/agents/library.ts';
import { agentHarness } from './harness.ts';

// M8: AI members defined in files (project / workspace / global) and their skills.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => {
  h.reset(); script = () => reply('ok'); h.setScript((req, n) => script(req, n));
  for (const d of [join(h.srv.plain, '.agentchat'), join(h.srv.dir, 'global-defs'), join(h.srv.dir, 'workspaces')]) rmSync(d, { recursive: true, force: true });
});

const fields = (o: Partial<Record<string, unknown>> = {}) => ({
  name: '后端开发', description: '精通 Node.js 后端', models: ['claude-sonnet-5.5'], effort: 'high', skills: [], access: 'write', avatar: '', ...o,
});
const put = (where: object, id: string, body: object) => h.owner.req('PUT', '/api/defs/file', { where, id, ...body });
const lib = async () => (await h.owner.req('GET', `/api/defs?dir=${encodeURIComponent(h.srv.plain)}`)).data;
const project = () => ({ scope: 'project', dir: h.srv.plain });
const global = { scope: 'global' };
// The last turn a given member took (owners get called back after members reply).
const turnOf = (name: string) => [...h.fake.turns].reverse().find(t => t.systemAppend.startsWith(`你是 AgentChat 群聊里的 AI 成员 ${name}。`))!;

test('definitions: project > personal > global > builtin, problems and warnings are reported', async () => {
  assert.equal((await put(global, 'backend', { fields: fields(), instructions: '全局指令' })).status, 200);
  assert.equal((await put(project(), 'backend', { fields: fields({ description: '项目里的后端' }), instructions: '项目指令' })).status, 200);
  assert.equal((await put(project(), 'qa-custom', { fields: fields({ name: '定制测试', models: ['claude-haiku-5.5'], effort: 'turbo' }), instructions: '' })).status, 200);
  assert.ok(existsSync(join(h.srv.plain, '.agentchat', 'agents', 'backend.md')));
  assert.ok(existsSync(join(h.srv.plain, '.agentchat', 'agents', 'qa-custom.md')));

  const l = await lib();
  const backends = l.agents.filter((a: any) => a.id === 'backend');
  assert.deepEqual(backends.map((a: any) => [a.scope, a.shadowedBy]), [['project', null], ['global', 'project']]);
  assert.equal(backends[0].description, '项目里的后端');
  assert.equal(backends[0].model, 'claude-sonnet-5.5');
  const qa = l.agents.find((a: any) => a.id === 'qa-custom');
  assert.equal(qa.effort, 'medium'); // unknown effort → the model's default, with a warning
  assert.ok(qa.warnings.some((w: string) => w.includes('turbo')));
  assert.ok(qa.warnings.some((w: string) => w.includes('没有写指令')));

  // Broken ones are listed with what is wrong.
  await put(global, 'bad', { content: '---\nname: code review\nmodel: gpt-unknown\n---\n内容' });
  await put(global, 'noyaml', { content: '只有正文' });
  const bad = (await lib()).agents.filter((a: any) => ['bad', 'noyaml'].includes(a.id));
  assert.ok(bad.find((a: any) => a.id === 'bad').problems.some((p: string) => p.includes('空格')));
  assert.ok(bad.find((a: any) => a.id === 'bad').problems.some((p: string) => p.includes('模型')));
  assert.ok(bad.find((a: any) => a.id === 'noyaml').problems.some((p: string) => p.includes('frontmatter')));
  // Invalid YAML is refused outright.
  assert.equal((await put(global, 'x', { content: '---\nname: [oops\n---\n' })).status, 400);
  // Creating over an existing file is refused unless editing.
  assert.equal((await put(global, 'backend', { create: true, fields: fields(), instructions: '' })).status, 409);
});

test('the editor keeps frontmatter keys and comments it does not know', async () => {
  await put(global, 'keep', { content: '---\n# 团队约定：不要删\nname: 保留\ncolor: blue\nmodel: claude-haiku-5.5\n---\n旧指令\n' });
  await put(global, 'keep', { fields: fields({ name: '保留', models: ['claude-haiku-5.5', 'codex-test'], skills: ['a', 'b'], effort: 'low' }), instructions: '新指令' });
  const text = (await h.owner.req('GET', '/api/defs/file?scope=global&id=keep')).data.content as string;
  assert.match(text, /# 团队约定：不要删/);
  assert.match(text, /color: blue/);
  assert.match(text, /model: \[ claude-haiku-5\.5, codex-test \]|model: \[claude-haiku-5\.5, codex-test\]/);
  assert.match(text, /\n---\n\n新指令\n$/);
});

test('a defined member joins under its name and runs its model, effort and instructions', async () => {
  await put(project(), 'backend', { fields: fields(), instructions: 'XYZ-后端指令' });
  const g = await h.newGroup(['claude-opus-5.5']);
  const add = await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'backend', dirs: [h.srv.plain] }] });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const be = add.data.group.members.find((m: any) => m.name === '后端开发');
  assert.equal(be.def.id, 'backend');
  assert.equal(be.def.scope, 'project');
  assert.equal(be.def.modelId, 'claude-sonnet-5.5');
  assert.equal(be.def.description, '精通 Node.js 后端');
  assert.equal(be.def.access, 'write');
  assert.equal(be.effort, 'high');

  await h.say(g.id, '@后端开发 加个接口');
  await h.idle(g.id);
  const t = turnOf('后端开发');
  assert.equal(t.model, 'claude-sonnet-5-5');
  assert.equal(t.effort, 'high');
  assert.match(t.systemAppend, /## 你的设定（后端开发）/);
  assert.match(t.systemAppend, /XYZ-后端指令/);

  // The owner sees what each member is good at.
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '有个新需求');
  await h.idle(g.id);
  assert.match(h.fake.turns[0]!.prompt, /- 后端开发（AI）：精通 Node\.js 后端/);

  // Edit the file: the next turn gets the new instructions; the group's effort choice sticks.
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${be.id}`, { effort: 'max' })).status, 200);
  await put(project(), 'backend', { fields: fields({ effort: 'low' }), instructions: '新的后端指令' });
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '@后端开发 再看看');
  await h.idle(g.id);
  const t2 = turnOf('后端开发');
  assert.match(t2.prompt, /【你的设定已更新】[\s\S]*新的后端指令/);
  assert.equal(t2.effort, 'max');

  // Switched to a model on another runtime: a new session from the recent history.
  await put(project(), 'backend', { fields: fields({ models: ['codex-test'], effort: '' }), instructions: '新的后端指令' });
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '@后端开发 换个模型试试');
  await h.idle(g.id);
  const t3 = turnOf('后端开发');
  assert.equal(t3.runtime, 'codex');
  assert.equal(t3.resumeId, null);
  assert.match(t3.prompt, /【最近的群消息】/);
  const sys = (await h.messages(g.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.ok(sys.some(b => b.includes('后端开发 改用 codex-test')));

  // The file disappears: the member keeps working from its snapshot and says so once.
  rmSync(join(h.srv.plain, '.agentchat', 'agents', 'backend.md'));
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '@后端开发 还在吗');
  await h.idle(g.id);
  await h.say(g.id, '@后端开发 还在吗2');
  await h.idle(g.id);
  assert.equal(h.fake.turns.filter(x => x.runtime === 'codex').length, 2);
  const sys2 = (await h.messages(g.id)).filter(m => m.kind === 'system' && m.body.includes('定义文件找不到'));
  assert.equal(sys2.length, 1);

  // Unknown or unusable definitions cannot be added.
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'nope' }] })).status, 400);
});

test('a read-only member works in the main dirs and cannot edit', async () => {
  await put(global, 'review', { fields: fields({ name: '代码审查', access: 'read', models: ['claude-opus-5.5'] }), instructions: '只审查' });
  const g = await h.newGroup(['claude-haiku-5.5']);
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'review', dirs: [h.srv.repo, h.srv.plain] }] });
  await h.say(g.id, '@代码审查 看看改动');
  await h.idle(g.id);
  const t = turnOf('代码审查');
  assert.equal(t.editsAllowed, false);
  assert.deepEqual(t.writableDirs, []);
  assert.deepEqual(t.cwds, [h.srv.repo, h.srv.plain]);
  assert.match(t.systemAppend, /你是只读成员/);
  assert.match(t.prompt, /- 代码审查（AI，只读）/);
});

test('skills: a plugin folder for Claude Code, a list for other runtimes, readable without asking', async () => {
  const skillDir = join(h.srv.dir, 'global-defs', 'skills', 'api-design');
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: api-design\ndescription: 设计 REST 接口的约定\n---\n先写示例请求和响应。\n');
  await put(global, 'backend', { fields: fields({ skills: ['api-design'] }), instructions: '' });
  await put(global, 'kiro-be', { fields: fields({ name: 'kiro后端', models: ['kiro-test'], effort: '', skills: ['api-design', 'nope'] }), instructions: '' });
  assert.ok((await lib()).agents.find((a: any) => a.id === 'kiro-be').warnings.some((w: string) => w.includes('找不到技能 nope')));

  const g = await h.newGroup(['claude-haiku-5.5']);
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'backend' }, { def: 'kiro-be' }] });
  let readOk: boolean | undefined;
  script = async function* (req) {
    if (req.skillRoot) {
      const r = await req.approve({ tool: 'Read', input: { file_path: join(skillDir, 'SKILL.md') }, signal: req.signal });
      readOk = r.allow;
    }
    yield* reply('ok');
  };
  await h.say(g.id, '@后端开发 @kiro后端 设计接口');
  await h.idle(g.id);
  const claude = h.fake.turns.find(t => t.runtime === 'claude-code' && t.skillRoot)!;
  assert.ok(existsSync(join(claude.skillRoot!, '.claude-plugin', 'plugin.json')));
  assert.match(readFileSync(join(claude.skillRoot!, 'skills', 'api-design', 'SKILL.md'), 'utf8'), /REST/);
  assert.equal(readOk, true);
  const kiro = h.fake.turns.find(t => t.runtime === 'acp:kiro')!;
  assert.equal(kiro.skillRoot, undefined);
  assert.match(kiro.prompt, /【可用技能】[\s\S]*api-design：设计 REST 接口的约定（.*SKILL\.md）/);
  assert.equal((await h.cards(g.id)).length, 0);
});

test('import, export and copy; Claude Code subagents convert', async () => {
  const skillDir = join(h.srv.dir, 'global-defs', 'skills', 'sql');
  mkdirSync(join(skillDir, 'refs'), { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: sql\ndescription: 写 SQL\n---\n');
  writeFileSync(join(skillDir, 'refs', 'style.md'), '大写关键字');
  await put(global, 'dba', { fields: fields({ name: 'DBA', skills: ['sql'] }), instructions: '管数据库' });

  // Export: the definition and the skills it uses.
  const res = await fetch(`${h.srv.base}/api/defs/export?ids=dba`, { headers: { cookie: h.owner.cookie } });
  assert.equal(res.headers.get('content-type'), 'application/zip');
  const zip = unzipSync(new Uint8Array(await res.arrayBuffer()));
  assert.deepEqual(Object.keys(zip).sort(), ['agents/dba.md', 'skills/sql/SKILL.md', 'skills/sql/refs/style.md']);

  // Import that zip into the project folder: preview first, then for real.
  const file = { name: 'bundle.zip', data: Buffer.from(zipSync(zip)).toString('base64') };
  const to = project();
  const dry = (await h.owner.req('POST', '/api/defs/import', { to, files: [file], dryRun: true })).data;
  assert.deepEqual(dry.items.map((i: any) => [i.kind, i.id, i.action]), [['agent', 'dba', 'create'], ['skill', 'sql', 'create']]);
  assert.ok(!existsSync(join(h.srv.plain, '.agentchat', 'agents', 'dba.md')));
  await h.owner.req('POST', '/api/defs/import', { to, files: [file] });
  assert.equal(readFileSync(join(h.srv.plain, '.agentchat', 'skills', 'sql', 'refs', 'style.md'), 'utf8'), '大写关键字');
  const l = await lib();
  assert.deepEqual(l.agents.filter((a: any) => a.id === 'dba').map((a: any) => [a.scope, a.shadowedBy]), [['project', null], ['global', 'project']]);
  // Again without overwrite: skipped. A plain .md works too.
  const again = (await h.owner.req('POST', '/api/defs/import', { to, files: [file] })).data;
  assert.ok(again.items.every((i: any) => i.action === 'skip'));
  const md = { name: '前端.md', data: Buffer.from(strToU8('---\nname: 前端\ndescription: React\nmodel: claude-haiku-5.5\n---\n写组件')).toString('base64') };
  assert.deepEqual((await h.owner.req('POST', '/api/defs/import', { to, files: [md] })).data.items.map((i: any) => i.id), ['前端']);

  // Copy a global definition into the project (using a different id since dba already exists there), with its skills.
  const c = await h.owner.req('POST', '/api/defs/copy', { from: { scope: 'global', id: 'dba' }, to: project(), newId: 'dba2', withSkills: true });
  assert.equal(c.status, 200);
  assert.deepEqual(c.data.copiedSkills, ['sql']);
  assert.ok(existsSync(join(h.srv.plain, '.agentchat', 'skills', 'sql', 'SKILL.md')));
  assert.equal((await h.owner.req('POST', '/api/defs/copy', { from: { scope: 'global', id: 'dba' }, to: project(), newId: 'dba2' })).status, 409);

  // Claude Code subagent → AgentChat definition.
  const conv = fromClaudeSubagent('---\nname: code-reviewer\ndescription: Reviews code\ntools: Read, Grep, Glob\nmodel: opus\ncolor: red\n---\nYou review code.', 'x');
  assert.match(conv.content, /name: code-reviewer/);
  assert.match(conv.content, /model: claude-opus-5\.5/);
  assert.match(conv.content, /access: read/);
  assert.match(conv.content, /\nYou review code\.\n$/);
  assert.ok(conv.notes.some(n => n.includes('color')));

  // A member manages only their own (personal) roles; the shared ones are the creator's.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const m = h.srv.client();
  await m.req('POST', `/api/invites/${code}/redeem`, { name: `m${Date.now() % 100000}`, password: 'password123' });
  const seen = await m.req('GET', `/api/defs?dir=${encodeURIComponent(h.srv.plain)}`);
  assert.equal(seen.status, 200);
  assert.deepEqual(seen.data.locations.map((l: any) => l.scope), ['personal']);
  const role = ['---', 'name: 我的角色', 'model: claude-opus-5.5', '---', 'hi'].join('\n');
  assert.equal((await m.req('PUT', '/api/defs/file', { where: { scope: 'global' }, id: 'x', content: role })).status, 403);
  assert.equal((await m.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'x', content: role })).status, 200);
  // A model only the member's own computer has is not the Hub's to judge:
  // it is a warning, and the role stays usable.
  const mine = ['---', 'name: 本机角色', 'model: made-up-model', '---', 'hi'].join('\n');
  assert.equal((await m.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'mine', content: mine })).status, 200);
  const mineList = await m.req('GET', '/api/defs');
  const def = mineList.data.agents.find((a: any) => a.id === 'mine' && a.scope === 'personal');
  assert.deepEqual(def.problems, []);
  assert.ok(def.warnings.some((w: string) => w.includes('made-up-model')), JSON.stringify(def.warnings));
  // Shared definitions are still judged against the Hub's models.
  const shared = ['---', 'name: 共享角色', 'model: made-up-model', '---', 'hi'].join('\n');
  assert.equal((await h.owner.req('PUT', '/api/defs/file', { where: { scope: 'global' }, id: 'shared-bad', content: shared })).status, 200);
  const ownerList = await h.owner.req('GET', '/api/defs');
  assert.ok(ownerList.data.agents.find((a: any) => a.id === 'shared-bad').problems.length > 0);
  void strFromU8;

  // Zip bomb import to /api/defs/import is refused during streaming inflate.
  const bombBytes = zipSync({ 'agents/huge.md': new Uint8Array(34 * 1024 * 1024) });
  assert.ok(bombBytes.length < 100 * 1024);
  const bombRes = await h.owner.req('POST', '/api/defs/import', {
    to: { scope: 'global' },
    files: [{ name: 'bomb.zip', data: Buffer.from(bombBytes).toString('base64') }],
  });
  assert.equal(bombRes.status, 400);
  assert.match(bombRes.data.error, /解压后太大/);

  // Non-zip bytes that happen to start with "PK" return 400 instead of 200 { items: [] }.
  const fakePk = await h.owner.req('POST', '/api/defs/import', {
    to: { scope: 'global' },
    files: [{ name: 'fake.zip', data: Buffer.from('PKnot-a-real-zip-file').toString('base64') }],
  });
  assert.equal(fakePk.status, 400);
  assert.match(fakePk.data.error, /不是有效的 zip/);

  // Zip entry with an unsupported compression method (e.g. bzip2 = 12) returns 400.
  const normalZip = Buffer.from(zipSync({ 'agents/a.md': Buffer.from('---\nname: a\n---\nhi') }));
  // Patch compression method field in both local file header (offset 8) and central directory.
  const badMethod = Buffer.from(normalZip);
  badMethod.writeUInt16LE(12, 8);
  const cdOff = badMethod.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  if (cdOff >= 0) badMethod.writeUInt16LE(12, cdOff + 10);
  const badMethodRes = await h.owner.req('POST', '/api/defs/import', {
    to: { scope: 'global' },
    files: [{ name: 'bzip2.zip', data: badMethod.toString('base64') }],
  });
  assert.equal(badMethodRes.status, 400);
  assert.match(badMethodRes.data.error, /不支持的.*压缩方式|不是有效的 zip/);
});
