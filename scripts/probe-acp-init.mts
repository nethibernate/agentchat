// Print what an ACP agent says about itself (no prompt is sent).
//   npx tsx scripts/probe-acp-init.ts [command args...]   default: kiro-cli acp --agent-engine v2
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioRpc } from '../apps/server/src/agents/rpc.ts';
import { agentEnv } from '../apps/server/src/agents/env.ts';

const [cmd, ...args] = process.argv.length > 2 ? process.argv.slice(2) : ['kiro-cli', 'acp', '--agent-engine', 'v2'];
const cwd = mkdtempSync(join(tmpdir(), 'agentchat-probe-'));
const rpc = new StdioRpc(cmd!, args, { cwd, env: agentEnv('acp') });
rpc.onNotification((m, p) => console.log('notify', m, JSON.stringify(p).slice(0, 600)));
const init = await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agentchat', version: '0.1' } }, 60000);
console.log('initialize:', JSON.stringify(init, null, 1).slice(0, 3000));
const s = await rpc.request('session/new', { cwd, additionalDirectories: [], mcpServers: [] }, 120000);
console.log('session/new keys:', Object.keys(s), 'models:', JSON.stringify(s.models)?.slice(0, 400));
rpc.close();
setTimeout(() => process.exit(0), 2000);
