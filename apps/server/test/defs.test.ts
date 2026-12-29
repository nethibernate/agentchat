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

  // Claude Code subagent → AgentChat definition (aliases map to vendor-neutral capability tiers).
  const conv = fromClaudeSubagent('---\nname: code-reviewer\ndescription: Reviews code\ntools: Read, Grep, Glob\nmodel: opus\ncolor: red\n---\nYou review code.', 'x');
  assert.match(conv.content, /name: code-reviewer/);
  assert.match(conv.content, /tier: top/);
  assert.doesNotMatch(conv.content, /claude-opus-5\.5/);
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

  // ID_RULE rejects dot-only names (`.` / `..` / `...`), zip import rejects `skills/../...`,
  // and insideAny / longestRootMatch never treat empty root '' as process.cwd().
  const { ID_RULE } = await import('../src/agents/library.ts');
  const { insideAny, longestRootMatch } = await import('../src/agents/commands.ts');
  assert.equal(ID_RULE.test('.'), false);
  assert.equal(ID_RULE.test('..'), false);
  assert.equal(ID_RULE.test('...'), false);
  assert.equal(insideAny(process.cwd(), ['']), false);
  assert.equal(longestRootMatch(process.cwd(), ['']), null);
  const dotSkillZip = Buffer.from(zipSync({ 'skills/../agents/escape.md': Buffer.from('escape') }));
  const dotSkillRes = await h.owner.req('POST', '/api/defs/import', {
    to: { scope: 'global' },
    files: [{ name: 'dot.zip', data: dotSkillZip.toString('base64') }],
  });
  assert.equal(dotSkillRes.status, 400);
  assert.match(dotSkillRes.data.error, /技能名称不对/);

  // Malformed filenames `..md` / `...md` return 400 (not 500) even in dryRun mode.
  for (const badName of ['..md', '...md']) {
    const r = await h.owner.req('POST', '/api/defs/import', {
      to: { scope: 'global' },
      dryRun: true,
      files: [{ name: badName, data: Buffer.from('---\nname: x\n---\nhi').toString('base64') }],
    });
    assert.equal(r.status, 400, `${badName} must return 400`);
  }

  // Non-owner cannot directly read or copy Hub owner's global override of a built-in role.
  assert.equal((await h.owner.req('PUT', '/api/defs/file', {
    where: { scope: 'global' }, id: 'captain', content: '---\nname: 私有船长\ntier: top\n---\n仅创建者可见\n',
  })).status, 200);
  try {
    assert.equal((await m.req('GET', '/api/defs/file?scope=global&id=captain')).status, 403);
    assert.equal((await m.req('POST', '/api/defs/copy', {
      from: { scope: 'global', id: 'captain' }, to: { scope: 'personal' },
    })).status, 403);
    // Reading the unmodified built-in itself still works.
    assert.equal((await m.req('GET', '/api/defs/file?scope=builtin&id=captain')).status, 200);
  } finally {
    await h.owner.req('DELETE', '/api/defs/file?scope=global&id=captain');
  }
});

test('built-in roles use capability tiers (work across any runtime) and on-the-spot modelId pins the model', async () => {
  // Built-in roles have no hardcoded model list; they resolve via capability tier.
  const l = await lib();
  const srvDef = l.agents.find((a: any) => a.id === 'server' && a.scope === 'builtin');
  assert.ok(srvDef);
  assert.deepEqual(srvDef.models, []);
  assert.equal(srvDef.tier, 'top');
  assert.equal(srvDef.problems.length, 0);
  assert.ok(srvDef.model);

  // Even on a server with ONLY a Codex/API model (no Claude Code), built-in roles resolve cleanly.
  const { pickModelForDef } = await import('@agentchat/shared');
  const codexOnly = [{ id: 'codex-5.3-codex', model: 'gpt-5.3-codex', runtime: 'codex' as const, provider: 'OpenAI', client: 'Codex CLI', efforts: ['high'], defaultEffort: 'high', tags: { capability: 'top' as const, cost: 'subscription' as const, speed: 'medium' as const, context: '', strengths: [], note: '' }, ownerUse: true }];
  assert.equal(pickModelForDef(codexOnly, () => true, [], 'top')?.id, 'codex-5.3-codex');
  assert.equal(pickModelForDef(codexOnly, () => true, [], 'strong')?.id, 'codex-5.3-codex');

  // Adding a role with an explicit modelId override pins that model across role file updates.
  await put(project(), 'pinned-role', { fields: fields({ name: '固定角色', models: [], tier: 'top' }), instructions: '初版指令' });
  const g = await h.newGroup(['claude-opus-5.5']);
  const add = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    agents: [{ def: 'pinned-role', modelId: 'codex-test', dirs: [h.srv.plain] }],
  });
  assert.equal(add.status, 200, JSON.stringify(add.data));
  const m = add.data.group.members.find((x: any) => x.name === '固定角色');
  assert.equal(m.def.modelId, 'codex-test');
  assert.equal(m.runtime, 'codex');

  // Update the role's instructions & default model: instructions refresh, pinned model stays codex-test.
  await put(project(), 'pinned-role', { fields: fields({ name: '固定角色', models: ['claude-haiku-5.5'] }), instructions: '新版指令' });
  await h.say(g.id, '@固定角色 检查一下');
  await h.idle(g.id);
  const t = turnOf('固定角色');
  assert.equal(t.runtime, 'codex');
  assert.equal(t.model, 'gpt-test');
  assert.match(t.systemAppend, /新版指令/);
});

test('roles with missing default model join via modelId override across scopes, and per-group descriptions work for roles & bare models', async () => {
  // 1. Role with missing default model has fileProblems=[] and modelProblem set; broken YAML has fileProblems!
  await put(global, 'git-missing-model', {
    fields: fields({ name: 'Git专员旧版', description: '通用 Git 操作', models: ['ghost-model-999'], effort: '' }),
    instructions: '初版 Git 规则',
  });
  await put(global, 'broken-yaml-role', { content: '只有正文没有 frontmatter' });
  const l = await lib();
  const missingDef = l.agents.find((a: any) => a.id === 'git-missing-model');
  assert.deepEqual(missingDef.fileProblems, []);
  assert.match(missingDef.modelProblem, /ghost-model-999/);
  assert.equal(missingDef.model, null);
  const brokenDef = l.agents.find((a: any) => a.id === 'broken-yaml-role');
  assert.ok(brokenDef.fileProblems.length > 0);

  // 2. Create group: missing-model role fails without modelId, broken YAML fails even with modelId.
  const noModelCreate = await h.owner.req('POST', '/api/groups', {
    name: 'luban-fail',
    agents: [{ def: 'git-missing-model', name: '客户端Git专员' }],
  });
  assert.equal(noModelCreate.status, 400);
  const brokenCreate = await h.owner.req('POST', '/api/groups', {
    name: 'luban-broken',
    agents: [{ def: 'broken-yaml-role', modelId: 'claude-sonnet-5.5' }],
  });
  assert.equal(brokenCreate.status, 400);

  // 3. Create group with:
  //    - owner: captain
  //    - role with missing default model reassigned to claude-sonnet-5.5 + custom name & description
  //    - bare model with custom name & description
  const create = await h.owner.req('POST', '/api/groups', {
    name: '服务器联调群',
    agents: [
      { def: 'captain' },
      {
        def: 'git-missing-model',
        name: '客户端Git专员',
        description: '专门负责拉取客户端仓库 git（proto 与策划表），供服务器生成 luban 配置',
        modelId: 'claude-sonnet-5.5',
        dirs: [{ path: h.srv.plain, mode: 'direct' }],
      },
      {
        id: 'claude-haiku-5.5',
        name: '表结构助手',
        description: '负责核对 luban 策划配置表字段变更',
      },
    ],
    ownerIndex: 0,
  });
  assert.equal(create.status, 200, JSON.stringify(create.data));
  const g = create.data.group;
  const clientGit = g.members.find((m: any) => m.name === '客户端Git专员');
  const tableHelper = g.members.find((m: any) => m.name === '表结构助手');
  assert.equal(clientGit.def.modelId, 'claude-sonnet-5.5');
  assert.equal(clientGit.description, '专门负责拉取客户端仓库 git（proto 与策划表），供服务器生成 luban 配置');
  assert.equal(clientGit.def.description, '通用 Git 操作');
  assert.equal(tableHelper.def, null);
  assert.equal(tableHelper.description, '负责核对 luban 策划配置表字段变更');

  // 4. Owner sees custom descriptions for BOTH role override and bare model in roster;
  //    each AI sees its own custom description in systemAppend!
  await h.say(g.id, '策划刚提交了表，安排拉一下客户端并检查表结构');
  await h.idle(g.id);
  const ownerTurn = turnOf('Captain');
  assert.match(ownerTurn.prompt, /- 客户端Git专员（AI）：专门负责拉取客户端仓库 git（proto 与策划表），供服务器生成 luban 配置/);
  assert.match(ownerTurn.prompt, /- 表结构助手（AI）：负责核对 luban 策划配置表字段变更/);

  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '@客户端Git专员 @表结构助手 开始');
  await h.idle(g.id);
  const gitTurn = turnOf('客户端Git专员');
  assert.match(gitTurn.systemAppend, /专长：专门负责拉取客户端仓库 git（proto 与策划表），供服务器生成 luban 配置/);
  assert.match(gitTurn.systemAppend, /初版 Git 规则/);
  const helperTurn = turnOf('表结构助手');
  assert.match(helperTurn.systemAppend, /专长：负责核对 luban 策划配置表字段变更/);

  // 5. Editing the underlying global .md instructions (still keeping ghost-model-999!) refreshes cleanly
  //    without warning, keeps pinned model, AND preserves the per-group custom description!
  await put(global, 'git-missing-model', {
    fields: fields({ name: 'Git专员旧版', description: '通用 Git 操作 v2', models: ['ghost-model-999'], effort: '' }),
    instructions: '新版 Git 规则：拉取前先看状态',
  });
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '@客户端Git专员 再拉一次');
  await h.idle(g.id);
  const gitTurn2 = turnOf('客户端Git专员');
  assert.match(gitTurn2.prompt, /【你的设定已更新】[\s\S]*新版 Git 规则：拉取前先看状态/);
  assert.match(gitTurn2.prompt, /- 客户端Git专员（AI）：专门负责拉取客户端仓库 git（proto 与策划表），供服务器生成 luban 配置/);
  const sysMsgs = (await h.messages(g.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.equal(sysMsgs.some(b => b.includes('定义文件有问题')), false, JSON.stringify(sysMsgs));

  // 6. Post-join PATCH updates description (and null resets role back to live .md default); bare model clears cleanly.
  const p1 = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${clientGit.id}`, {
    description: '只拉客户端 proto 与 luban 表目录',
  });
  assert.equal(p1.status, 200);
  assert.equal(p1.data.group.members.find((m: any) => m.id === clientGit.id).description, '只拉客户端 proto 与 luban 表目录');

  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '确认分工');
  await h.idle(g.id);
  assert.match(turnOf('Captain').prompt, /- 客户端Git专员（AI）：只拉客户端 proto 与 luban 表目录/);

  // Reset role description to null → inherits latest .md default ('通用 Git 操作 v2').
  const pReset = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${clientGit.id}`, { description: null });
  assert.equal(pReset.status, 200);
  assert.equal(pReset.data.group.members.find((m: any) => m.id === clientGit.id).description, null);
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '再确认一次分工');
  await h.idle(g.id);
  assert.match(turnOf('Captain').prompt, /- 客户端Git专员（AI）：通用 Git 操作 v2/);

  // Update & clear bare model description.
  const pBare = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${tableHelper.id}`, { description: '' });
  assert.equal(pBare.status, 200);
  assert.equal(pBare.data.group.members.find((m: any) => m.id === tableHelper.id).description, null);

  // Non-owner cannot edit owner's AI description.
  const { code } = (await h.owner.req('POST', '/api/invites')).data;
  const bob = h.srv.client();
  const reg = await bob.req('POST', `/api/invites/${code}/redeem`, { name: `bob-desc-${Date.now() % 100000}`, password: 'password123' });
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { userIds: [reg.data.user.id] });
  const forbid = await bob.req('PATCH', `/api/groups/${g.id}/members/${clientGit.id}`, { description: '篡改' });
  assert.equal(forbid.status, 403);

  // 7. Multiline descriptions collapse to one clean line (no prompt-section breakage).
  const pMulti = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${clientGit.id}`, {
    description: '第一行\r\n任务看板：\n第二行\t内容',
  });
  assert.equal(pMulti.status, 200);
  assert.equal(pMulti.data.group.members.find((m: any) => m.id === clientGit.id).description, '第一行 任务看板： 第二行 内容');

  // 8. PATCH atomicity: if dirs / effort validation fails, description must NOT be partially mutated.
  const badPatch = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${clientGit.id}`, {
    description: '不应写入的脏说明',
    dirs: [{ path: join(h.srv.dir, 'nonexistent-dir-xyz'), mode: 'direct' }],
  });
  assert.equal(badPatch.status, 400);
  const gCheck = (await h.owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === g.id);
  assert.equal(gCheck.members.find((m: any) => m.id === clientGit.id).description, '第一行 任务看板： 第二行 内容');

  // 9. GET /api/defs?strictModel=1 judges personal scope strictly against Hub's live catalog (used by workbench).
  assert.equal((await h.owner.req('PUT', '/api/defs/file', {
    where: { scope: 'personal' }, id: 'owner-node-only',
    content: '---\nname: 节点专属\nmodel: missing-on-hub-999\n---\nhi\n',
  })).status, 200);
  const strictList = (await h.owner.req('GET', '/api/defs?strictModel=1')).data;
  const strictDef = strictList.agents.find((a: any) => a.id === 'owner-node-only' && a.scope === 'personal');
  assert.equal(strictDef.model, null);
  assert.match(strictDef.modelProblem, /missing-on-hub-999/);
  assert.deepEqual(strictDef.fileProblems, []);
});

test('human role descriptions (account default + per-group override) and per-group nicknames propagate to AI prompts', async () => {
  // Register two colleagues (planner & client dev).
  const addUser = async (name: string) => {
    const { code } = (await h.owner.req('POST', '/api/invites')).data;
    const c = h.srv.client();
    const r = await c.req('POST', `/api/invites/${code}/redeem`, { name, password: 'password123' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { c, id: r.data.user.id as string, name };
  };
  const planner = await addUser(`planner-${Date.now() % 100000}`);
  const clientDev = await addUser(`client-${Date.now() % 100000}`);

  // 1. Account-level default description via PATCH /api/me/profile (collapses newlines; >200 rejected).
  assert.equal((await planner.c.req('PATCH', '/api/me/profile', { description: 'x'.repeat(201) })).status, 400);
  const pMe = await planner.c.req('PATCH', '/api/me/profile', { description: '游戏策划\r\n负责玩法与表' });
  assert.equal(pMe.status, 200);
  assert.equal(pMe.data.user.description, '游戏策划 负责玩法与表');
  assert.equal((await planner.c.req('GET', '/api/me')).data.user.description, '游戏策划 负责玩法与表');

  // 2. Hub owner can set default description for colleagues and self via PATCH /api/users/:id; non-owner gets 403.
  assert.equal((await planner.c.req('PATCH', `/api/users/${clientDev.id}`, { description: '越权' })).status, 403);
  const pSetClient = await h.owner.req('PATCH', `/api/users/${clientDev.id}`, { description: '客户端开发（Unity）' });
  assert.equal(pSetClient.status, 200);
  assert.equal(pSetClient.data.users.find((u: any) => u.id === clientDev.id).description, '客户端开发（Unity）');
  const meId = (await h.owner.req('GET', '/api/me')).data.user.id;
  const pSetOwner = await h.owner.req('PATCH', `/api/users/${meId}`, { description: '服务端主程' });
  assert.equal(pSetOwner.status, 200);
  assert.equal(pSetOwner.data.users.find((u: any) => u.id === meId).description, '服务端主程');

  // 3. Create group with creator nickname + per-group override, plus colleague custom nickname & override.
  //    Collision between creatorName and colleague nickname must return 409 without creating an orphan group.
  const collide = await h.owner.req('POST', '/api/groups', {
    name: '撞名群',
    creatorName: '撞名测试',
    humans: [{ userId: planner.id, name: '撞名测试' }],
  });
  assert.equal(collide.status, 409);

  const created = await h.owner.req('POST', '/api/groups', {
    name: '策划联调群',
    creatorName: '胖虫-服务端',
    creatorDescription: '负责后端接口与合表',
    humans: [{ userId: planner.id, name: '策划A', description: '负责战斗数值与配置表' }],
    agents: [{ def: 'captain', name: 'Captain' }],
    ownerIndex: 0,
  });
  assert.equal(created.status, 200, JSON.stringify(created.data));
  const g = created.data.group;
  const ownerMem = g.members.find((m: any) => m.userId === meId);
  const plannerMem = g.members.find((m: any) => m.userId === planner.id);
  assert.equal(ownerMem.name, '胖虫-服务端');
  assert.equal(ownerMem.description, '负责后端接口与合表');
  assert.equal(ownerMem.userDescription, '服务端主程');
  assert.equal(plannerMem.name, '策划A');
  assert.equal(plannerMem.description, '负责战斗数值与配置表');
  assert.equal(plannerMem.userDescription, '游戏策划 负责玩法与表');

  // 4. Invite another colleague via POST /api/groups/:id/members with `humans` (inheriting account default).
  const dupAdd = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    humans: [{ userId: clientDev.id, name: '策划A' }],
  });
  assert.equal(dupAdd.status, 409);
  const added = await h.owner.req('POST', `/api/groups/${g.id}/members`, {
    humans: [{ userId: clientDev.id, name: '客户端B' }],
  });
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const clientMem = added.data.group.members.find((m: any) => m.userId === clientDev.id);
  assert.equal(clientMem.name, '客户端B');
  assert.equal(clientMem.description, null);
  assert.equal(clientMem.userDescription, '客户端开发（Unity）');

  // 5. Login still uses the account's original login name, NOT the per-group nickname.
  const checkLogin = h.srv.client();
  assert.equal((await checkLogin.req('POST', '/api/login', { name: planner.name, password: 'password123' })).status, 200);
  assert.equal((await checkLogin.req('POST', '/api/login', { name: '策划A', password: 'password123' })).status, 401);

  // 6. Owner AI's prompt roster includes all human nicknames + effective descriptions (per-group or account default).
  await h.say(g.id, '有个配置表字段需求不明确，应该找谁确认？');
  await h.idle(g.id);
  const captainPrompt = turnOf('Captain').prompt;
  assert.match(captainPrompt, /- 胖虫-服务端（人类）：负责后端接口与合表/);
  assert.match(captainPrompt, /- 策划A（人类）：负责战斗数值与配置表/);
  assert.match(captainPrompt, /- 客户端B（人类）：客户端开发（Unity）/);

  // 7. Confirming a shared doc under nickname '策划A' stays unconfirmable after renaming to '主策A'.
  assert.equal((await planner.c.req('PUT', `/api/groups/${g.id}/doc`, { path: '需求.md', body: '初版需求' })).status, 200);
  const confRes = await planner.c.req('POST', `/api/groups/${g.id}/doc/confirm`, { path: '需求.md', confirm: true });
  assert.equal(confRes.status, 200);
  assert.equal(confRes.data.doc.confirmedBy, '策划A');

  // 8. Post-join PATCH on human members: self & group admin can rename/edit; unrelated colleague gets 403.
  assert.equal((await clientDev.c.req('PATCH', `/api/groups/${g.id}/members/${plannerMem.id}`, { name: '乱改' })).status, 403);
  // Reject AI-only fields on human, >200 desc, duplicate nickname, and renaming an AI member.
  assert.equal((await planner.c.req('PATCH', `/api/groups/${g.id}/members/${plannerMem.id}`, { effort: 'high' })).status, 400);
  assert.equal((await planner.c.req('PATCH', `/api/groups/${g.id}/members/${plannerMem.id}`, { description: 'a'.repeat(201) })).status, 400);
  assert.equal((await planner.c.req('PATCH', `/api/groups/${g.id}/members/${plannerMem.id}`, { name: '客户端B' })).status, 409);
  const captainMem = g.members.find((m: any) => m.name === 'Captain');
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}/members/${captainMem.id}`, { name: '新群主名' })).status, 400);

  // Self renames & resets per-group description back to null (inherits account default).
  const selfPatch = await planner.c.req('PATCH', `/api/groups/${g.id}/members/${plannerMem.id}`, {
    name: '主策A', description: null,
  });
  assert.equal(selfPatch.status, 200, JSON.stringify(selfPatch.data));
  const updatedPlanner = selfPatch.data.group.members.find((m: any) => m.id === plannerMem.id);
  assert.equal(updatedPlanner.name, '主策A');
  assert.equal(updatedPlanner.description, null);
  assert.equal(updatedPlanner.userDescription, '游戏策划 负责玩法与表');
  // Confirmed doc attribution updated to '主策A', so planner can unconfirm it cleanly (not 403).
  assert.equal(selfPatch.data.group.docs.find((d: any) => d.path === '需求.md').confirmedBy, '主策A');
  assert.equal((await planner.c.req('POST', `/api/groups/${g.id}/doc/confirm`, { path: '需求.md', confirm: false })).status, 200);

  // Group admin/owner can rename another human member & set custom description.
  const adminPatch = await h.owner.req('PATCH', `/api/groups/${g.id}/members/${clientMem.id}`, {
    name: '前端客户端B', description: '负责 UI 与协议联调',
  });
  assert.equal(adminPatch.status, 200, JSON.stringify(adminPatch.data));
  const sysBodies = (await h.messages(g.id)).filter(m => m.kind === 'system').map(m => m.body as string);
  assert.ok(sysBodies.some(b => b.includes('策划A 将自己在本群的名称改为「主策A」')), JSON.stringify(sysBodies));
  assert.ok(sysBodies.some(b => b.includes('胖虫-服务端 将 客户端B 在本群的名称改为「前端客户端B」')), JSON.stringify(sysBodies));

  // Subsequent AI prompt sees updated nicknames & inherited account default.
  h.reset(); h.setScript(() => reply('ok'));
  await h.say(g.id, '再确认一下成员分工');
  await h.idle(g.id);
  const captainPrompt2 = turnOf('Captain').prompt;
  assert.match(captainPrompt2, /- 主策A（人类）：游戏策划 负责玩法与表/);
  assert.match(captainPrompt2, /- 前端客户端B（人类）：负责 UI 与协议联调/);

  // 9. Password reset link login preserves user.description on returned user payload.
  const resetCode = (await h.owner.req('POST', `/api/users/${planner.id}/reset-link`)).data.code;
  const resetRes = await h.srv.client().req('POST', `/api/reset/${resetCode}`, { password: 'new-password-456' });
  assert.equal(resetRes.status, 200);
  assert.equal(resetRes.data.user.description, '游戏策划 负责玩法与表');
});

test('AI member library groups: built-in defaults, CRUD/clear/validation, and save-member with group', async () => {
  // 1. Built-in roles ship with expected default groups (通用 & 游戏开发).
  const initial = (await h.owner.req('GET', '/api/defs')).data;
  const byId = new Map<string, any>(initial.agents.filter((a: any) => a.scope === 'builtin').map((a: any) => [a.id, a]));
  assert.equal(byId.get('captain')?.group, '通用');
  assert.equal(byId.get('git')?.group, '通用');
  assert.equal(byId.get('reviewer')?.group, '通用');
  assert.equal(byId.get('qa')?.group, '通用');
  assert.equal(byId.get('planner')?.group, '游戏开发');
  assert.equal(byId.get('client')?.group, '游戏开发');
  assert.equal(byId.get('server')?.group, '游戏开发');

  // 2. Create with custom group ("产品设计"), preserve group if omitted on update, clear when set to ''.
  assert.equal((await put(global, 'ui-designer', {
    fields: fields({ name: '交互设计师', group: '产品设计', description: '负责原型与交互设计' }),
    instructions: '输出交互方案。',
  })).status, 200);
  const rawCreated = (await h.owner.req('GET', '/api/defs/file?scope=global&id=ui-designer')).data.content as string;
  assert.match(rawCreated, /^group: 产品设计$/m);

  // Older caller omitting `group` keeps existing group intact.
  const keepRes = await put(global, 'ui-designer', {
    fields: fields({ name: '交互设计师', description: '负责原型与交互设计 v2' }),
    instructions: '输出交互方案 v2。',
  });
  assert.equal(keepRes.status, 200);
  assert.equal(keepRes.data.agents.find((a: any) => a.id === 'ui-designer' && a.scope === 'global')?.group, '产品设计');

  // Explicitly clearing group to '' removes `group:` from YAML frontmatter.
  const clearRes = await put(global, 'ui-designer', {
    fields: fields({ name: '交互设计师', group: '', description: '负责原型与交互设计 v2' }),
    instructions: '输出交互方案 v2。',
  });
  assert.equal(clearRes.status, 200);
  assert.equal(clearRes.data.agents.find((a: any) => a.id === 'ui-designer' && a.scope === 'global')?.group, '');
  const rawCleared = (await h.owner.req('GET', '/api/defs/file?scope=global&id=ui-designer')).data.content as string;
  assert.doesNotMatch(rawCleared, /^group:/m);

  // Overlong group (>32 chars) rejected by fieldsSchema; raw .md with >32 chars warns and truncates cleanly.
  assert.equal((await put(global, 'ui-designer', {
    fields: fields({ name: '交互设计师', group: '分'.repeat(33) }),
    instructions: 'x',
  })).status, 400);
  const rawOverlong = await put(global, 'overlong-grp', {
    content: `---\nname: 超长分组\ngroup: ${'组'.repeat(40)}\ndescription: 测试\ntier: strong\n---\n\n正文\n`,
  });
  assert.equal(rawOverlong.status, 200);
  const overlongDef = rawOverlong.data.agents.find((a: any) => a.id === 'overlong-grp' && a.scope === 'global');
  assert.equal(overlongDef.group.length, 32);
  assert.ok(overlongDef.warnings.some((w: string) => w.includes('分组名超过 32')));

  // 3. Saving a temporary owner-created member into the library writes the requested `group`.
  const g = await h.newGroup(['claude-opus-5.5']);
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { ownerCreate: 'allow' });
  await h.owner.req('PUT', '/api/model-tags/claude-sonnet-5.5', {
    cost: 'medium', capability: 'strong', strengths: ['编码'], ownerUse: true,
  });
  const { callTool } = await import('../src/agents/fake.ts');
  h.setScript(async function* (req) {
    if (req.prompt.includes('拉个数值策划')) {
      await callTool(req, 'create_member', {
        name: '数值策划', description: '负责战斗数值模型', instructions: '只给清晰数值公式', model: 'claude-sonnet-5.5',
      });
    }
    yield* reply('好了');
  });
  await h.say(g.id, '拉个数值策划');
  await h.idle(g.id);
  const temp = (await h.group(g.id)).members.find((m: any) => m.name === '数值策划');
  assert.ok(temp);
  const saved = await h.owner.req('POST', `/api/groups/${g.id}/members/${temp.id}/save`, {
    scope: 'global', fileId: 'num-planner', group: '产品设计',
  });
  assert.equal(saved.status, 200, JSON.stringify(saved.data));
  const afterLib = (await h.owner.req('GET', '/api/defs')).data;
  assert.equal(afterLib.agents.find((a: any) => a.id === 'num-planner' && a.scope === 'global')?.group, '产品设计');

  // 4. Lossless patchGroup: preserves raw effort (omitted or unsupported), comments, unknown keys, and body verbatim.
  const rawNoEffort = [
    '---',
    '# keep this comment',
    'name: 仅按默认力度',
    'description: 不写 effort 随模型默认',
    'tier: strong',
    'customKey: keep-me',
    '---',
    '',
    '  保留首尾格式的正文',
    '',
  ].join('\n');
  assert.equal((await put(global, 'no-effort-role', { content: rawNoEffort })).status, 200);
  const patchedNoEffort = await put(global, 'no-effort-role', { patchGroup: '产品设计' });
  assert.equal(patchedNoEffort.status, 200, JSON.stringify(patchedNoEffort.data));
  const rawAfterMove = (await h.owner.req('GET', '/api/defs/file?scope=global&id=no-effort-role')).data.content as string;
  assert.match(rawAfterMove, /^# keep this comment$/m);
  assert.match(rawAfterMove, /^group: 产品设计$/m);
  assert.match(rawAfterMove, /^customKey: keep-me$/m);
  assert.doesNotMatch(rawAfterMove, /^effort:/m, 'patchGroup must not materialize runtime-resolved defaultEffort');
  assert.ok(rawAfterMove.endsWith('\n---\n\n  保留首尾格式的正文\n'), `body must stay verbatim: ${JSON.stringify(rawAfterMove)}`);

  // Role with explicit effort: high whose configured model is unavailable keeps effort: high intact when moving groups.
  const rawMissingModel = [
    '---',
    'name: 异机角色',
    'group: 旧组',
    'description: 依赖未安装模型',
    'model: missing-runtime-model',
    'effort: high',
    '---',
    '',
    '原指令。',
    '',
  ].join('\n');
  assert.equal((await put(global, 'missing-model-role', { content: rawMissingModel })).status, 200);
  assert.equal((await put(global, 'missing-model-role', { patchGroup: '新组' })).status, 200);
  const rawMissingAfter = (await h.owner.req('GET', '/api/defs/file?scope=global&id=missing-model-role')).data.content as string;
  assert.match(rawMissingAfter, /^group: 新组$/m);
  assert.match(rawMissingAfter, /^effort: high$/m);
  assert.match(rawMissingAfter, /^model: missing-runtime-model$/m);

  // Clearing group via patchGroup: '' deletes only `group:` key while keeping everything else.
  assert.equal((await put(global, 'missing-model-role', { patchGroup: '' })).status, 200);
  const rawMissingCleared = (await h.owner.req('GET', '/api/defs/file?scope=global&id=missing-model-role')).data.content as string;
  assert.doesNotMatch(rawMissingCleared, /^group:/m);
  assert.match(rawMissingCleared, /^effort: high$/m);

  // First-time built-in group override via patchGroup seeds verbatim from builtin/*.md (keeps effort: medium on qa).
  const builtinQaMove = await put(global, 'qa', { patchGroup: '游戏开发' });
  assert.equal(builtinQaMove.status, 200, JSON.stringify(builtinQaMove.data));
  const rawQaOverride = (await h.owner.req('GET', '/api/defs/file?scope=global&id=qa')).data.content as string;
  assert.match(rawQaOverride, /^group: 游戏开发$/m);
  assert.match(rawQaOverride, /^tier: strong$/m);
  assert.match(rawQaOverride, /^effort: medium$/m);
  // Clean up qa global override so later assertions aren't affected.
  assert.equal((await h.owner.req('DELETE', '/api/defs/file?scope=global&id=qa')).status, 200);

  // Error boundaries: create + patchGroup → 400; missing non-builtin or missing project builtin id → 404.
  assert.equal((await put(global, 'no-effort-role', { create: true, patchGroup: '通用' })).status, 400);
  assert.equal((await put(global, 'does-not-exist-xyz', { patchGroup: '通用' })).status, 404);
  assert.equal((await put(project(), 'captain', { patchGroup: '游戏开发' })).status, 404);

  // Non-owner can patchGroup their own personal override of a built-in role, but gets 403 on global.
  const { code: invCode } = (await h.owner.req('POST', '/api/invites')).data;
  const member = h.srv.client();
  await member.req('POST', `/api/invites/${invCode}/redeem`, { name: `grpM${Date.now() % 100000}`, password: 'password123' });
  assert.equal((await member.req('PUT', '/api/defs/file', { where: { scope: 'global' }, id: 'qa', patchGroup: '产品设计' })).status, 403);
  const mMove = await member.req('PUT', '/api/defs/file', { where: { scope: 'personal' }, id: 'qa', patchGroup: '产品设计' });
  assert.equal(mMove.status, 200, JSON.stringify(mMove.data));
  assert.equal(mMove.data.agents.find((a: any) => a.id === 'qa' && a.scope === 'personal')?.group, '产品设计');
  const mRawQa = (await member.req('GET', '/api/defs/file?scope=personal&id=qa')).data.content as string;
  assert.match(mRawQa, /^effort: medium$/m);
});
