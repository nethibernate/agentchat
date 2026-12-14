import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Script } from '../src/agents/fake.ts';

// M12e: the cross-side flow. A collaboration group starts with a skeleton of
// documents, moves through phases, can import a Feishu document as one, and a
// solo group can become a collaboration group without losing its AIs.

// A fake lark-cli that returns a document, or fails like a missing login.
// Set before lark.ts looks it up (it caches what it finds).
const dir = mkdtempSync(join(tmpdir(), 'lark-flow-'));
const fakeCli = join(dir, 'lark-cli.mjs');
writeFileSync(fakeCli, [
  'const args = process.argv.slice(2);',
  'const url = args[args.indexOf("--doc") + 1] ?? "";',
  'if (url.includes("nologin")) { console.error("token_missing"); process.exit(1); }',
  'console.log(JSON.stringify({ ok: true, data: { document: { title: "登录/需求 v2", content: "# 登录\\n\\n手机号登录。" } } }));',
].join('\n'));
process.env.AGENTCHAT_LARK_CLI = fakeCli;

const { reply, callTool } = await import('../src/agents/fake.ts');
const { agentHarness } = await import('./harness.ts');

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
let n = 0;
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const AI = 'claude-opus-5.5';
const collab = async (body: object = {}) => {
  const r = await h.owner.req('POST', '/api/groups', { name: 'c' + ++n, ...body });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.group as any;
};
const notices = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);
const paths = (g: any) => (g.docs as any[]).map(d => d.path).sort();

test('a new collaboration group starts with the document skeleton; the requirement goes into 需求.md', async () => {
  const g = await collab({ requirement: '做手机号登录' });
  assert.deepEqual(paths(g), ['config/README.md', 'protocol/README.md', '方案.md', '联调.md', '需求.md']);
  const req = await h.owner.req('GET', `/api/groups/${g.id}/doc?path=${encodeURIComponent('需求.md')}`);
  assert.equal(req.data.doc.body, '做手机号登录');
  assert.equal(req.data.doc.rev, 1);

  assert.deepEqual(paths(await collab({ starterDocs: false })), []);
  assert.deepEqual(paths(await collab({ starterDocs: false, requirement: '只要需求' })), ['需求.md']);
});

test('a person moves a collaboration group through the phases; a solo group has none', async () => {
  const g = await collab();
  const r = await h.owner.req('PATCH', `/api/groups/${g.id}`, { phase: 2 });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal((await h.group(g.id)).phase, 2);
  assert.ok((await notices(g.id)).some(b => b.includes('推进到阶段 2 方案对齐')));
  const before = (await notices(g.id)).length;
  await h.owner.req('PATCH', `/api/groups/${g.id}`, { phase: 2 });
  assert.equal((await notices(g.id)).length, before, 'the same phase again says nothing');
  assert.equal((await h.owner.req('PATCH', `/api/groups/${g.id}`, { phase: 9 })).status, 400);

  const solo = await h.newGroup([AI]);
  assert.equal((await h.owner.req('PATCH', `/api/groups/${solo.id}`, { phase: 1 })).status, 400);
});

test('the owner AI moves the phase with set_goal, and its tasks carry the phase', async () => {
  const g = await collab({ requirement: '手机号登录' });
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/owner`, { def: 'captain' })).status, 200);
  const got: { ok: boolean; text: string }[] = [];
  let prompt = '';
  script = async function* (req) {
    prompt = req.prompt;
    got.push(await callTool(req, 'set_goal', { phase: 2 }));
    got.push(await callTool(req, 'create_tasks', { tasks: [{ title: '写登录协议', assignee: (await h.group(g.id)).members.find((m: any) => m.kind === 'agent').name }] }));
    got.push(await callTool(req, 'set_goal', {}));
    yield* reply('ok');
  };
  await h.say(g.id, '开始吧');
  await h.idle(g.id);
  assert.match(prompt, /按下面四个阶段推进/);
  assert.match(prompt, /1\. 需求澄清/);
  assert.equal(got[0]!.ok, true, got[0]!.text);
  assert.match(got[0]!.text, /阶段 2 方案对齐/);
  assert.equal(got[2]!.ok, false, 'neither goal nor phase');
  const after = await h.group(g.id);
  assert.equal(after.phase, 2);
  assert.deepEqual(after.tasks.map((t: any) => [t.title, t.phase]), [['写登录协议', 2]], 'a task without a phase joins the current one');

  // Next turn, the prompt shows where the group is.
  script = async function* (req) { prompt = req.prompt; yield* reply('ok'); };
  await h.say(g.id, '继续');
  await h.idle(g.id);
  assert.match(prompt, /2\. 方案对齐（当前）/);
});

test('a Feishu document is imported as a group document, named after its title', async () => {
  const g = await collab({ starterDocs: false });
  assert.equal((await h.owner.req('GET', '/api/lark')).data.available, true);
  const r = await h.owner.req('POST', `/api/groups/${g.id}/doc/import`, { url: 'https://x.feishu.cn/docx/abc' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.doc.path, '登录 需求 v2.md', 'characters a path cannot hold become spaces');
  assert.equal(r.data.doc.body, '# 登录\n\n手机号登录。');
  assert.match(r.data.doc.note ?? (await h.owner.req('GET', `/api/groups/${g.id}/doc?path=${encodeURIComponent(r.data.doc.path)}`)).data.revs[0].note, /从飞书导入/);

  const named = await h.owner.req('POST', `/api/groups/${g.id}/doc/import`, { url: 'https://x.feishu.cn/docx/abc', path: '需求.md' });
  assert.equal(named.data.doc.path, '需求.md');

  const nologin = await h.owner.req('POST', `/api/groups/${g.id}/doc/import`, { url: 'https://x.feishu.cn/docx/nologin' });
  assert.equal(nologin.status, 502);
  assert.match(nologin.data.error, /没有登录飞书/);
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/doc/import`, { url: 'http://x.feishu.cn/docx/abc' })).status, 400);
});

test('a solo group becomes a collaboration group: its AIs keep their folders and merge into the main checkout', async () => {
  const g = await h.newGroup([AI]);
  const r = await h.owner.req('POST', `/api/groups/${g.id}/collab`, {});
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.group.mode, 'collab');
  assert.equal(r.data.group.workspaceId, null);
  assert.deepEqual(paths(r.data.group), ['config/README.md', 'protocol/README.md', '方案.md', '联调.md', '需求.md']);
  assert.ok((await notices(g.id)).some(b => b.includes('转成了协作群')));
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/collab`, {})).status, 400, 'only once');

  // Its folder plan is the workspace's folders, merged into the main checkout as before.
  const dirs = h.srv.runner['store'].memberDirs(g.member(AI).id) as { path: string; mode: string }[];
  assert.deepEqual(dirs.map(d => [d.path, d.mode]), [[h.srv.repo, 'follow'], [h.srv.plain, 'follow']]);

  // (The test repository is a bare .git folder, so here it works in the folder itself.)
  let cwds: string[] = [];
  script = async function* (req) { cwds = req.cwds; yield* reply('ok'); };
  await h.say(g.id, `@${AI} 看看`);
  await h.idle(g.id);
  assert.ok(cwds.includes(h.srv.repo) && cwds.includes(h.srv.plain), `still its folders: ${JSON.stringify(cwds)}`);
  assert.ok(cwds.some(c => c.includes('group-docs')), 'and now the documents');
});

test('converting waits for working AIs, and a folder another group writes directly blocks it', async () => {
  // Folders of its own: the test above already made a group follow the harness folders.
  const own = mkdtempSync(join(h.srv.dir, 'conv-'));
  const ws = (await h.owner.req('POST', '/api/workspaces', { name: 'conv' + ++n, dirs: [own] })).data.workspace.id as string;
  const g = await h.newGroup([AI], ws);
  const other = await h.newGroup([AI], h.wsId);
  const blocked = await h.owner.req('POST', `/api/groups/${other.id}/collab`, {});
  assert.equal(blocked.status, 409, 'its folders already belong to the converted group above');
  assert.match(blocked.data.error, /直接修改/);

  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  script = async function* () { await held; yield* reply('ok'); };
  await h.say(g.id, `@${AI} 慢慢做`);
  await h.until(async () => (await h.group(g.id)).members.some((m: any) => m.state === 'busy'));
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/collab`, {})).status, 409);
  release();
  await h.idle(g.id);
  const r = await h.owner.req('POST', `/api/groups/${g.id}/collab`, { featureBranch: 'feature/login', starterDocs: false });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.group.featureBranch, 'feature/login');
  assert.deepEqual(paths(r.data.group), []);
});
