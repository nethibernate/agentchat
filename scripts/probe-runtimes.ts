// Probe: talk to `kiro-cli acp` and `codex app-server` directly with a tiny prompt.
//   npx tsx scripts/probe-runtimes.ts kiro|codex [model] [effort]
// Prints capabilities, models and what one "pong" turn streams. Permission
// requests are declined.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioRpc } from '../apps/server/src/agents/rpc.ts';
import { agentEnv } from '../apps/server/src/agents/env.ts';

const which = process.argv[2] ?? 'kiro';
const model = process.argv[3];
const effort = process.argv[4] ?? 'low';
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
const short = (v: unknown, n = 300) => JSON.stringify(v)?.slice(0, n);

async function kiro() {
  const rpc = new StdioRpc('kiro-cli', ['acp', ...(process.env.KIRO_ENGINE ? ['--agent-engine', process.env.KIRO_ENGINE] : [])], { cwd, env: agentEnv('acp') });
  const counts: Record<string, number> = {};
  let text = '';
  rpc.onNotification((m, p) => {
    if (m !== 'session/update') { console.log('notify', m, short(p)); return; }
    const u = p.update;
    counts[u.sessionUpdate] = (counts[u.sessionUpdate] ?? 0) + 1;
    if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text;
    if (u.sessionUpdate === 'usage_update' || u.sessionUpdate === 'tool_call') console.log('  update', short(u, 400));
  });
  rpc.onRequest(async (m, p) => {
    console.log('request', m, short(p, 500));
    if (m === 'session/request_permission') {
      const reject = p.options.find((o: any) => o.kind === 'reject_once') ?? p.options[0];
      return { outcome: { outcome: 'selected', optionId: reject.optionId } };
    }
    throw new Error('not supported');
  });
  const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agentchat', version: '0.1' } }, 60000);
  console.log('initialize:', short({ agentInfo: init.agentInfo, agentCapabilities: init.agentCapabilities, authMethods: init.authMethods?.map((a: any) => a.id) }, 1200));
  const s = await rpc.request('session/new', { cwd, mcpServers: [] }, 120000);
  console.log('session:', s.sessionId);
  console.log('modes:', short(s.modes, 600));
  for (const o of s.configOptions ?? []) console.log('config option:', o.id, o.type, o.currentValue ?? '', '|', short((o.options ?? []).map((x: any) => x.value ?? x.id ?? x.options?.map((y: any) => y.value)), 600));
  if (model) {
    const opt = (s.configOptions ?? []).find((o: any) => /model/i.test(o.id));
    if (opt) console.log('set model:', short(await rpc.request('session/set_config_option', { sessionId: s.sessionId, configId: opt.id, value: model }, 30000), 300));
  }
  const t0 = Date.now();
  const res = await rpc.request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'Reply with exactly the word: pong' }] }, 180000);
  console.log('prompt result:', short(res), `${Date.now() - t0}ms`);
  console.log('reply text:', JSON.stringify(text));
  console.log('update counts:', JSON.stringify(counts));
  rpc.close();
}

async function codex() {
  const rpc = new StdioRpc('codex', ['app-server'], { cwd, env: agentEnv('codex') });
  const seen: Record<string, number> = {};
  let text = '';
  let done!: (v: unknown) => void;
  const turnDone = new Promise(r => (done = r));
  rpc.onNotification((m, p) => {
    seen[m] = (seen[m] ?? 0) + 1;
    if (m === 'item/agentMessage/delta') text += p.delta;
    if (m === 'item/started' || m === 'item/completed') console.log(' ', m, p.item.type, short(p.item, 200));
    if (m === 'thread/tokenUsage/updated') console.log('  usage', short(p.tokenUsage.last));
    if (m === 'error') console.log('  error', short(p, 500));
    if (m === 'turn/completed') done(p);
  });
  rpc.onRequest(async (m, p) => {
    console.log('request', m, short(p, 500));
    if (m.endsWith('requestApproval')) return { decision: 'decline' };
    if (m === 'item/tool/call') return { contentItems: [{ type: 'inputText', text: `called ${p.tool}` }], success: true };
    throw new Error('not supported');
  });
  const init = await rpc.request('initialize', { clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, 60000);
  console.log('initialize:', short(init, 600));
  rpc.notify('initialized', {});
  const models = await rpc.request('model/list', {}, 60000).catch(e => ({ error: String(e) }));
  console.log('models:', short((models.data ?? models.models ?? models)?.map?.((x: any) => `${x.id ?? x.model}${x.supportedReasoningEfforts ? '[' + x.supportedReasoningEfforts.map((e: any) => e.reasoningEffort ?? e).join(',') + ']' : ''}`) ?? models, 1500));
  const t = await rpc.request('thread/start', {
    cwd, model, approvalPolicy: 'untrusted', sandbox: 'workspace-write', ephemeral: true,
    dynamicTools: [{ type: 'function', name: 'update_task', description: '【群工具 update_task】Update a task.', inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } }],
  }, 60000);
  console.log('thread:', t.thread.id, 'model:', t.model, 'effort:', t.reasoningEffort, 'sandbox:', short(t.sandbox));
  const t0 = Date.now();
  await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'Reply with exactly the word: pong', text_elements: [] }], effort }, 60000);
  const fin: any = await turnDone;
  console.log('turn:', fin.turn.status, short(fin.turn.error), `${Date.now() - t0}ms`);
  console.log('reply text:', JSON.stringify(text));
  console.log('notifications:', JSON.stringify(seen));
  rpc.close();
}

(which === 'codex' ? codex() : kiro()).catch(e => { console.error('FAILED:', e.message); process.exit(1); });
