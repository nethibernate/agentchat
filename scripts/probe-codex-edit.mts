// Probe: which way does a Codex model edit files (apply_patch → fileChange items,
// or shell scripts), and does a config override change it?
//   npx tsx scripts/probe-codex-edit.mts <model> [configJson]
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioRpc } from '../apps/server/src/agents/rpc.ts';
import { agentEnv } from '../apps/server/src/agents/env.ts';

const model = process.argv[2];
const config = process.argv[3] ? JSON.parse(process.argv[3]) : undefined;
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
writeFileSync(join(cwd, 'a.txt'), 'hello\n');
const rpc = new StdioRpc('codex', ['app-server'], { cwd, env: agentEnv('codex') });
let done!: (v: any) => void;
const fin = new Promise<any>(r => (done = r));
rpc.onNotification((m, p) => {
  if (m === 'item/started' && !['agentMessage', 'reasoning', 'userMessage'].includes(p.item.type)) console.log('ITEM', p.item.type, JSON.stringify(p.item).slice(0, 250));
  if (m === 'turn/completed') done(p);
});
rpc.onRequest(async (m, p) => {
  console.log('REQUEST', m, JSON.stringify(p).slice(0, 200));
  if (m.endsWith('requestApproval')) return { decision: 'accept' };
  if (m === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null };
  throw new Error('no');
});
await rpc.request('initialize', { clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, 60000);
rpc.notify('initialized', {});
const t = await rpc.request('thread/start', { cwd, model, approvalPolicy: 'untrusted', sandbox: 'workspace-write', ephemeral: true, ...(config ? { config } : {}) }, 90000);
console.log('thread', t.thread.id);
await rpc.request('turn/start', { threadId: t.thread.id, input: [{ type: 'text', text: 'In a.txt, change "hello" to "hello world". Use your normal file editing tool. Then reply "done".', text_elements: [] }], effort: 'low' }, 60000);
const f = await fin;
console.log('TURN', f.turn.status, 'a.txt =', JSON.stringify(readFileSync(join(cwd, 'a.txt'), 'utf8')));
rpc.close();
setTimeout(() => process.exit(0), 1500);
