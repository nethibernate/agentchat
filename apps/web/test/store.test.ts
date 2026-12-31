import assert from 'node:assert/strict';
import test from 'node:test';
import type { Group, Member, Message, User } from '@agentchat/shared';

// Capture desktop bridge calls and stub browser globals before importing store.ts.
const badges: number[] = [];
const desktopNotifications: { title: string; body: string; groupId?: string }[] = [];
let openHandler: ((groupId: string) => void) | null = null;

const storage = new Map<string, string>();
const fetchCalls: { url: string; method: string; body?: unknown }[] = [];
let fetchHandler: (url: string, init?: RequestInit) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }> =
  async () => ({ ok: true, status: 200, json: async () => ({}) });

const g = globalThis as Record<string, unknown>;
g.window = {
  dispatchEvent() {},
  addEventListener() {},
  removeEventListener() {},
  agentchat: {
    version: '0.1.3',
    pickFolder: async () => null,
    notify: (n: { title: string; body: string; groupId?: string }) => { desktopNotifications.push(n); },
    setBadge: (count: number) => { badges.push(count); },
    onOpen: (cb: (groupId: string) => void) => { openHandler = cb; },
    getAutoStart: async () => false,
    setAutoStart: async () => false,
    node: { status: async () => null, pair: async () => ({ paired: false, suggestedName: '' }), unpair: async () => ({ paired: false, suggestedName: '' }), disallow: async () => ({ paired: false, suggestedName: '' }) },
  },
};
g.localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => { storage.set(k, v); },
  removeItem: (k: string) => { storage.delete(k); },
};
g.document = { visibilityState: 'visible' };
g.fetch = async (url: string, init?: RequestInit) => {
  fetchCalls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
  return fetchHandler(url, init);
};

const { actions, clientOf, getState } = await import('../src/store.ts');

const okJson = (data: unknown) => Promise.resolve({ ok: true, status: 200, json: async () => data });

const mkUser = (over: Partial<User> = {}): User => ({
  id: 'u1', name: 'alice', role: 'owner', theme: null, colorMode: 'light', ...over,
});

const mkGroup = (id: string, over: Partial<Group> = {}): Group => ({
  id, folderId: null, collabFlow: false, featureBranch: '', name: `群 ${id}`, goal: '', phase: 0,
  createdBy: 'u1', ownerId: null, ownerBy: null, state: 'idle', unread: 0,
  permission: 'default', rules: [], budgetUsd: 20, spentUsd: 0, turnBudgetUsd: 0, rounds: 0, maxRounds: 20,
  ownerInvite: 'allow', ownerCreate: 'approve', listen: true,
  docs: [], worktrees: [], members: [], tasks: [], approvals: [], questions: [],
  decisions: [], queued: [], lastMessage: null, createdAt: 1, ...over,
});

const mkMsg = (id: number, over: Partial<Message> = {}): Message => ({
  id, groupId: 'g1', senderId: 'm1', kind: 'text', body: `msg ${id}`, mentions: [],
  status: 'done', meta: {}, createdAt: 1000 + id, ...over,
});

function reset() {
  fetchCalls.length = 0;
  badges.length = 0;
  desktopNotifications.length = 0;
  storage.clear();
  actions.setMe(null);
}

const mkAgent = (id: string, over: Partial<Member> = {}): Member => ({
  id, kind: 'agent', userId: null, name: id, model: 'claude-sonnet-5.5', runtime: 'claude-code',
  effort: 'medium', state: 'idle', def: null, context: null, duty: '', avatar: '', ...over,
});

test('non-owner skips /api/agent-models on loadAll when no Hub AI exists, and lazy-loads it on group.upserted', async () => {
  reset();
  assert.equal(getState().catalog.loaded, false);
  let catalogHits = 0;
  fetchHandler = async url => {
    if (url === '/api/folders') return okJson({ folders: [] });
    if (url === '/api/recent-dirs') return okJson({ dirs: [] });
    if (url === '/api/groups') return okJson({ groups: [mkGroup('g-remote', { members: [mkAgent('m1', { name: 'remote-ai', nodeId: 'n1' })] })] });
    if (url === '/api/users') return okJson({ users: [] });
    if (url === '/api/notifications') return okJson({ notifications: [], unread: 0 });
    if (url === '/api/agent-models') {
      catalogHits++;
      return okJson({ models: [{ id: 'hub-m', model: 'hub-m', runtime: 'claude-code', provider: 'Anthropic', client: 'Claude Code', efforts: [], defaultEffort: '' }], runtimes: [] });
    }
    return okJson({});
  };
  actions.setMe(mkUser({ role: 'member' }));
  await actions.loadAll();
  assert.equal(catalogHits, 0, 'non-owner with only remote AIs should not fetch Hub catalog on loadAll');
  assert.equal(getState().catalog.loaded, false);

  // WS group.upserted bringing a Hub-local agent (`nodeId: null`) lazily loads Hub catalog once.
  actions.onEvent({
    type: 'group.upserted',
    group: mkGroup('g-hub', { members: [mkAgent('m2', { name: 'hub-ai', nodeId: null })] }),
  });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(catalogHits, 1, 'group.upserted with Hub-local AI should lazily load Hub catalog');
  assert.equal(getState().catalog.loaded, true);
  reset();
});

test('syncGroup merges incremental updates, removes vanished streaming [[PASS]], and refreshes pending questions', async () => {
  reset();
  actions.setMe(mkUser());
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g1', { unread: 1 }) });

  // Seed initial messages: #1 done, #2 pending ask_human, #3 streaming (will finish), #4 streaming (will [[PASS]] vanish).
  fetchHandler = async url => {
    if (url === '/api/groups/g1/messages?limit=100') {
      return okJson({
        messages: [
          mkMsg(1, { body: '历史消息' }),
          mkMsg(2, { body: '要不要方案 A？', meta: { question: { id: 'q1', askerId: 'm1', question: '方案？', options: [{ label: 'A' }, { label: 'B' }], multi: false, toIds: [], state: 'pending' } } }),
          mkMsg(3, { body: '正在写', status: 'streaming' }),
          mkMsg(4, { body: '旁听中', status: 'streaming' }),
        ],
      });
    }
    return okJson({});
  };
  await actions.openGroup('g1');
  assert.equal(getState().messages['g1']?.length, 4);

  // Reconnect sync: should query from minMutable - 1 = 1 (covering #2 pending question & #3/#4 streaming).
  fetchCalls.length = 0;
  fetchHandler = async url => {
    if (url === '/api/groups/g1/messages?after=1&limit=200') {
      return okJson({
        messages: [
          mkMsg(2, { body: '要不要方案 A？', meta: { question: { id: 'q1', askerId: 'm1', question: '方案？', options: [{ label: 'A' }, { label: 'B' }], multi: false, toIds: [], state: 'answered', answer: { choices: [0], text: 'A', by: 'alice', at: 2000 } } } }),
          mkMsg(3, { body: '已完成实现', status: 'done' }),
          // #4 vanished ([[PASS]] deleted on server)
          mkMsg(5, { body: '离线期间的新消息' }),
        ],
      });
    }
    return okJson({});
  };
  await actions.syncGroup('g1');
  assert.ok(fetchCalls.some(c => c.url === '/api/groups/g1/messages?after=1&limit=200'));

  const after = getState().messages['g1']!;
  assert.deepEqual(after.map(m => m.id), [1, 2, 3, 5], 'should drop vanished streaming #4 while keeping #1 and merging #2,#3,#5');
  assert.equal(after.find(m => m.id === 2)?.meta.question?.state, 'answered');
  assert.equal(after.find(m => m.id === 3)?.status, 'done');
  assert.equal(after.find(m => m.id === 3)?.body, '已完成实现');
  assert.ok(fetchCalls.some(c => c.url === '/api/groups/g1/read' && (c.body as { messageId: number }).messageId === 5));
});

test('syncGroup skips covering very old streaming (>180 back) and falls back cleanly on truncated=true', async () => {
  reset();
  actions.setMe(mkUser());
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g1') });

  fetchHandler = async url => {
    if (url === '/api/groups/g1/messages?limit=100') {
      return okJson({
        messages: [
          mkMsg(10, { body: '长任务审批中', status: 'streaming' }),
          mkMsg(220, { body: '最新消息' }),
        ],
      });
    }
    return okJson({});
  };
  await actions.openGroup('g1');

  // Gap is 220 - 9 = 211 >= 180 -> must catch up from lastId=220 rather than after=9.
  fetchCalls.length = 0;
  fetchHandler = async url => {
    if (url === '/api/groups/g1/messages?after=220&limit=200') {
      return okJson({ messages: [mkMsg(221, { body: '续接消息' })] });
    }
    return okJson({});
  };
  await actions.syncGroup('g1');
  assert.ok(fetchCalls.some(c => c.url === '/api/groups/g1/messages?after=220&limit=200'));
  assert.deepEqual(getState().messages['g1']?.map(m => m.id), [10, 220, 221]);

  // When server signals truncated=true, syncGroup falls back to tail limit=100 and sets hasMore.
  fetchCalls.length = 0;
  fetchHandler = async url => {
    if (url.includes('after=')) return okJson({ messages: [], truncated: true });
    if (url === '/api/groups/g1/messages?limit=100') {
      return okJson({ messages: [mkMsg(400), mkMsg(401)] });
    }
    return okJson({});
  };
  await actions.syncGroup('g1');
  assert.deepEqual(getState().messages['g1']?.map(m => m.id), [400, 401]);
  assert.equal(getState().hasMore['g1'], false);
});

test('syncGroup never downgrades a live answered question back to pending', async () => {
  reset();
  actions.setMe(mkUser());
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g1') });

  fetchHandler = async () => okJson({
    messages: [
      mkMsg(2, { meta: { question: { id: 'q2', askerId: 'm1', question: 'Q', options: [{ label: 'A' }], multi: false, toIds: [], state: 'pending' } } }),
    ],
  });
  await actions.openGroup('g1');

  // While syncGroup's HTTP response is in flight, a WS update settles #2 to 'answered'.
  fetchHandler = async () => {
    actions.onEvent({
      type: 'message.updated',
      message: mkMsg(2, { meta: { question: { id: 'q2', askerId: 'm1', question: 'Q', options: [{ label: 'A' }], multi: false, toIds: [], state: 'answered', answer: { choices: [0], text: 'A', by: 'alice', at: 2000 } } } }),
    });
    return okJson({
      messages: [mkMsg(2, { meta: { question: { id: 'q2', askerId: 'm1', question: 'Q', options: [{ label: 'A' }], multi: false, toIds: [], state: 'pending' } } })],
    });
  };
  await actions.syncGroup('g1');
  assert.equal(getState().messages['g1']?.[0]?.meta.question?.state, 'answered');
});

test('loadOlder prepends deduplicated history and clears loadingOlder on error', async () => {
  reset();
  actions.setMe(mkUser());
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g1') });

  const page = Array.from({ length: 100 }, (_, i) => mkMsg(101 + i));
  fetchHandler = async url => {
    if (url === '/api/groups/g1/messages?limit=100') return okJson({ messages: page });
    if (url === '/api/groups/g1/messages?before=101&limit=100') {
      return okJson({ messages: [mkMsg(99), mkMsg(100), mkMsg(101)] }); // includes overlapping #101
    }
    return okJson({});
  };
  await actions.openGroup('g1');
  assert.equal(getState().hasMore['g1'], true);

  await actions.loadOlder('g1');
  assert.equal(getState().messages['g1']?.length, 102);
  assert.equal(getState().messages['g1']?.[0]?.id, 99);
  assert.equal(getState().hasMore['g1'], false);
  assert.equal(getState().loadingOlder['g1'], false);

  // Network error on loadOlder clears loadingOlder without throwing or corrupting messages.
  fetchHandler = async url => {
    if (url === '/api/groups/g2/messages?limit=100') return okJson({ messages: Array.from({ length: 100 }, (_, i) => mkMsg(201 + i, { groupId: 'g2' })) });
    return Promise.reject(new Error('offline'));
  };
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g2') });
  await actions.openGroup('g2');
  await actions.loadOlder('g2');
  assert.equal(getState().loadingOlder['g2'], false);
  assert.equal(getState().messages['g2']?.length, 100);
});

test('setMe(null) clears state and resets desktop badge to 0; desktop.onOpen holds pendingOpenGroup until loadAll', async () => {
  reset();
  actions.setMe(mkUser());
  actions.onEvent({ type: 'group.upserted', group: mkGroup('g1') });
  // Open g1 so watching('g1') is true (avoids spawning an 8s toast timer in Node).
  fetchHandler = async () => okJson({ messages: [mkMsg(1)] });
  await actions.openGroup('g1');

  actions.onEvent({
    type: 'notification.created',
    notification: { id: 10, groupId: 'g1', messageId: 1, kind: 'mention', title: 't', body: 'b', read: false, createdAt: 1 },
  });
  // Duplicate notification id is ignored.
  actions.onEvent({
    type: 'notification.created',
    notification: { id: 10, groupId: 'g1', messageId: 1, kind: 'mention', title: 't', body: 'b', read: false, createdAt: 1 },
  });
  assert.equal(getState().unreadNotes, 1);
  assert.equal(badges.at(-1), 1);

  // Sign out resets unreadNotes -> desktop.setBadge(0).
  actions.setMe(null);
  assert.equal(getState().unreadNotes, 0);
  assert.equal(getState().groups.length, 0);
  assert.equal(badges.at(-1), 0);

  // Desktop asks to open g2 before loadAll() completes.
  assert.ok(openHandler);
  openHandler!('g2');
  actions.setMe(mkUser());
  fetchHandler = async url => {
    if (url === '/api/folders') return okJson({ folders: [{ id: 'f1', name: '核心', sortOrder: 1, createdAt: 1 }] });
    if (url === '/api/recent-dirs') return okJson({ dirs: [] });
    if (url === '/api/groups') return okJson({ groups: [mkGroup('g1'), mkGroup('g2', { folderId: 'f1' })] });
    if (url === '/api/users') return okJson({ users: [] });
    if (url === '/api/notifications') return okJson({ notifications: [], unread: 0 });
    if (url === '/api/agent-models') return okJson({ models: [], runtimes: [] });
    if (url === '/api/groups/g2/messages?limit=100') return okJson({ messages: [mkMsg(1, { groupId: 'g2' })] });
    return okJson({});
  };
  await actions.loadAll();
  assert.equal(getState().activeGroup, 'g2');

  // An invalid pendingOpenGroup id is cleared after loadAll() and not carried to later loads.
  actions.setMe(null);
  openHandler!('g-missing');
  actions.setMe(mkUser());
  await actions.loadAll();
  assert.equal(getState().activeGroup, null);
  fetchHandler = async url => {
    if (url === '/api/folders') return okJson({ folders: [{ id: 'f1', name: '核心', sortOrder: 1, createdAt: 1 }] });
    if (url === '/api/recent-dirs') return okJson({ dirs: [] });
    if (url === '/api/groups') return okJson({ groups: [mkGroup('g-missing')] });
    if (url === '/api/users') return okJson({ users: [] });
    if (url === '/api/notifications') return okJson({ notifications: [], unread: 0 });
    return okJson({ messages: [] });
  };
  await actions.loadAll();
  assert.equal(getState().activeGroup, null, 'stale pendingOpenGroup must not survive past the first loadAll()');
});

test('quote and mention prepend @author once, focus composer, and clientOf formats labels', () => {
  reset();
  const focus0 = getState().composerFocus;
  actions.mention('g1', '服务器开发');
  assert.equal(getState().drafts['g1'], '@服务器开发 ');
  assert.equal(getState().composerFocus, focus0 + 1);
  // Mentioning again must not duplicate @服务器开发.
  actions.mention('g1', '服务器开发');
  assert.equal(getState().drafts['g1'], '@服务器开发 ');
  assert.equal(getState().composerFocus, focus0 + 2);
  // Prefixing existing draft keeps the typed text intact (and inserts a blank line before block Markdown).
  actions.setDraft('g1', '要包含已退款');
  actions.mention('g1', '服务器开发');
  assert.equal(getState().drafts['g1'], '@服务器开发 要包含已退款');
  actions.setDraft('g1', '# 需求\n\n- 第一项');
  actions.mention('g1', '服务器开发');
  assert.equal(getState().drafts['g1'], '@服务器开发\n\n# 需求\n\n- 第一项');
  actions.setDraft('g1', '- 列表项');
  actions.quote('g1', '> 引用内容', '小助');
  assert.equal(getState().drafts['g1'], '@小助\n\n- 列表项\n\n> 引用内容\n\n');

  // CJK prefix member ("服务器" vs "服务器开发"): existing "@服务器开发" must NOT block mentioning "服务器".
  actions.onEvent({
    type: 'group.upserted',
    group: mkGroup('g1', { members: [mkAgent('m1', { name: '服务器' }), mkAgent('m2', { name: '服务器开发' })] }),
  });
  actions.setDraft('g1', '@服务器开发 一起看');
  actions.mention('g1', '服务器');
  assert.equal(getState().drafts['g1'], '@服务器 @服务器开发 一起看');

  actions.setDraft('g1', '');
  actions.quote('g1', '> line 1', '小助');
  assert.equal(getState().drafts['g1'], '@小助\n\n> line 1\n\n');
  // Quoting again for the same author must not duplicate @小助.
  actions.quote('g1', '> line 2', '小助');
  assert.equal(getState().drafts['g1'], '@小助\n\n> line 1\n\n> line 2\n\n');

  assert.equal(clientOf({ name: '审校', runtime: 'claude-code', def: { id: 'rev', scope: 'global', description: '', access: 'read', modelId: 'opus', avatar: '' } }), 'opus · 只读');
  assert.equal(clientOf({ name: 'api:ds', runtime: 'api:ds' }), 'API');
  assert.equal(clientOf({ name: 'unknown-codex', runtime: 'codex' }), 'Codex CLI');
  reset();
});

test('groupLimits loads in loadAll, updates on group-limits.updated event, and resets on setMe(null)', async () => {
  reset();
  actions.setMe(mkUser());
  fetchHandler = async url => {
    if (url === '/api/folders') return okJson({ folders: [] });
    if (url === '/api/recent-dirs') return okJson({ dirs: [] });
    if (url === '/api/groups') return okJson({ groups: [] });
    if (url === '/api/users') return okJson({ users: [] });
    if (url === '/api/notifications') return okJson({ notifications: [], unread: 0 });
    if (url === '/api/settings/group-limits') return okJson({ limits: { budgetUsd: 60, turnBudgetUsd: 12, maxRounds: 35 } });
    if (url === '/api/agent-models') return okJson({ models: [], runtimes: [] });
    return okJson({});
  };
  await actions.loadAll();
  assert.deepEqual(getState().groupLimits, { budgetUsd: 60, turnBudgetUsd: 12, maxRounds: 35 });

  actions.onEvent({ type: 'group-limits.updated', limits: { budgetUsd: 0, turnBudgetUsd: 8, maxRounds: 50 } });
  assert.deepEqual(getState().groupLimits, { budgetUsd: 0, turnBudgetUsd: 8, maxRounds: 50 });

  reset();
  assert.deepEqual(getState().groupLimits, { budgetUsd: 20, turnBudgetUsd: 5, maxRounds: 20 });
});
