import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import WebSocket from 'ws';
import type { AgentModel } from '@agentchat/shared';
import { findCli, shellSafeCommand, winNeedsShell } from '../src/agents/cli-bin.ts';
import { ModelCatalog } from '../src/agents/catalog.ts';
import { agyInstallCommand, checkLocalEnv, findAntigravityApp } from '../src/agents/env-check.ts';
import { callTool, FakeAdapter, reply } from '../src/agents/fake.ts';
import { createLocalOps } from '../src/agents/local-ops.ts';
import { FileModelPrefs } from '../src/agents/node-config.ts';
import type { TriageInput, TriageResult } from '../src/agents/triage.ts';
import { openDb } from '../src/db.ts';
import { describeModel } from '../src/agents/model-meta.ts';
import { NodeAgent } from '../src/node/client.ts';
import { Peer, type Wire } from '../src/node/peer.ts';
import { sanitizeCatalog } from '../src/node/remote-host.ts';
import { LIMITS } from '../src/agents/runner.ts';
import { ThemeLibrary } from '../src/themes.ts';
import { createLocalUiHandler } from '../../desktop/src/local-ui.ts';
import { agentHarness } from './harness.ts';

// Tests for peer-equal node capabilities:
//   1. CLI discovery (agy / codex / kiro-cli) outside minimal PATH
//   2. Per-computer FileModelPrefs & LocalOps (tools, models, tags, triage pref, Claude subagents)
//   3. Live `models.updated` push from NodeAgent → Hub NodeRegistry (fixes slow agy 8s cache deadlock)
//   4. Owner-node listening triage forwarding (`triage.run` RPC on the owner AI's host node)
//   5. Per-user independent group folders & v31 DB migration backfill

const mkTmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix));

test('findCli discovers agy in well-known install directories even when PATH is empty', () => {
  const dir = mkTmp('agentchat-cli-');
  const win = process.platform === 'win32';
  const binDir = win ? join(dir, 'AppData', 'Local', 'agy', 'bin') : join(dir, '.agy', 'bin');
  mkdirSync(binDir, { recursive: true });
  const exe = join(binDir, win ? 'agy.exe' : 'agy');
  writeFileSync(exe, win ? 'MZ' : '#!/bin/sh\necho 1.5.30\n');
  if (!win) chmodSync(exe, 0o755);

  const found = findCli('agy', {
    home: dir,
    env: win ? { PATH: '', LOCALAPPDATA: join(dir, 'AppData', 'Local') } : { PATH: '' },
  });
  assert.equal(found, exe);

  // Also discover agy installed via WinGet Links on Windows even with empty PATH.
  const wgDir = mkTmp('agentchat-cli-wg-');
  const wgLinks = join(wgDir, 'Local', 'Microsoft', 'WinGet', 'Links');
  mkdirSync(wgLinks, { recursive: true });
  const wgAgy = join(wgLinks, 'agy.exe');
  writeFileSync(wgAgy, 'MZ');
  assert.equal(findCli('agy', { home: wgDir, platform: 'win32', env: { PATH: '', LOCALAPPDATA: join(wgDir, 'Local') } }), wgAgy);

  if (win) {
    assert.equal(winNeedsShell('C:\\Users\\First Last\\AppData\\Local\\agy\\bin\\agy.exe'), false);
    assert.equal(winNeedsShell('C:\\Users\\First Last\\AppData\\Roaming\\npm\\codex.cmd'), true);
    assert.equal(
      shellSafeCommand('C:\\Users\\First Last\\AppData\\Roaming\\npm\\codex.cmd', true),
      '"C:\\Users\\First Last\\AppData\\Roaming\\npm\\codex.cmd"',
    );
  }
});

test('FileModelPrefs and LocalOps manage local model tags, listen model, and Claude subagents directly', async () => {
  const home = mkTmp('agentchat-localops-');
  const prefsDir = join(home, '.agentchat');
  const prefs = new FileModelPrefs(prefsDir);
  const catalog = new ModelCatalog({ detect: false, overrides: () => prefs.getTagOverrides() });
  const adapters = { 'claude-code': new FakeAdapter(() => reply('ok')) };

  let pushed = 0;
  catalog.onChange(() => { pushed++; });

  const ops = createLocalOps({ catalog, adapters, prefs, dataDir: prefsDir, probe: false, homeDir: home });

  // Update tags & ownerUse → persists to ~/.agentchat/model-tags.json and triggers catalog.onChange
  const r1 = ops.setModelTags('claude-opus-5.5', { ownerUse: false, note: '仅关键架构' });
  assert.equal(pushed, 1);
  const opus = r1.catalog.models.find(m => m.id === 'claude-opus-5.5')!;
  assert.equal(opus.ownerUse, false);
  assert.equal(opus.tags?.note, '仅关键架构');

  // Re-reading via a fresh FileModelPrefs instance sees the persisted edits.
  const prefs2 = new FileModelPrefs(prefsDir);
  assert.equal(prefs2.getTagOverrides()['claude-opus-5.5']?.ownerUse, false);

  // Set listening triage model & reset to 'none'
  const l1 = ops.setListenModel('claude-haiku-5.5');
  assert.equal(l1.value, 'claude-haiku-5.5');
  assert.equal(l1.effective, 'claude-haiku-5.5');
  assert.equal(prefs2.getListenModel(), 'claude-haiku-5.5');

  const l2 = ops.setListenModel('none');
  assert.equal(l2.value, 'none');
  assert.equal(l2.effective, null);

  assert.throws(() => ops.setListenModel('nonexistent-model'), /不能用来做旁听判断/);

  // Scan ~/.claude/agents/*.md
  const claudeDir = join(home, '.claude', 'agents');
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(join(claudeDir, 'reviewer.md'), '---\nname: 审查员\ndescription: 代码审查\n---\n只读审查。');
  const sub = ops.listClaudeSubagents();
  assert.equal(sub.candidates.length, 1);
  assert.equal(sub.candidates[0]!.id, 'reviewer');
  assert.equal(sub.candidates[0]!.def.name, '审查员');
});

test('sanitizeCatalog fills safe default tags and efforts for malformed remote node payloads', () => {
  const clean = sanitizeCatalog({
    models: [
      { id: 'gemini-3-pro', runtime: 'acp:antigravity' }, // missing model, efforts, tags, ownerUse
      { id: 'bad-tags', runtime: 'codex', efforts: ['high', 123], tags: { capability: 'invalid', strengths: [null, '代码'] } },
      { runtime: 'codex' }, // missing id → dropped
    ],
    runtimes: [{ runtime: 'acp:antigravity', label: 'Antigravity CLI', available: true }],
    checkedAt: 12345,
  });
  assert.ok(clean);
  assert.equal(clean.models.length, 2);
  assert.deepEqual(clean.models[0]!.efforts, []);
  assert.equal(clean.models[0]!.ownerUse, true);
  assert.ok(clean.models[0]!.tags?.capability);
  assert.equal(clean.models[1]!.tags?.capability, 'strong');
  assert.deepEqual(clean.models[1]!.tags?.strengths, ['代码']);
  // describeModel must never throw on sanitized remote models
  assert.doesNotThrow(() => clean.models.map(describeModel));
});

describePeerHubTests();

function describePeerHubTests() {
  let h: Awaited<ReturnType<typeof agentHarness>>;
  let nodeHome = '';
  let seq = 0;
  const origDebounce = LIMITS.listenDebounceMs;

  before(async () => {
    LIMITS.listenDebounceMs = 40;
    h = await agentHarness();
    nodeHome = mkTmp('agentchat-peer-node-');
  });
  after(async () => {
    LIMITS.listenDebounceMs = origDebounce;
    await h.srv.app.close();
  });
  beforeEach(() => h.reset());

  async function addMemberUser(name: string) {
    const inv = await h.owner.req('POST', '/api/invites');
    const c = await h.srv.client();
    const r = await c.req('POST', '/api/register', { code: inv.data.code, name, password: 'password123' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { client: c, user: r.data.user as { id: string; name: string } };
  }

  async function pairAndConnect(
    client: typeof h.owner,
    opts: {
      name?: string;
      catalog?: ModelCatalog;
      adapter?: FakeAdapter;
      triage?: () => ((input: TriageInput, signal: AbortSignal) => Promise<TriageResult>) | null;
      allowedDirs?: () => string[];
    } = {},
  ) {
    const pr = await client.req('POST', '/api/nodes/pairing', { name: opts.name ?? `pc-${++seq}` });
    assert.equal(pr.status, 200, JSON.stringify(pr.data));
    const claim = await fetch(`${h.srv.base}/api/nodes/claim`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: pr.data.code }),
    }).then(r => r.json() as Promise<any>);
    const ws = new WebSocket(h.srv.base.replace('http', 'ws') + '/api/node/ws', { headers: { authorization: `Bearer ${claim.token}` } });
    await new Promise((res, rej) => { ws.once('open', res); ws.once('error', rej); });
    const adapter = opts.adapter ?? new FakeAdapter(() => reply('node reply'));
    const catalog = opts.catalog ?? new ModelCatalog({ detect: false });
    const agent = new NodeAgent({
      adapters: { 'claude-code': adapter },
      dataDir: nodeHome,
      worktreeRoot: join(nodeHome, 'wt'),
      allowedDirs: opts.allowedDirs ?? (() => []),
      catalog,
      triage: opts.triage,
    });
    await agent.attach(new Peer(ws as unknown as Wire), 'peer-host');
    return { ws, nodeId: claim.node.id as string, agent, catalog, adapter };
  }

  test('live models.updated push from NodeAgent updates Hub cache after slow probe or tag edit', async () => {
    const { client: bob } = await addMemberUser('bob-live');
    let extraOverrides: Record<string, { ownerUse?: boolean }> = {};
    const agyModel: AgentModel = {
      id: 'gemini-3-pro', model: 'gemini-3-pro', runtime: 'acp:antigravity',
      provider: 'Google', client: 'Antigravity CLI', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium',
    };
    const cat = new ModelCatalog({ detect: false, extra: [agyModel], overrides: () => extraOverrides });
    const { ws, nodeId, agent } = await pairAndConnect(bob, { catalog: cat });
    try {
      // Initial attach pushes catalog immediately.
      await new Promise(r => setTimeout(r, 80));
      const initial = h.srv.nodes.models(nodeId);
      assert.ok(initial?.models.some(m => m.id === 'gemini-3-pro'), 'Hub should receive initial node catalog with agy model');
      assert.equal(initial?.models.find(m => m.id === 'gemini-3-pro')?.ownerUse, true);

      // Edit local tag override and notifyChanged (simulating desktop local tag save / slow probe finish).
      extraOverrides = { 'gemini-3-pro': { ownerUse: false } };
      cat.notifyChanged();
      await new Promise(r => setTimeout(r, 80));

      const updated = h.srv.nodes.models(nodeId);
      assert.equal(updated?.models.find(m => m.id === 'gemini-3-pro')?.ownerUse, false, 'Hub cache should reflect live models.updated push');
    } finally {
      agent.dispose();
      ws.close();
    }
  });

  test('listening triage runs on the owner AI host node (triage.run RPC), not Hub', async () => {
    const { client: bob, user: bobUser } = await addMemberUser('bob-triage');
    const ownerAdapter = new FakeAdapter(() => reply('收到，我来跟进'));
    const triageCalls: TriageInput[] = [];
    let verdict: TriageResult = { join: false, reason: '人类闲聊', costUsd: 0.005 };

    const { ws, nodeId, agent } = await pairAndConnect(bob, {
      adapter: ownerAdapter,
      triage: () => async (input) => {
        triageCalls.push(input);
        return verdict;
      },
    });
    try {
      // Bob creates a group with an owner AI running on Bob's node, and invites Hub owner so there are 2 humans.
      const gr = await bob.req('POST', '/api/groups', {
        name: '远程群主旁听测试',
        owner: { def: 'captain', nodeId },
      });
      assert.equal(gr.status, 200, JSON.stringify(gr.data));
      const gid = gr.data.group.id as string;
      const ownerUsers = (await bob.req('GET', '/api/users')).data.users as { id: string; role: string }[];
      const hubOwnerId = ownerUsers.find(u => u.role === 'owner')!.id;
      const addH = await bob.req('POST', `/api/groups/${gid}/members`, { userIds: [hubOwnerId] });
      assert.equal(addH.status, 200, JSON.stringify(addH.data));
      // Add an AI member with a 450-char description (>300): remote triage.run must succeed without ZodError fail-open.
      const longDesc = '负责客户端仓库拉取与配置表同步：' + '配置表'.repeat(140);
      assert.ok(longDesc.length > 350 && longDesc.length <= 500);
      const addAi = await bob.req('POST', `/api/groups/${gid}/members`, {
        agents: [{ id: 'claude-haiku-5.5', name: '客户端同步', description: longDesc, nodeId }],
      });
      assert.equal(addAi.status, 200, JSON.stringify(addAi.data));

      // 1. Un-@ human chat → remote node triage says PASS (join: false) → owner AI stays quiet, cost counted.
      await bob.req('POST', `/api/groups/${gid}/messages`, { body: '中午吃啥？' });
      await new Promise(r => setTimeout(r, 200));
      assert.equal(triageCalls.length, 1, 'triage should have been forwarded to Bob node');
      assert.equal(ownerAdapter.turns.length, 0, 'PASS verdict should not wake owner AI');
      assert.ok(triageCalls[0]!.agents[0]!.about.length <= 200 && triageCalls[0]!.agents[0]!.about.startsWith('负责客户端仓库拉取'));

      // 2. Un-@ human chat → remote node triage says JOIN → owner AI wakes on Bob's node!
      verdict = { join: true, reason: '需要 AI 处理任务', costUsd: 0.01 };
      await bob.req('POST', `/api/groups/${gid}/messages`, { body: '谁能帮我排查一下登录超时？' });
      await h.idle(gid);
      assert.equal(triageCalls.length, 2);
      assert.equal(ownerAdapter.turns.length, 1, 'JOIN verdict should wake owner AI on remote node');
      const gAfter = (await bob.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
      assert.ok(gAfter.spentUsd >= 0.015, `expected remote triage costs to accrue on group, got ${gAfter.spentUsd}`);
      assert.equal(bobUser.name, 'bob-triage');
    } finally {
      agent.dispose();
      ws.close();
    }
  });

  test('group folders are strictly per-user and independent across members of the same group', async () => {
    const { client: bob, user: bobUser } = await addMemberUser('bob-folder');

    // Both Hub owner (Alice) and member (Bob) can create their own folders.
    const af = await h.owner.req('POST', '/api/folders', { name: 'Alice-工作' });
    assert.equal(af.status, 200, JSON.stringify(af.data));
    const aliceFolderId = af.data.folder.id as string;

    const bf = await bob.req('POST', '/api/folders', { name: 'Bob-联调' });
    assert.equal(bf.status, 200, JSON.stringify(bf.data));
    const bobFolderId = bf.data.folder.id as string;

    // Each user only lists their own folders (owner already has harness default folder `w` + Alice-工作).
    const aliceIds = (await h.owner.req('GET', '/api/folders')).data.folders.map((f: any) => f.id);
    assert.ok(aliceIds.includes(aliceFolderId));
    assert.ok(!aliceIds.includes(bobFolderId));
    assert.deepEqual((await bob.req('GET', '/api/folders')).data.folders.map((f: any) => f.id), [bobFolderId]);

    // Cross-user folder modification / deletion is rejected with 404.
    assert.equal((await bob.req('PATCH', `/api/folders/${aliceFolderId}`, { name: 'hacked' })).status, 404);
    assert.equal((await bob.req('DELETE', `/api/folders/${aliceFolderId}`)).status, 404);

    // Alice creates a group in her folder and invites Bob.
    const gr = await h.owner.req('POST', '/api/groups', { name: '跨端联调群', folderId: aliceFolderId });
    assert.equal(gr.status, 200, JSON.stringify(gr.data));
    const gid = gr.data.group.id as string;
    await h.owner.req('POST', `/api/groups/${gid}/members`, { userIds: [bobUser.id] });

    const getG = async (client: typeof h.owner, id: string) =>
      (await client.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === id);

    // Alice sees group in her folder; Bob initially sees it ungrouped (null).
    assert.equal((await getG(h.owner, gid)).folderId, aliceFolderId);
    assert.equal((await getG(bob, gid)).folderId, null);

    // Bob cannot move the group into Alice's folder (404), but CAN move it into Bob's own folder!
    assert.equal((await bob.req('PATCH', `/api/groups/${gid}`, { folderId: aliceFolderId })).status, 404);
    const mv = await bob.req('PATCH', `/api/groups/${gid}`, { folderId: bobFolderId });
    assert.equal(mv.status, 200, JSON.stringify(mv.data));
    assert.equal(mv.data.group.folderId, bobFolderId);

    // Alice's folder assignment is untouched!
    assert.equal((await getG(h.owner, gid)).folderId, aliceFolderId);

    // Bob renames, updates color/icon, clears them, and deletes his folder → Bob's group returns to ungrouped, Alice's stays in Alice's folder.
    const ren = await bob.req('PATCH', `/api/folders/${bobFolderId}`, { name: 'Bob-已改名', color: 'amber', icon: '👑' });
    assert.equal(ren.status, 200);
    assert.equal(ren.data.folder.name, 'Bob-已改名');
    assert.equal(ren.data.folder.color, 'amber');
    assert.equal(ren.data.folder.icon, '👑');

    // Invalid color, control-char icon, or >2 grapheme icon rejected with 400; complex ZWJ/VS16 emoji allowed.
    assert.equal((await bob.req('PATCH', `/api/folders/${bobFolderId}`, { color: 'neon' })).status, 400);
    assert.equal((await bob.req('PATCH', `/api/folders/${bobFolderId}`, { icon: 'bad\nicon' })).status, 400);
    assert.equal((await bob.req('PATCH', `/api/folders/${bobFolderId}`, { icon: '三个字' })).status, 400);
    assert.equal((await bob.req('PATCH', `/api/folders/${bobFolderId}`, { icon: 'ABCD' })).status, 400);
    const zwj = await bob.req('PATCH', `/api/folders/${bobFolderId}`, { icon: '👨‍💻' });
    assert.equal(zwj.status, 200);
    assert.equal(zwj.data.folder.icon, '👨‍💻');

    // Explicitly clearing color/icon returns them to null without touching name.
    const clr = await bob.req('PATCH', `/api/folders/${bobFolderId}`, { color: null, icon: '' });
    assert.equal(clr.status, 200);
    assert.equal(clr.data.folder.name, 'Bob-已改名');
    assert.equal(clr.data.folder.color, null);
    assert.equal(clr.data.folder.icon, null);

    // Creating a folder directly with color and icon persists them.
    const colored = await bob.req('POST', '/api/folders', { name: 'kingdomtd', color: 'teal', icon: '🏰' });
    assert.equal(colored.status, 200);
    assert.equal(colored.data.folder.color, 'teal');
    assert.equal(colored.data.folder.icon, '🏰');

    assert.equal((await bob.req('DELETE', `/api/folders/${bobFolderId}`)).status, 200);
    assert.equal((await getG(bob, gid)).folderId, null);
    assert.equal((await getG(h.owner, gid)).folderId, aliceFolderId);
  });

  test('DB migration v30 → v31 backfills legacy group_folders and group assignments to Hub owner', () => {
    const dir = mkTmp('agentchat-v31-');
    const dbFile = join(dir, 'test.db');

    // Create latest DB, then rewind schema state to simulate a v30 database.
    const db0 = openDb(dbFile);
    db0.close();

    // Build a clean v30-like database directly by opening fresh, seeding owner/folder/group,
    // and testing idempotent backfill on a simulated pre-v31 database.
    const rawFile = join(dir, 'pre-v31.db');
    const pre = openDb(rawFile);
    pre.exec('PRAGMA foreign_keys = OFF');
    pre.exec(`
      DROP TABLE user_group_folders;
      ALTER TABLE groups DROP COLUMN max_rounds;
      ALTER TABLE groups DROP COLUMN budget_custom;
      ALTER TABLE groups DROP COLUMN turn_budget_custom;
      ALTER TABLE members DROP COLUMN description;
      ALTER TABLE users DROP COLUMN description;
      CREATE TABLE group_folders_v30 (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      DROP TABLE group_folders;
      ALTER TABLE group_folders_v30 RENAME TO group_folders;
      INSERT INTO users (id, name, role, password_hash, created_at) VALUES ('u-owner', 'alice', 'owner', 'x', 1);
      INSERT INTO group_folders (id, name, sort_order, created_at) VALUES ('f-legacy', '旧分组', 1, 1);
      INSERT INTO groups (id, folder_id, name, state, created_at) VALUES ('g-legacy', 'f-legacy', '旧群', 'idle', 1);
      INSERT INTO groups (id, folder_id, name, state, budget_usd, turn_budget_usd, created_at) VALUES ('g-custom', NULL, '自定义群', 'idle', 88, 12, 2);
      PRAGMA user_version = 30;
    `);
    pre.close();

    const upgraded = openDb(rawFile);
    const fRow = upgraded.prepare('SELECT user_id, color, icon FROM group_folders WHERE id = ?').get('f-legacy') as { user_id: string; color: string | null; icon: string | null };
    assert.deepEqual({ ...fRow }, { user_id: 'u-owner', color: null, icon: null });
    const mapRow = upgraded.prepare('SELECT folder_id FROM user_group_folders WHERE user_id = ? AND group_id = ?').get('u-owner', 'g-legacy') as { folder_id: string };
    assert.equal(mapRow.folder_id, 'f-legacy');
    const gLegacy = upgraded.prepare('SELECT budget_custom, turn_budget_custom, max_rounds FROM groups WHERE id = ?').get('g-legacy') as { budget_custom: number; turn_budget_custom: number; max_rounds: number | null };
    assert.deepEqual({ ...gLegacy }, { budget_custom: 0, turn_budget_custom: 0, max_rounds: null });
    const gCustom = upgraded.prepare('SELECT budget_custom, turn_budget_custom, max_rounds FROM groups WHERE id = ?').get('g-custom') as { budget_custom: number; turn_budget_custom: number; max_rounds: number | null };
    assert.deepEqual({ ...gCustom }, { budget_custom: 1, turn_budget_custom: 1, max_rounds: null });
    const uRow = upgraded.prepare('SELECT description FROM users WHERE id = ?').get('u-owner') as { description: string };
    assert.equal(uRow.description, '');
    const fk = upgraded.prepare('PRAGMA foreign_key_check').all();
    assert.equal(fk.length, 0);
    upgraded.close();
  });

  test('unavailable placeholder models do not short-circuit ensureModels, and cached node models return without RPC', async () => {
    const { client: bob } = await addMemberUser('bob-placeholder');
    const { ws, nodeId, agent } = await pairAndConnect(bob);
    try {
      await new Promise(r => setTimeout(r, 80));
      // Simulate Hub receiving only unavailable DeepSeek placeholders (no available runtime yet).
      h.srv.nodes.setModels(nodeId, {
        models: [{ id: 'deepseek-flash', model: 'deepseek-flash', runtime: 'claude-code:deepseek', provider: 'DeepSeek', client: 'Claude Code · DeepSeek', efforts: [], defaultEffort: '' }],
        runtimes: [{ runtime: 'claude-code:deepseek', label: 'Claude Code · DeepSeek', available: false, reason: '未配置' }],
      });
      // ensureModels must NOT short-circuit on unavailable placeholders; it queries the node and gets live claude-code.
      const ensured = await h.srv.nodes.ensureModels(nodeId);
      assert.ok(ensured?.runtimes.some(r => r.available), 'ensureModels should fetch live catalog when cache has no available runtime');

      // Once cached with an available runtime, GET /api/nodes/:id/models returns cached immediately.
      const res = await bob.req('GET', `/api/nodes/${nodeId}/models`);
      assert.equal(res.status, 200);
      assert.ok(res.data.runtimes.some((r: any) => r.available));
    } finally {
      agent.dispose();
      ws.close();
    }
  });

  test('remote triage skips when owner hits personal groupBudgetUsd cap, and mid-flight disconnect does not wake offline owner', async () => {
    const { client: bob } = await addMemberUser('bob-cap-triage');
    const ownerAdapter = new FakeAdapter(() => reply('ok'));
    let triageCount = 0;
    let holdTriage: (() => void) | null = null;

    const { ws, nodeId, agent } = await pairAndConnect(bob, {
      adapter: ownerAdapter,
      triage: () => async () => {
        triageCount++;
        if (holdTriage) {
          await new Promise<void>(r => { const prev = holdTriage!; holdTriage = () => { prev(); r(); }; });
        }
        return { join: false, reason: '闲聊', costUsd: 0 };
      },
    });
    try {
      // Create group with remote owner having a $1 cap; add Hub owner so there are 2 humans.
      const gr = await bob.req('POST', '/api/groups', {
        name: '预算与断连旁听测试',
        owner: { def: 'captain', nodeId, groupBudgetUsd: 1 },
      });
      assert.equal(gr.status, 200, JSON.stringify(gr.data));
      const gid = gr.data.group.id as string;
      const hubOwnerId = ((await bob.req('GET', '/api/users')).data.users as { id: string; role: string }[]).find(u => u.role === 'owner')!.id;
      await bob.req('POST', `/api/groups/${gid}/members`, { userIds: [hubOwnerId] });

      // 1. Mid-flight disconnect during triage.run must NOT wake the offline owner or post an offline error notice.
      holdTriage = () => {};
      await bob.req('POST', `/api/groups/${gid}/messages`, { body: '测试飞行中断连' });
      await h.until(async () => triageCount === 1);
      ws.close();
      await new Promise(r => setTimeout(r, 150));
      const msgs = (await bob.req('GET', `/api/groups/${gid}/messages?limit=50`)).data.messages as { body: string }[];
      assert.equal(msgs.some(m => m.body.includes('不在线')), false, 'mid-flight triage disconnect should not spam offline notice');
      assert.equal(ownerAdapter.turns.length, 0);

      // 2. Reconnect, spend past the owner's $1 cap via an explicit @mention, then un-@ chat must NOT trigger triage.
      const conn2 = await pairAndConnect(bob, {
        adapter: new FakeAdapter(async function* () {
          yield { type: 'text_delta', text: '完成' };
          yield { type: 'result', text: '完成', costUsd: 1.5, durationMs: 5, isError: false };
        }),
        triage: () => async () => { triageCount++; return { join: true, reason: 'should not run', costUsd: 0.1 }; },
      });
      try {
        const gr2 = await bob.req('POST', '/api/groups', {
          name: '超个人上限不触发旁听',
          owner: { def: 'captain', nodeId: conn2.nodeId, groupBudgetUsd: 1 },
        });
        const gid2 = gr2.data.group.id as string;
        const ownerName = gr2.data.group.members.find((m: any) => m.kind === 'agent').name as string;
        await bob.req('POST', `/api/groups/${gid2}/members`, { userIds: [hubOwnerId] });
        await bob.req('POST', `/api/groups/${gid2}/messages`, { body: `@${ownerName} 跑一轮花掉上限` });
        await h.idle(gid2);
        const beforeTriage = triageCount;
        await bob.req('POST', `/api/groups/${gid2}/messages`, { body: '现在应该不再触发远程旁听' });
        await new Promise(r => setTimeout(r, 180));
        assert.equal(triageCount, beforeTriage, 'triage should not run once owner hits groupBudgetUsd cap');
      } finally {
        conn2.agent.dispose();
        conn2.ws.close();
      }
    } finally {
      agent.dispose();
      ws.close();
    }
  });

  test('Hub /api/lark and /doc/import are owner-only (remote colleagues cannot borrow Hub lark-cli)', async () => {
    const { client: bob, user: bobUser } = await addMemberUser('bob-lark');
    const gr = await h.owner.req('POST', '/api/groups', { name: '飞书隔离测试' });
    const gid = gr.data.group.id as string;
    await h.owner.req('POST', `/api/groups/${gid}/members`, { userIds: [bobUser.id] });

    const larkRes = await bob.req('GET', '/api/lark');
    assert.equal(larkRes.status, 200);
    assert.equal(larkRes.data.available, false);

    const impRes = await bob.req('POST', `/api/groups/${gid}/doc/import`, { url: 'https://example.feishu.cn/docx/abc' });
    assert.equal(impRes.status, 403);
  });

  test('remote node owner can save a group-only AI member straight to their own node (personal)', async () => {
    const { client: bob, user: bobUser } = await addMemberUser('bob-save');
    let askedCreate = false;
    const ownerAdapter = new FakeAdapter(async function* (req) {
      if (!askedCreate) {
        askedCreate = true;
        await callTool(req, 'create_member', {
          name: '协议专员',
          description: '校验 protobuf 变更',
          instructions: '只读审查 proto 协议变更',
          model: 'claude-sonnet-5.5',
          effort: 'medium',
          access: 'read',
          reason: '需要专人校验协议',
        });
      }
      yield* reply('已提议新建协议专员');
    });
    const { ws, nodeId, agent } = await pairAndConnect(bob, { adapter: ownerAdapter });
    try {
      const gr = await bob.req('POST', '/api/groups', {
        name: '远程保存成员测试',
        owner: { def: 'captain', nodeId },
      });
      assert.equal(gr.status, 200, JSON.stringify(gr.data));
      const gid = gr.data.group.id as string;
      const hubOwnerId = ((await bob.req('GET', '/api/users')).data.users as { id: string; role: string }[]).find(u => u.role === 'owner')!.id;
      await bob.req('POST', `/api/groups/${gid}/members`, { userIds: [hubOwnerId] });

      // Trigger Bob's remote owner AI to propose creating a group-only specialist, then Bob approves it.
      await bob.req('POST', `/api/groups/${gid}/messages`, { body: '@Captain 请新建一个协议专员' });
      const card = await h.until(async () => {
        const list = (await bob.req('GET', `/api/groups/${gid}/approvals`)).data.approvals as any[];
        return list.find(a => a.kind === 'member');
      });
      assert.equal((await bob.req('POST', `/api/approvals/${card.id}`, { allow: true })).status, 200);
      await h.idle(gid);

      const gAfter = (await bob.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
      const created = gAfter.members.find((m: any) => m.name === '协议专员');
      assert.ok(created, 'approved specialist should join group');
      assert.equal(created.def?.scope, 'group');
      assert.equal(created.agentOwnerId, bobUser.id);

      // Hub owner cannot save Bob's remote AI member (403).
      const ownerTry = await h.owner.req('POST', `/api/groups/${gid}/members/${created.id}/save`, {
        scope: 'personal',
        fileId: 'proto-spec',
      });
      assert.equal(ownerTry.status, 403);

      // Bob cannot save a remote AI member to Hub global (400).
      const wrongScope = await bob.req('POST', `/api/groups/${gid}/members/${created.id}/save`, {
        scope: 'global',
        fileId: 'proto-spec',
      });
      assert.equal(wrongScope.status, 400);

      // Bob saves it to his own node (`personal`) → Hub forwards `defs.write` to Bob's node and links it.
      const ok = await bob.req('POST', `/api/groups/${gid}/members/${created.id}/save`, {
        scope: 'personal',
        fileId: 'proto-spec',
      });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      const updated = ok.data.group.members.find((m: any) => m.id === created.id);
      assert.equal(updated.def.scope, 'personal');

      // Verify the file was written onto Bob's node (accessible via /api/defs/file?scope=personal&nodeId=...).
      const readBack = await bob.req('GET', `/api/defs/file?scope=personal&nodeId=${encodeURIComponent(nodeId)}&id=proto-spec`);
      assert.equal(readBack.status, 200, JSON.stringify(readBack.data));
      assert.match(readBack.data.content, /只读审查 proto 协议变更/);
    } finally {
      agent.dispose();
      ws.close();
    }
  });
}

test('findAntigravityApp & checkLocalEnv surface actionable agy CLI install hint when only Desktop App is installed', async () => {
  // 1. Platform path detection
  assert.equal(
    findAntigravityApp({
      platform: 'win32',
      home: 'C:\\Users\\demo',
      env: { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' },
      exists: p => p.endsWith('Programs\\Antigravity\\Antigravity.exe') || p.endsWith('Programs/Antigravity/Antigravity.exe'),
    }),
    join('C:\\Users\\demo\\AppData\\Local', 'Programs', 'Antigravity', 'Antigravity.exe'),
  );
  assert.equal(
    findAntigravityApp({
      platform: 'darwin',
      home: '/Users/demo',
      env: {},
      exists: p => p === '/Applications/Antigravity.app',
    }),
    '/Applications/Antigravity.app',
  );
  assert.match(agyInstallCommand('win32'), /install\.ps1/);
  assert.match(agyInstallCommand('darwin'), /install\.sh/);

  // 2. checkLocalEnv marks acp:antigravity as installed=true, ok=false (warning) with desktop path + CLI install command
  const dir = mkTmp('agentchat-env-agy-');
  const catalog = new ModelCatalog({ detect: false });
  const envWin = await checkLocalEnv(catalog, dir, {
    probe: false,
    platform: 'win32',
    findAntigravityApp: () => 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe',
  });
  const agyWin = envWin.agents.find(a => a.id === 'acp:antigravity');
  assert.ok(agyWin);
  assert.equal(agyWin.installed, true);
  assert.equal(agyWin.ok, false);
  assert.equal(agyWin.path, 'C:\\Users\\demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe');
  assert.match(agyWin.detail, /Antigravity 桌面应用/);
  assert.match(agyWin.detail, /install\.ps1/);

  const envMac = await checkLocalEnv(catalog, dir, {
    probe: false,
    platform: 'darwin',
    findAntigravityApp: () => '/Applications/Antigravity.app',
  });
  const agyMac = envMac.agents.find(a => a.id === 'acp:antigravity');
  assert.ok(agyMac);
  assert.equal(agyMac.installed, true);
  assert.equal(agyMac.ok, false);
  assert.match(agyMac.detail, /install\.sh/);
});

test('LocalOps manages per-computer UI themes & color mode locally without Hub', async () => {
  const dir = mkTmp('agentchat-local-themes-');
  const builtinDir = join(dir, 'builtin-themes');
  const installDir = join(dir, 'installed-themes');
  mkdirSync(join(builtinDir, 'harbor'), { recursive: true });
  writeFileSync(join(builtinDir, 'harbor', 'theme.json'), JSON.stringify({
    id: 'harbor', name: '海港', version: '1.0.0', scheme: 'light', modes: ['light', 'dark'],
    layout: { groupList: 'conversations', groupHeader: 'crew', messages: 'bubbles', attention: ['crew', 'inbox'], inspector: 'tabs', tasks: 'lanes', statusBar: false },
    options: [],
  }));
  writeFileSync(join(builtinDir, 'harbor', 'theme.css'), ':root { --ac-bg: #fff; }\n');

  const prefs = new FileModelPrefs(dir);
  const catalog = new ModelCatalog({ detect: false });
  const themes = new ThemeLibrary(builtinDir, installDir);
  const ops = createLocalOps({ catalog, adapters: {}, prefs, dataDir: dir, themes, probe: false });

  const initial = ops.getThemes();
  assert.equal(initial.themes.length, 1);
  assert.equal(initial.themes[0]!.id, 'harbor');
  assert.equal(initial.picked, null);
  assert.equal(initial.colorMode, 'system');
  assert.equal(initial.configured, false, 'fresh install without ui-prefs.json reports configured=false for upgrade migration');

  // Persist local color mode & theme choice in ~/.agentchat/ui-prefs.json
  assert.deepEqual(ops.setColorMode('dark'), { colorMode: 'dark' });
  const afterPick = ops.setTheme({ id: 'harbor', options: {} });
  assert.equal(afterPick.picked?.id, 'harbor');
  assert.equal(afterPick.colorMode, 'dark');
  assert.equal(afterPick.configured, true);

  // Install a custom zip theme locally & remove it
  const zip = zipSync({
    'theme.json': strToU8(JSON.stringify({
      id: 'my-neon', name: '霓虹', version: '1.0.0', scheme: 'dark',
      layout: { groupList: 'conversations', groupHeader: 'crew', messages: 'bubbles', attention: ['crew', 'inbox'], inspector: 'tabs', tasks: 'lanes', statusBar: false },
      options: [],
    })),
    'theme.css': strToU8(':root { --ac-bg: #111; }\n'),
  });
  const data = Buffer.from(zip).toString('base64');
  const dry = ops.installTheme({ name: 'my-neon.zip', data, dryRun: true }) as { theme: { id: string }; exists: string | null };
  assert.equal(dry.theme.id, 'my-neon');
  assert.equal(dry.exists, null);

  const installed = ops.installTheme({ name: 'my-neon.zip', data }) as { theme: { id: string }; themes: { id: string }[] };
  assert.equal(installed.theme.id, 'my-neon');
  assert.ok(installed.themes.some(t => t.id === 'my-neon'));

  const removed = ops.removeTheme('my-neon');
  assert.ok(!removed.themes.some(t => t.id === 'my-neon'));
});

test('createLocalUiHandler serves UI & local themes strictly from disk and only forwards /api/* & external URLs', async () => {
  const dir = mkTmp('agentchat-local-ui-');
  const webDir = join(dir, 'web');
  const builtinThemes = join(dir, 'builtin-themes');
  const installThemes = join(dir, 'installed-themes');
  const mkManifest = (id: string) => JSON.stringify({
    id, name: id, version: '1.0.0', scheme: 'light',
    layout: { groupList: 'conversations', groupHeader: 'crew', messages: 'bubbles', attention: ['crew'], inspector: 'tabs', tasks: 'lanes', statusBar: false },
  });
  mkdirSync(join(webDir, 'assets'), { recursive: true });
  mkdirSync(join(builtinThemes, 'harbor'), { recursive: true });
  mkdirSync(join(builtinThemes, 'corrupt'), { recursive: true });
  mkdirSync(join(builtinThemes, 'partial'), { recursive: true });
  mkdirSync(join(installThemes, 'harbor'), { recursive: true });
  mkdirSync(join(installThemes, 'corrupt'), { recursive: true });
  mkdirSync(join(installThemes, 'partial'), { recursive: true });
  mkdirSync(join(installThemes, 'evil'), { recursive: true });

  writeFileSync(join(webDir, 'index.html'), '<!doctype html><html><body>LOCAL-NODE-UI</body></html>');
  writeFileSync(join(webDir, 'assets', 'app-abc.js'), 'console.log("local");');
  writeFileSync(join(builtinThemes, 'harbor', 'theme.json'), mkManifest('harbor'));
  writeFileSync(join(builtinThemes, 'harbor', 'theme.css'), '/* builtin */');
  writeFileSync(join(builtinThemes, 'harbor', 'only-in-builtin.txt'), 'builtin-only');
  writeFileSync(join(installThemes, 'harbor', 'theme.json'), mkManifest('harbor'));
  writeFileSync(join(installThemes, 'harbor', 'theme.css'), '/* installed-override */');
  writeFileSync(join(builtinThemes, 'corrupt', 'theme.json'), mkManifest('corrupt'));
  writeFileSync(join(builtinThemes, 'corrupt', 'theme.css'), '/* builtin-valid */');
  writeFileSync(join(installThemes, 'corrupt', 'theme.json'), mkManifest('wrong-id'));
  writeFileSync(join(installThemes, 'corrupt', 'theme.css'), '/* should-be-skipped */');
  writeFileSync(join(builtinThemes, 'partial', 'theme.json'), mkManifest('partial'));
  writeFileSync(join(builtinThemes, 'partial', 'theme.css'), '/* builtin-partial-fallback */');
  writeFileSync(join(installThemes, 'partial', 'theme.json'), '{"id":"partial"}');
  writeFileSync(join(installThemes, 'partial', 'theme.css'), '/* half-baked-should-skip */');
  writeFileSync(join(installThemes, 'evil', 'theme.json'), mkManifest('evil'));
  writeFileSync(join(installThemes, 'evil', 'theme.css'), '@import url("https://evil.example/a.css");');

  const passthroughCalls: { url: string; noRedirect?: boolean }[] = [];
  const handler = createLocalUiHandler({
    webDir,
    builtinThemesDir: builtinThemes,
    installThemesDir: installThemes,
    isOurOrigin: o => o === 'http://remote-hub:8787',
    passthrough: async (req, pOpts) => {
      passthroughCalls.push({ url: req.url, noRedirect: pOpts?.noRedirect });
      if (req.url.endsWith('/api/redir-302')) return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8787/api/setup' } });
      if (req.url.endsWith('/api/redir-throw')) throw new Error('Redirect was cancelled');
      if (req.url.endsWith('/api/not-mod')) return new Response(null, { status: 304 });
      return new Response(JSON.stringify({ proxied: req.url }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });

  // 1. Root & SPA routes come 100% from local webDir (never touch remote Hub)
  const rRoot = await handler(new Request('http://remote-hub:8787/'));
  assert.equal(rRoot.status, 200);
  assert.match(await rRoot.text(), /LOCAL-NODE-UI/);
  assert.equal(rRoot.headers.get('cache-control'), 'no-store');
  assert.match(rRoot.headers.get('content-security-policy') ?? '', /ws:\/\/remote-hub:8787/);

  const rSpa = await handler(new Request('http://remote-hub:8787/join/ABC123'));
  assert.equal(rSpa.status, 200);
  assert.match(await rSpa.text(), /LOCAL-NODE-UI/);

  // 2. Hashed static asset served locally with immutable cache; missing asset returns 404 (not Hub, not HTML)
  const rAsset = await handler(new Request('http://remote-hub:8787/assets/app-abc.js'));
  assert.equal(rAsset.status, 200);
  assert.match(await rAsset.text(), /local/);
  assert.match(rAsset.headers.get('cache-control') ?? '', /immutable/);

  const rMissing = await handler(new Request('http://remote-hub:8787/assets/stale-hub-hash.js'));
  assert.equal(rMissing.status, 404);

  // 3. Path traversal & non-GET blocked locally (cannot read files outside webDir)
  writeFileSync(join(dir, 'secret.txt'), 'TOP-SECRET');
  assert.equal((await handler(new Request('http://remote-hub:8787/assets/%2e%2e%2fsecret.txt'))).status, 400);
  assert.equal((await handler(new Request('http://remote-hub:8787/%2e%2e/secret.txt'))).status, 404);
  assert.equal((await handler(new Request('http://remote-hub:8787/', { method: 'POST' }))).status, 405);

  // 4. Local themes lock onto valid installDir (no mixing files from builtinDir), ignore invalid manifest id, block unsafe CSS
  const rTheme = await handler(new Request('http://remote-hub:8787/themes/harbor/theme.css?v=1'));
  assert.equal(rTheme.status, 200);
  assert.match(await rTheme.text(), /installed-override/);
  assert.match(rTheme.headers.get('content-security-policy') ?? '', /default-src 'none'/);

  // Valid installed override locks the theme root: missing sibling file must NOT leak from builtinDir.
  assert.equal((await handler(new Request('http://remote-hub:8787/themes/harbor/only-in-builtin.txt'))).status, 404);

  // Broken/mismatched or half-baked (missing layout) manifest in installDir is ignored (falls back to valid builtinDir).
  const rCorruptFallback = await handler(new Request('http://remote-hub:8787/themes/corrupt/theme.css'));
  assert.equal(rCorruptFallback.status, 200);
  assert.match(await rCorruptFallback.text(), /builtin-valid/);
  const rPartialFallback = await handler(new Request('http://remote-hub:8787/themes/partial/theme.css'));
  assert.equal(rPartialFallback.status, 200);
  assert.match(await rPartialFallback.text(), /builtin-partial-fallback/);

  const rEvilTheme = await handler(new Request('http://remote-hub:8787/themes/evil/theme.css'));
  assert.equal(rEvilTheme.status, 200);
  assert.match(await rEvilTheme.text(), /没有通过检查/);

  assert.equal((await handler(new Request('http://remote-hub:8787/themes/nonexistent/theme.css'))).status, 404);
  assert.equal(passthroughCalls.length, 0, 'ZERO UI or theme requests should ever hit remote Hub');

  // 5. Pure data /api/* passes through with noRedirect=true and blocks 30x redirects with 502 (allowing 304); external URLs pass through normally
  const rApi = await handler(new Request('http://remote-hub:8787/api/groups'));
  assert.equal(rApi.status, 200);
  const rRedir302 = await handler(new Request('http://remote-hub:8787/api/redir-302'));
  assert.equal(rRedir302.status, 502);
  const rRedirThrow = await handler(new Request('http://remote-hub:8787/api/redir-throw', { method: 'POST' }));
  assert.equal(rRedirThrow.status, 502);
  const r304 = await handler(new Request('http://remote-hub:8787/api/not-mod'));
  assert.equal(r304.status, 304);
  const rExt = await handler(new Request('https://example.com/pic.png'));
  assert.equal(rExt.status, 200);
  assert.deepEqual(passthroughCalls, [
    { url: 'http://remote-hub:8787/api/groups', noRedirect: true },
    { url: 'http://remote-hub:8787/api/redir-302', noRedirect: true },
    { url: 'http://remote-hub:8787/api/redir-throw', noRedirect: true },
    { url: 'http://remote-hub:8787/api/not-mod', noRedirect: true },
    { url: 'https://example.com/pic.png', noRedirect: undefined },
  ]);
});

test('localOps persists folderNav (default tree) and railCollapsed alongside theme and colorMode', async () => {
  const dir = mkTmp('agentchat-uiprefs-');
  const prefs = new FileModelPrefs(dir);
  const catalog = new ModelCatalog({ detect: false });
  const localOps = createLocalOps({ catalog, adapters: {}, prefs, dataDir: dir });

  // Defaults: folderNav='tree' (Mode D), railCollapsed=false, configured=false.
  const init = localOps.getThemes();
  assert.equal(init.folderNav, 'tree');
  assert.equal(init.railCollapsed, false);
  assert.equal(init.configured, false);

  // Setting colorMode and theme preserves default folderNav/railCollapsed.
  await localOps.dispatch('setColorMode', { mode: 'dark' });
  await localOps.dispatch('setFolderNav', { mode: 'rail' });
  await localOps.dispatch('setRailCollapsed', { collapsed: true });

  const after = localOps.getThemes();
  assert.equal(after.colorMode, 'dark');
  assert.equal(after.folderNav, 'rail');
  assert.equal(after.railCollapsed, true);
  assert.equal(after.configured, true);

  // Subsequent colorMode change must NOT clobber folderNav or railCollapsed.
  await localOps.dispatch('setColorMode', { mode: 'light' });
  const reloaded = new FileModelPrefs(dir).getUiPrefs();
  assert.equal(reloaded.colorMode, 'light');
  assert.equal(reloaded.folderNav, 'rail');
  assert.equal(reloaded.railCollapsed, true);

  // Invalid folderNav rejected.
  await assert.rejects(() => localOps.dispatch('setFolderNav', { mode: 'pills' }));
});
