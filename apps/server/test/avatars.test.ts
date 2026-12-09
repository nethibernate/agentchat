import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { AUTO_AVATARS, AVATARS, isAvatarId, normalizeAvatar } from '@agentchat/shared';
import { openDb } from '../src/db.ts';
import { Store } from '../src/store.ts';
import { agentHarness } from './harness.ts';

// The avatar library: AI members show a drawn face. A definition may name one;
// members without one get a face nobody else in the group shows.

let h: Awaited<ReturnType<typeof agentHarness>>;
before(async () => { h = await agentHarness(); });
after(() => h.srv.app.close());
beforeEach(() => {
  h.reset();
  rmSync(join(h.srv.dir, 'global-defs'), { recursive: true, force: true });
});

const put = (id: string, avatar: string) => h.owner.req('PUT', '/api/defs/file', {
  where: { scope: 'global' }, id,
  fields: { name: id, description: '测试', models: ['claude-sonnet-5.5'], effort: '', skills: [], access: 'write', avatar }, instructions: '做事',
});

test('library ids are unique; definitions keep a library id or cut text to 4 characters', () => {
  assert.equal(new Set(AVATARS.map(a => a.id)).size, AVATARS.length);
  assert.ok(!AUTO_AVATARS.includes('captain'), 'the captain cap is never handed out');
  assert.equal(normalizeAvatar(' blueberry '), 'blueberry');
  assert.equal(normalizeAvatar('🛠'), '🛠');
  assert.equal(normalizeAvatar('一二三四五六'), '一二三四');
  assert.equal(normalizeAvatar('not-a-face-id'), 'not-');
});

test('members get different faces; a definition with an avatar keeps it', async () => {
  const g = await h.newGroup(['claude-opus-5.5', 'claude-sonnet-5.5', 'claude-haiku-5.5']);
  const faces = (await h.group(g.id)).members.filter((m: any) => m.kind === 'agent').map((m: any) => m.avatar);
  assert.equal(faces.length, 3);
  assert.ok(faces.every(isAvatarId), JSON.stringify(faces));
  assert.equal(new Set(faces).size, 3, 'no two AI members share a face');
  // People keep their initials.
  assert.ok((await h.group(g.id)).members.filter((m: any) => m.kind === 'human').every((m: any) => m.avatar === ''));

  assert.equal((await put('reviewer', 'mint')).status, 200);
  assert.equal((await put('writer', '📝')).status, 200);
  await h.owner.req('POST', `/api/groups/${g.id}/members`, { agents: [{ def: 'reviewer' }, { def: 'writer' }] });
  const by = Object.fromEntries((await h.group(g.id)).members.map((m: any) => [m.name, m.avatar]));
  assert.equal(by.reviewer, 'mint');
  assert.equal(by.writer, '📝');

  // The built-in Captain wears its cap.
  const c = (await h.owner.req('POST', '/api/groups', { workspaceId: h.wsId, name: 'c', owner: { def: 'captain' } })).data.group;
  assert.equal(c.members.find((m: any) => m.name === 'Captain').avatar, 'captain');
});

// A bare database with one person in one group, for testing the store directly.
function bareGroup() {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users (id, name, role, password_hash, created_at) VALUES ('u', 'alice', 'owner', 'x', 0)").run();
  db.prepare("INSERT INTO workspaces (id, name, created_by, created_at) VALUES ('w', 'w', 'u', 0)").run();
  db.prepare("INSERT INTO groups (id, workspace_id, name, created_at) VALUES ('g', 'w', 'g', 0)").run();
  db.prepare("INSERT INTO members (id, group_id, kind, user_id, name) VALUES ('h', 'g', 'human', 'u', 'alice')").run();
  return db;
}

test('a group repeats a face only after it has used every one', () => {
  const store = new Store(bareGroup());
  const alice = store.getMember('g', 'h');
  const model = { id: '', model: 'claude-sonnet-5-5', runtime: 'claude-code' as const, provider: 'Anthropic', client: 'Claude Code', efforts: [], defaultEffort: '' };
  for (let i = 0; i < AUTO_AVATARS.length + 2; i++) store.addAgents('g', [{ model: { ...model, id: `m${i}` } }], alice, true);
  const faces = store.members('g').filter(m => m.kind === 'agent').map(m => m.avatar);
  assert.equal(faces.length, AUTO_AVATARS.length + 2);
  assert.equal(new Set(faces.slice(0, AUTO_AVATARS.length)).size, AUTO_AVATARS.length, 'the first ones are all different');
  assert.ok(faces.every(f => AUTO_AVATARS.includes(f as never)));
});

test('members from before faces existed get one when the server starts', () => {
  const db = bareGroup();
  for (const n of ['a', 'b']) db.prepare("INSERT INTO members (id, group_id, kind, name, model, runtime) VALUES (?, 'g', 'agent', ?, 'm', 'claude-code')").run(n, n);
  const faces = new Store(db).members('g').filter(m => m.kind === 'agent').map(m => m.avatar);
  assert.ok(faces.every(isAvatarId), JSON.stringify(faces));
  assert.notEqual(faces[0], faces[1]);
});
