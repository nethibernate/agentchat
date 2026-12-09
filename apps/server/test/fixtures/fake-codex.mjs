// A stand-in for `codex app-server` in tests: JSON-RPC over stdio, one scripted turn.
// FAKE_MODE=hang: the turn never finishes until turn/interrupt.
import { createInterface } from 'node:readline';

const mode = process.env.FAKE_MODE ?? '';
let nextId = 1;
const waiting = new Map();
const steers = [];
let tools = [];
let extraRoots = [];
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const notify = (method, params) => send({ method, params });
const ask = (method, params) => new Promise(res => { const id = `srv-${nextId++}`; waiting.set(id, res); send({ id, method, params }); });
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function turn(threadId, turnId) {
  const ids = { threadId, turnId };
  notify('turn/started', { ...ids, turn: { id: turnId } });
  notify('item/started', { ...ids, item: { type: 'agentMessage', id: 'm1', text: '' } });
  notify('item/agentMessage/delta', { ...ids, itemId: 'm1', delta: '正在检查' });
  if (mode === 'hang') return;
  const command = '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command \'npm test\'';
  const cmd = await ask('item/commandExecution/requestApproval', { ...ids, itemId: 'c1', command, startedAtMs: Date.now() });
  if (cmd.decision === 'accept') {
    notify('item/started', { ...ids, item: { type: 'commandExecution', id: 'c1', command, status: 'inProgress' } });
    notify('item/completed', { ...ids, item: { type: 'commandExecution', id: 'c1', command, status: 'completed', exitCode: 0, aggregatedOutput: '12 passing\n' } });
  }
  notify('item/started', { ...ids, item: { type: 'dynamicToolCall', id: 'd1', tool: 'update_task', arguments: { id: 7 }, status: 'inProgress' } });
  const tool = await ask('item/tool/call', { ...ids, callId: 'd1', namespace: null, tool: 'update_task', arguments: { id: 7 } });
  notify('item/completed', { ...ids, item: { type: 'dynamicToolCall', id: 'd1', tool: 'update_task', arguments: { id: 7 }, status: 'completed', success: tool.success } });
  notify('item/started', { ...ids, item: { type: 'fileChange', id: 'f1', status: 'inProgress', changes: [{ path: 'notes.txt', kind: { type: 'add' }, diff: '+hi' }] } });
  const file = await ask('item/fileChange/requestApproval', { ...ids, itemId: 'f1', startedAtMs: Date.now() });
  notify('item/completed', { ...ids, item: { type: 'fileChange', id: 'f1', status: file.decision === 'accept' ? 'completed' : 'declined', changes: [] } });
  await sleep(100); // let a steer arrive
  const text = `cmd=${cmd.decision} file=${file.decision} tool=${tool.contentItems?.[0]?.text} tools=${tools.join(',')} steer=${steers.join('|')} roots=${extraRoots.join(',')}`;
  notify('item/started', { ...ids, item: { type: 'agentMessage', id: 'm2', text: '' } });
  notify('item/agentMessage/delta', { ...ids, itemId: 'm2', delta: text });
  notify('item/completed', { ...ids, item: { type: 'agentMessage', id: 'm2', text } });
  const u = { totalTokens: 1500, inputTokens: 1200, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 300, reasoningOutputTokens: 0 };
  notify('thread/tokenUsage/updated', { ...ids, tokenUsage: { total: u, last: u, modelContextWindow: null } });
  notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', error: null, items: [] } });
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) { waiting.get(msg.id)?.(msg.result ?? {}); waiting.delete(msg.id); return; }
  const reply = result => send({ id: msg.id, result });
  const p = msg.params ?? {};
  switch (msg.method) {
    case 'initialize': return reply({ userAgent: 'fake-codex' });
    case 'initialized': return;
    case 'skills/extraRoots/set': extraRoots = p.extraRoots ?? []; return reply({});
    case 'thread/start':
      tools = (p.dynamicTools ?? []).map(t => `${t.name}:${Object.keys(t.inputSchema?.properties ?? {}).join('+')}`);
      return reply({ thread: { id: 'th-1' }, model: p.model });
    case 'thread/resume':
      if (p.threadId === 'missing') return send({ id: msg.id, error: { code: -32600, message: 'no rollout found for thread' } });
      return reply({ thread: { id: p.threadId }, model: p.model });
    case 'turn/start':
      reply({ turn: { id: 'tu-1', status: 'inProgress', items: [] } });
      void turn(p.threadId, 'tu-1');
      return;
    case 'turn/steer':
      steers.push(p.input?.[0]?.text ?? '');
      return reply({ turnId: p.expectedTurnId });
    case 'turn/interrupt':
      reply({});
      notify('turn/completed', { threadId: p.threadId, turn: { id: p.turnId, status: 'interrupted', error: null, items: [] } });
      return;
    default:
      return send({ id: msg.id, error: { code: -32601, message: `fake: ${msg.method}` } });
  }
});
