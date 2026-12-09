import assert from 'node:assert/strict';
import { startServer, type Client } from './helpers.ts';
import { FakeAdapter, reply, type Script } from '../src/agents/fake.ts';
import { LIMITS } from '../src/agents/runner.ts';
import type { AgentModel } from '@agentchat/shared';

export const TEST_MODELS: AgentModel[] = [
  { id: 'codex-test', model: 'gpt-test', runtime: 'codex', provider: 'OpenAI', client: 'Codex CLI', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
  { id: 'kiro-test', model: 'kiro-model', runtime: 'acp:kiro', provider: 'Kiro', client: 'Kiro CLI', efforts: [], defaultEffort: '', note: '1.0x credits' },
  { id: 'api-test', model: 'm1', runtime: 'api:api-test', provider: 'API', client: 'API · m1', efforts: [], defaultEffort: '' },
];

// Shared setup for agent tests: one server with a scripted fake runtime,
// the creator "alice" logged in, and a workspace with two dirs.
export async function agentHarness(opts: { triage?: import('../src/agents/triage.ts').Triage | null } = {}) {
  // Short timings so scheduler rules can be exercised quickly.
  Object.assign(LIMITS, { unclaimedMs: 60, watchdogMs: 40, streamFlushMs: 20, listenDebounceMs: 30 });
  const defaults = { ...LIMITS };
  let script: Script = () => reply('ok');
  const fake = new FakeAdapter((req, n) => script(req, n));
  // Every runtime kind uses the same scripted fake; TEST_MODELS adds members on them.
  const srv = await startServer({ adapters: { 'claude-code': fake, codex: fake, acp: fake, api: fake }, extraModels: TEST_MODELS, triage: opts.triage });
  const owner: Client = srv.client();
  await owner.req('POST', '/api/setup', { name: 'alice', password: 'password123' });
  const wsId = (await owner.req('POST', '/api/workspaces', { name: 'w', dirs: [srv.repo, srv.plain] })).data.workspace.id as string;

  async function until<T>(fn: () => Promise<T | undefined | false>, ms = 4000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 15)); }
    throw new Error('condition not met in time');
  }
  const group = async (gid: string) => (await owner.req('GET', '/api/groups')).data.groups.find((x: any) => x.id === gid);
  const h = {
    srv, owner, fake, wsId, until, group,
    setScript(s: Script) { script = s; },
    reset() { fake.turns = []; fake.compacted = []; fake.compactWait = null; script = () => reply('ok'); Object.assign(LIMITS, defaults); },
    async newGroup(agents: string[], workspaceId = wsId) {
      const g = (await owner.req('POST', '/api/groups', { workspaceId, name: 'g' + Math.random() })).data.group;
      const r = await owner.req('POST', `/api/groups/${g.id}/members`, { agents: agents.map(id => ({ id })) });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const members = r.data.group.members as any[];
      return { id: g.id as string, member: (name: string) => members.find(m => m.name === name) };
    },
    say: (gid: string, body: string) => owner.req('POST', `/api/groups/${gid}/messages`, { body }),
    messages: async (gid: string) => (await owner.req('GET', `/api/groups/${gid}/messages?limit=200`)).data.messages as any[],
    // Approval requests (not in the chat any more), shaped like the old cards: { id, meta: { approval } }.
    cards: async (gid: string) => ((await owner.req('GET', `/api/groups/${gid}/approvals`)).data.approvals as any[]).map(a => ({ id: a.id, meta: { approval: a } })) as any[],
    // Everything settled: no turn running, queued, or waiting on a hand-off timer.
    idle: (gid: string) => until(async () => {
      const g = await group(gid);
      return g.members.every((m: any) => m.state === 'idle') && srv.runner.isQuiet() ? g : undefined;
    }),
  };
  return h;
}
