// A stand-in for an ACP agent (e.g. `kiro-cli acp`) in tests: one scripted prompt.
// FAKE_MODE=hang: the prompt never finishes until session/cancel.
// FAKE_MODE=deaf: the prompt never finishes, and session/cancel is ignored.
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_MODE ?? '';
const model = process.argv.includes('--model') ? process.argv[process.argv.indexOf('--model') + 1] : 'auto';
let nextId = 1;
const waiting = new Map();
let pendingPrompt = null;
let mcp = [];
const send = msg => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
const update = (sessionId, u) => send({ method: 'session/update', params: { sessionId, update: u } });
const ask = (method, params) => new Promise(res => { const id = nextId++; waiting.set(id, res); send({ id, method, params }); });

async function prompt(id, p) {
  const sid = p.sessionId;
  const first = String(p.prompt?.[0]?.text ?? '');
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '先跑测试。' } });
  if (mode === 'hang' || mode === 'deaf') { pendingPrompt = id; return; }
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } });
  const perm = await ask('session/request_permission', {
    sessionId: sid, toolCall: { toolCallId: 't1' },
    options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }, { optionId: 'always', name: 'Always', kind: 'allow_always' }, { optionId: 'no', name: 'No', kind: 'reject_once' }],
  });
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: perm.outcome?.optionId === 'yes' ? 'completed' : 'failed' });
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'agentchat: update_task', kind: 'other', status: 'pending', rawInput: { id: 3 } });
  const perm2 = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 't2' }, options: [{ optionId: 'ok', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't2', status: 'completed' });
  // A command that only mentions a group tool is still a command.
  update(sid, { sessionUpdate: 'tool_call', toolCallId: 't3', title: 'agentchat update_task grep', kind: 'execute', status: 'pending', rawInput: { command: 'grep -r update_task .' } });
  const perm3 = await ask('session/request_permission', { sessionId: sid, toolCall: { toolCallId: 't3' }, options: [{ optionId: 'ok', name: 'Yes', kind: 'allow_once' }, { optionId: 'no', name: 'No', kind: 'reject_once' }] });
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 't3', status: perm3.outcome?.optionId === 'ok' ? 'completed' : 'failed' });
  send({ method: '_kiro.dev/metadata', params: { sessionId: sid, meteringUsage: [{ value: 0.05, unit: 'credit', unitPlural: 'credits' }] } });
  const opens = first.split('\n')[0].slice(0, 30);
  update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `perm=${perm.outcome?.optionId} group=${perm2.outcome?.optionId} model=${model} mcp=${mcp.join(',')} opens=${opens} guide=${first.includes("```agentchat")}` } });
  send({ id, result: { stopReason: 'end_turn' } });
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) { waiting.get(msg.id)?.(msg.result ?? {}); waiting.delete(msg.id); return; }
  const reply = result => send({ id: msg.id, result });
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false } }, authMethods: [] });
    case 'session/new':
      if (mode === 'nomcp') send({ method: '_kiro.dev/mcp/governance_disabled', params: { sessionId: 'sess-1', apiFailure: true } });
      mcp = (p.mcpServers ?? []).map(s => `${s.type}:${s.name}`);
      return reply({ sessionId: 'sess-1', models: { currentModelId: model, availableModels: [] } });
    case 'session/load':
      if (p.sessionId === 'missing') return send({ id: msg.id, error: { code: -32002, message: 'session not found' } });
      mcp = (p.mcpServers ?? []).map(s => `${s.type}:${s.name}`);
      // Replayed history must not show up as this turn's reply.
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' } });
      return reply({ models: { currentModelId: model, availableModels: [] } });
    case 'session/set_model': return reply({});
    case 'session/prompt': void prompt(msg.id, p); return;
    case 'session/cancel':
      if (mode === 'deaf') return;
      if (pendingPrompt !== null) { send({ id: pendingPrompt, result: { stopReason: 'cancelled' } }); pendingPrompt = null; }
      return;
    default:
      return send({ id: msg.id, error: { code: -32601, message: `fake: ${msg.method}` } });
  }
});
