import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callTool, reply, type Script } from '../src/agents/fake.ts';
import type { TurnRequest } from '../src/agents/adapter.ts';
import { agentHarness } from './harness.ts';

// Shared documents: versions, confirmation, AIs asking before they change a
// confirmed one, notices to AIs that read an old version, and the read-only
// copy on each AI's computer.

let h: Awaited<ReturnType<typeof agentHarness>>;
let script: Script = () => reply('ok');
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => { h.reset(); script = () => reply('ok'); h.setScript((req, i) => script(req, i)); });

const AI = 'claude-opus-5.5';
const put = (gid: string, path: string, body: string, note = '') => h.owner.req('PUT', `/api/groups/${gid}/doc`, { path, body, note });
const get = (gid: string, path: string, rev?: number) =>
  h.owner.req('GET', `/api/groups/${gid}/doc?path=${encodeURIComponent(path)}${rev ? `&rev=${rev}` : ''}`);
const notices = async (gid: string) => (await h.messages(gid)).filter(m => m.kind === 'system').map(m => m.body as string);

test('a person writes a document: each change is a version, the same text is not', async () => {
  const g = await h.newGroup([AI]);
  assert.equal((await put(g.id, 'protocol/login.proto', 'message Login {}', '初稿')).status, 200);
  assert.equal((await put(g.id, 'protocol/login.proto', 'message Login {}')).data.doc.rev, 1, 'same text: no new version');
  const r = await put(g.id, 'protocol/login.proto', 'message Login { string token = 1; }', '加 token');
  assert.equal(r.data.doc.rev, 2);
  assert.deepEqual(r.data.group.docs.map((d: any) => [d.path, d.rev]), [['protocol/login.proto', 2]]);
  const old = await get(g.id, 'protocol/login.proto', 1);
  assert.equal(old.data.doc.body, 'message Login {}');
  assert.deepEqual(old.data.revs.map((v: any) => [v.rev, v.note]), [[2, '加 token'], [1, '初稿']]);
  assert.ok((await notices(g.id)).some(b => b.includes('改了资料 protocol/login.proto（v1 → v2）：加 token')));
  assert.equal((await put(g.id, '/abs.md', 'x')).data.doc.path, 'abs.md', 'a leading slash is dropped, not a root');
  for (const bad of ['../x.md', 'C:/x.md', 'a/../../b', 'a/./b', '']) {
    assert.equal((await put(g.id, bad, 'x')).status, 400, `path ${bad} is refused`);
  }
});

test('a confirmed document: an AI must ask first, and a refusal does not count', async () => {
  const g = await h.newGroup([AI]);
  await put(g.id, 'config/item.md', '| id | name |');
  assert.equal((await h.owner.req('POST', `/api/groups/${g.id}/doc/confirm`, { path: 'config/item.md', confirm: true })).status, 200);

  const results: { ok: boolean; text: string }[] = [];
  const write = (req: TurnRequest) => callTool(req, 'write_doc', { path: 'config/item.md', body: '| id | name | price |', note: '加 price 列' });
  script = async function* (req) {
    if (req.prompt.includes('加个价格')) {
      results.push(await write(req));
      results.push(await callTool(req, 'ask_human', { question: '可以给 config/item.md 加 price 列吗？', options: [{ label: '可以' }, { label: '不行' }] }));
    } else {
      results.push(await write(req));
    }
    yield* reply('ok');
  };
  await h.say(g.id, `@${AI} 加个价格`);
  await h.idle(g.id);
  assert.equal(results[0]!.ok, false);
  assert.match(results[0]!.text, /先用 ask_human/);

  const ask = (await h.messages(g.id)).find(m => m.meta.question)!;
  await h.owner.req('POST', `/api/messages/${ask.id}/answer`, { choices: [1] });
  await h.idle(g.id);
  assert.equal(results[2]!.ok, false, '"不行" is not consent');

  // Asked again and agreed: now it may write, and the confirmation stays on v1.
  script = async function* (req) {
    if (req.prompt.includes('再问')) results.push(await callTool(req, 'ask_human', { question: 'config/item.md 加 price 列，行吗？', options: [{ label: '可以' }] }));
    else results.push(await write(req));
    yield* reply('ok');
  };
  await h.say(g.id, `@${AI} 再问`);
  await h.idle(g.id);
  const ask2 = (await h.messages(g.id)).filter(m => m.meta.question).pop()!;
  await h.owner.req('POST', `/api/messages/${ask2.id}/answer`, { choices: [0] });
  await h.idle(g.id);
  const last = results.pop()!;
  assert.equal(last.ok, true, last.text);
  const doc = (await get(g.id, 'config/item.md')).data.doc;
  assert.deepEqual([doc.rev, doc.confirmedRev], [2, 1]);
  assert.ok((await notices(g.id)).some(b => b.includes('确认的是 v1，需要重新确认')));
});

test('an AI that read an old version is told, and woken, when it changes', async () => {
  const g = await h.newGroup([AI]);
  await put(g.id, '方案.md', 'v1');
  script = async function* (req) {
    if (req.prompt.includes('读一下')) await callTool(req, 'read_doc', { path: '方案.md' });
    yield* reply('ok');
  };
  await h.say(g.id, `@${AI} 读一下`);
  await h.idle(g.id);
  await h.owner.req('POST', `/api/groups/${g.id}/doc/confirm`, { path: '方案.md', confirm: true });
  const before = h.fake.turns.length;
  await put(g.id, '方案.md', 'v2', '改了接口');
  const note = await h.until(async () => (await notices(g.id)).find(b => b.includes('你们读过旧版本')));
  assert.match(note, new RegExp(`@${AI.replace(/\./g, '\\.')}`));
  await h.until(async () => h.fake.turns.length > before);
  await h.idle(g.id);
});

test('each turn gets a read-only copy of the documents; writing there is refused, deleted ones go', async () => {
  const g = await h.newGroup([AI]);
  await put(g.id, 'protocol/login.proto', 'message Login {}');
  await put(g.id, '联调.md', '记录');
  let cwds: string[] = [];
  let wrote: unknown;
  script = async function* (req) {
    cwds = req.cwds;
    const dir = cwds.find(c => c.includes('group-docs'))!;
    wrote = await req.approve({ tool: 'Write', input: { file_path: join(dir, '联调.md'), content: 'x' }, signal: req.signal });
    yield* reply('ok');
  };
  await h.say(g.id, `@${AI} 看看`);
  await h.idle(g.id);
  const dir = cwds.find(c => c.includes('group-docs'));
  assert.ok(dir, 'the copy is one of its folders');
  assert.equal(readFileSync(join(dir!, 'protocol', 'login.proto'), 'utf8'), 'message Login {}');
  assert.equal((wrote as any).allow, false);
  assert.match((wrote as any).message, /write_doc/);

  await h.owner.req('DELETE', `/api/groups/${g.id}/doc?path=${encodeURIComponent('联调.md')}`);
  await h.say(g.id, `@${AI} 再看看`);
  await h.idle(g.id);
  assert.equal(existsSync(join(dir!, '联调.md')), false, 'a deleted document leaves the copy');
  assert.equal(existsSync(join(dir!, 'protocol', 'login.proto')), true);
});
