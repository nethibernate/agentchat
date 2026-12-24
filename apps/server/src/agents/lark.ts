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
  // Optional runner (e.g. delegated to the AI's own host/node). When omitted, runs locally.
  exec?: (args: string[]) => Promise<string>;
}

export const LARK_TOOL = 'lark_cli';

export async function runLarkCommand(args: string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const cli = larkCli();
  if (!cli) throw new Error('这台电脑上没有 lark-cli');
  const r = await runLark(cli, args, cwd, signal);
  const text = [r.stdout, r.stderr].filter(Boolean).join('\n');
  return (text.length > MAX_OUT ? text.slice(0, MAX_OUT) + `\n…（输出过长，已截断，共 ${text.length} 字）` : text) || '（没有输出）';
}

export function larkTool(ctx: LarkContext, tag: (n: string) => string): GroupTool | null {
  if (!ctx.exec && !larkCli()) return null;
  return {
    name: LARK_TOOL,
    description: tag(LARK_TOOL) + '飞书 / Lark：以运行这个 AI 所在电脑的用户身份运行 lark-cli，用的是该电脑登录的飞书账号。'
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
      return ctx.exec ? ctx.exec(args) : runLarkCommand(args, ctx.cwd, ctx.signal);
    },
  };
}

function runLark(cli: { file: string; prefix: string[] }, args: string[], cwd: string, signal?: AbortSignal, timeout = TIMEOUT_MS): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(cli.file, [...cli.prefix, ...args], {
      cwd, env: agentEnv('command'), timeout, maxBuffer: 16 * 1024 * 1024,
      windowsHide: true, encoding: 'utf8', signal,
    }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout: stdout.trim(), stderr: stderr.trim() });
      const out = [stdout.trim(), stderr.trim()].filter(Boolean).join('\n').slice(0, MAX_OUT);
      const code = (err as { code?: unknown }).code;
      const why = (err as { killed?: boolean }).killed ? `超过 ${Math.round(timeout / 1000)} 秒未结束，已停止` : `退出码 ${typeof code === 'number' ? code : String(code ?? '?')}`;
      reject(new Error(`${why}\n${out}`.trim()));
    });
  });
}

// A Feishu document as Markdown, read with the Hub user's Feishu login (a
// person asked for it in the documents pane, so there is no approval step).
export async function larkFetchDoc(url: string, cwd: string): Promise<{ title: string; body: string }> {
  const cli = larkCli();
  if (!cli) throw new Error('这台电脑上没有 lark-cli，读不了飞书文档。可以把内容复制过来，或者上传导出的文件');
  const { stdout: out } = await runLark(cli, ['docs', '+fetch', '--as', 'user', '--doc', url, '--doc-format', 'markdown'], cwd, undefined, 2 * 60_000)
    .catch((e: Error) => {
      throw new Error(/token_missing|auth|授权|login/i.test(e.message)
        ? `运行 AgentChat 的电脑还没有登录飞书（lark-cli auth login），或者没有这份文档的权限。\n${e.message}`
        : `读取飞书文档失败：${e.message}`);
    });
  let data: { data?: { document?: { title?: unknown; content?: unknown } } };
  try { data = JSON.parse(out); } catch { throw new Error(`lark-cli 返回的不是 JSON：${out.slice(0, 300)}`); }
  const doc = data.data?.document;
  if (typeof doc?.content !== 'string') throw new Error(`lark-cli 没有返回文档内容：${out.slice(0, 300)}`);
  return { title: typeof doc.title === 'string' ? doc.title : '', body: doc.content };
}
