import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import type { GroupTool } from './adapter.ts';
import { agentEnv } from './env.ts';

// Feishu / Lark through the user's own `lark-cli`, run by AgentChat itself.
//
// lark-cli keeps its app secret and user token in the OS credential store of
// the user who ran `lark-cli auth login`. Codex's Windows sandbox runs commands
// as another Windows account (CodexSandboxOffline, no network), so from an
// agent's shell lark-cli always answers token_missing however often the user
// logs in. AgentChat runs as the user: this tool runs lark-cli here, after the
// same approval a shell command would need, so every runtime (Codex, Claude
// Code, ACP, API models) gets the user's Feishu login.

const TIMEOUT_MS = 5 * 60_000;
const MAX_OUT = 30_000;

let found: { file: string; prefix: string[] } | null | undefined;

// The lark-cli program, without a shell: npm's Windows shim (lark-cli.cmd)
// only starts scripts/run.js, which starts bin/lark-cli.exe.
// AGENTCHAT_LARK_CLI: "0" turns the tool off; a path names the program to run.
export function larkCli(): { file: string; prefix: string[] } | null {
  if (found !== undefined) return found;
  found = null;
  const set = process.env.AGENTCHAT_LARK_CLI?.trim();
  if (set === '0' || set === 'off') return found;
  if (set) {
    if (!existsSync(set)) return found;
    // A .js / .mjs script runs under this Node; anything else runs as is.
    return (found = /\.[cm]?js$/i.test(set) ? { file: process.execPath, prefix: [set] } : { file: set, prefix: [] });
  }
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    if (process.platform === 'win32') {
      const exe = join(d, 'node_modules', '@larksuite', 'cli', 'bin', 'lark-cli.exe');
      if (existsSync(join(d, 'lark-cli.cmd')) && existsSync(exe)) return (found = { file: exe, prefix: [] });
      const run = join(d, 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
      if (existsSync(join(d, 'lark-cli.cmd')) && existsSync(run)) return (found = { file: process.execPath, prefix: [run] });
      if (existsSync(join(d, 'lark-cli.exe'))) return (found = { file: join(d, 'lark-cli.exe'), prefix: [] });
    } else if (existsSync(join(d, 'lark-cli'))) {
      return (found = { file: join(d, 'lark-cli'), prefix: [] });
    }
  }
  return found;
}

// How the call reads as a command line (for approvals, the audit log and the step list).
export function larkCommandLine(args: string[]): string {
  return ['lark-cli', ...args.map(a => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "''")}'`))].join(' ');
}

export interface LarkContext {
  cwd: string;
  signal: AbortSignal;
  approve(req: { tool: string; input: Record<string, unknown> }): Promise<{ allow: boolean; message?: string }>;
}

export const LARK_TOOL = 'lark_cli';

export function larkTool(ctx: LarkContext, tag: (n: string) => string): GroupTool | null {
  const cli = larkCli();
  if (!cli) return null;
  return {
    name: LARK_TOOL,
    description: tag(LARK_TOOL) + '飞书 / Lark：以运行 AgentChat 的电脑用户身份运行 lark-cli，用的是用户在本机登录的飞书账号。'
      + '凡是要运行 lark-cli 的地方（包括 lark-* 技能里写的命令）都用这个工具，不要在 shell 里运行 lark-cli：shell 的沙箱看不到用户的飞书登录，只会报 token_missing / 未授权。'
      + 'args 是 lark-cli 之后的参数，按数组逐个传，不经过 shell，不要再加引号，例如 ["docs","+fetch","--as","user","--doc","https://xxx.feishu.cn/wiki/abc"]。'
      + '确实提示需要授权时，用 ["auth","login","--scope","...","--no-wait","--json"] 拿到链接发给用户，等用户授权后再继续。',
    shape: {
      args: z.array(z.string().max(4000)).min(1).max(80).describe('lark-cli 之后的参数，例如 ["docs","+fetch","--doc","<url>"]'),
    },
    async run(input) {
      const args = (input as { args: string[] }).args.map(String);
      if (args[0] === 'lark-cli') args.shift();
      const command = larkCommandLine(args);
      const ok = await ctx.approve({ tool: process.platform === 'win32' ? 'PowerShell' : 'Bash', input: { command } });
      if (!ok.allow) throw new Error(ok.message || '这次 lark-cli 调用没有被批准。');
      return new Promise<string>((resolve, reject) => {
        execFile(cli.file, [...cli.prefix, ...args], {
          cwd: ctx.cwd, env: agentEnv('command'), timeout: TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024,
          windowsHide: true, encoding: 'utf8', signal: ctx.signal,
        }, (err, stdout, stderr) => {
          const out = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n');
          const text = out.length > MAX_OUT ? out.slice(0, MAX_OUT) + `\n…（输出过长，已截断，共 ${out.length} 字）` : out;
          if (!err) return resolve(text || '（没有输出）');
          const code = (err as { code?: unknown }).code;
          const why = (err as { killed?: boolean }).killed ? `超过 ${TIMEOUT_MS / 60_000} 分钟未结束，已停止` : `退出码 ${typeof code === 'number' ? code : String(code ?? '?')}`;
          reject(new Error(`${why}\n${text}`.trim()));
        });
      });
    },
  };
}
