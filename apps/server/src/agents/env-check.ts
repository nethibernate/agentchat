import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix as pathPosix, win32 as pathWin32 } from 'node:path';
import type { EnvStatus, ToolCheck } from '@agentchat/shared';
import type { ModelCatalog } from './catalog.ts';
import { probeClaude } from './claude-bin.ts';
import { findCli, type CliName } from './cli-bin.ts';
import { agentEnv, type EnvKind } from './env.ts';
import { larkCli } from './lark.ts';

// Local environment & tool diagnostics for the Settings > 本机工具 panel.
// Mirrors AMOTask's detected-agents / detected-tools view while reusing
// ModelCatalog's live probe results to avoid spawning duplicate CLI sessions.

const execVersion = (cmd: string, args: string[], kind: EnvKind, ms = 6000) =>
  new Promise<{ ok: boolean; out: string }>(res => {
    execFile(cmd, args, {
      timeout: ms, windowsHide: true,
      env: agentEnv(kind) as NodeJS.ProcessEnv, maxBuffer: 512 * 1024,
    }, (err, stdout, stderr) => res({ ok: !err, out: (String(stdout) + '\n' + String(stderr)).trim() }));
  });

const firstLine = (s: string) => s.split(/\r?\n/).map(l => l.trim()).find(Boolean) ?? '';

// Detect Antigravity Desktop App so users who only installed the desktop IDE
// (which does not bundle the standalone `agy` CLI) get an actionable hint.
export function findAntigravityApp(opts: {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (p: string) => boolean;
} = {}): string | null {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const exists = opts.exists ?? existsSync;
  const pjoin = platform === 'win32' ? pathWin32.join : pathPosix.join;
  const candidates: string[] = [];
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA ?? pjoin(home, 'AppData', 'Local');
    const programFiles = env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files';
    candidates.push(
      pjoin(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
      pjoin(programFiles, 'Antigravity', 'Antigravity.exe'),
    );
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Antigravity.app',
      pjoin(home, 'Applications', 'Antigravity.app'),
    );
  } else {
    candidates.push(
      '/usr/bin/antigravity',
      '/usr/local/bin/antigravity',
      '/opt/Antigravity/antigravity',
      pjoin(home, '.local', 'bin', 'antigravity'),
    );
  }
  for (const p of candidates) {
    if (p && exists(p)) return p;
  }
  return null;
}

export function agyInstallCommand(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
}

async function checkGit(): Promise<ToolCheck> {
  const r = await execVersion('git', ['--version'], 'git');
  if (!r.ok) {
    return { id: 'git', label: 'Git', installed: false, ok: false, detail: '未找到 git（AI 隔离工作副本与分支合并需要 Git 2.38+）' };
  }
  const m = /git version\s+(\d+(?:\.\d+)*)/i.exec(r.out);
  const ver = m?.[1] ?? firstLine(r.out);
  return { id: 'git', label: 'Git', installed: true, ok: true, version: ver, detail: firstLine(r.out) };
}

async function checkLark(): Promise<ToolCheck> {
  const bin = larkCli();
  if (!bin) {
    return { id: 'lark-cli', label: '飞书 CLI（lark-cli）', installed: false, ok: false, optional: true, detail: '未安装（导入飞书文档、群内调飞书工具时才需要）' };
  }
  const r = await execVersion(bin.file, [...bin.prefix, '--version'], 'command');
  const raw = r.ok ? firstLine(r.out) : '';
  const ver = /(\d+(?:\.\d+)+)/.exec(raw)?.[1] ?? (raw || undefined);
  const path = bin.prefix[0] ?? bin.file;
  return { id: 'lark-cli', label: '飞书 CLI（lark-cli）', installed: true, ok: true, version: ver, path, optional: true, detail: '已安装，可供飞书文档导入与群工具使用' };
}

export async function checkLocalEnv(
  catalog: ModelCatalog,
  dataDir: string,
  opts: {
    refresh?: boolean;
    probe?: boolean;
    immediate?: boolean;
    findAntigravityApp?: () => string | null;
    platform?: NodeJS.Platform;
  } = {},
): Promise<EnvStatus> {
  const doProbe = opts.probe !== false;
  const platform = opts.platform ?? process.platform;
  if (opts.refresh && doProbe) {
    await Promise.race([catalog.refresh(), new Promise(r => setTimeout(r, 15_000))]);
  } else if (!opts.immediate) {
    await Promise.race([catalog.ready, new Promise(r => setTimeout(r, 8_000))]);
  }

  const [git, lark, claudeProbe] = doProbe
    ? await Promise.all([checkGit(), checkLark(), probeClaude()])
    : [
      { id: 'git', label: 'Git', installed: true, ok: true, version: 'test', detail: 'git version test' } as ToolCheck,
      { id: 'lark-cli', label: '飞书 CLI（lark-cli）', installed: false, ok: false, optional: true, detail: '未安装' } as ToolCheck,
      null,
    ];

  const snap = catalog.snapshot();
  const byRuntime = new Map(snap.runtimes.map(r => [r.runtime, r]));
  const countModels = (rt: string) => snap.models.filter(m => m.runtime === rt).length;

  const agents: ToolCheck[] = [];

  // 1. Claude Code
  const claudeRt = byRuntime.get('claude-code');
  const claudeModels = countModels('claude-code');
  if (claudeProbe) {
    const loginText = claudeProbe.login === 'subscription' ? '已登录（订阅）'
      : claudeProbe.login === 'apiKey' ? '已配置 API Key / 网关'
      : claudeProbe.login === 'none' ? '未登录'
      : '';
    const sourceText = claudeProbe.desktop ? (claudeProbe.thirdParty ? 'Claude 桌面版（第三方网关）' : 'Claude 桌面版内置') : '本机 CLI';
    const ok = !!claudeRt?.available;
    const detail = !claudeProbe.installed
      ? (claudeProbe.reason ?? '未安装 Claude Code（请安装 claude CLI 或 Claude 桌面版）')
      : !ok
        ? (claudeRt?.reason ?? claudeProbe.reason ?? '不可用')
        : [sourceText, loginText, claudeModels ? `${claudeModels} 个模型` : ''].filter(Boolean).join(' · ');
    agents.push({
      id: 'claude-code', label: 'Claude Code', installed: claudeProbe.installed, ok,
      version: claudeProbe.version ?? claudeRt?.version,
      path: claudeProbe.exe ?? undefined,
      models: claudeModels,
      detail,
    });
  } else if (claudeRt) {
    agents.push({
      id: 'claude-code', label: claudeRt.label, installed: claudeRt.available, ok: claudeRt.available,
      version: claudeRt.version, models: claudeModels,
      detail: claudeRt.available ? `${claudeModels} 个模型` : (claudeRt.reason ?? '不可用'),
    });
  }

  // 2. Codex / Kiro / Antigravity
  const cliRuntimes: { rt: 'codex' | 'acp:kiro' | 'acp:antigravity'; label: string; cli: CliName; envKind: EnvKind }[] = [
    { rt: 'codex', label: 'Codex CLI', cli: 'codex', envKind: 'codex' },
    { rt: 'acp:kiro', label: 'Kiro CLI', cli: 'kiro-cli', envKind: 'acp' },
    { rt: 'acp:antigravity', label: 'Antigravity CLI', cli: 'agy', envKind: 'acp' },
  ];
  for (const { rt, label, cli, envKind } of cliRuntimes) {
    const info = byRuntime.get(rt);
    const n = countModels(rt);
    const binPath = doProbe ? (findCli(cli, { env: agentEnv(envKind) }) ?? undefined) : undefined;
    const desktopApp = rt === 'acp:antigravity' && !binPath
      ? (opts.findAntigravityApp ? opts.findAntigravityApp() : (doProbe ? findAntigravityApp({ platform }) : null))
      : null;
    if (!info) {
      if (desktopApp) {
        agents.push({
          id: rt, label, installed: true, ok: false, path: desktopApp, models: 0, optional: true,
          detail: `已检测到 Antigravity 桌面应用，但协作需要安装独立 CLI（agy，与桌面应用共享账号）。安装命令：${agyInstallCommand(platform)}`,
        });
        continue;
      }
      agents.push({
        id: rt, label, installed: !!binPath, ok: false, path: binPath, optional: true,
        detail: doProbe ? (binPath ? '已找到程序，正在探测可用模型…（冷启动可能需要 10–30 秒，稍后点「重新检测」）' : '正在检测…') : '未启用探测',
      });
      continue;
    }
    const missing = !info.available && /没有安装/.test(info.reason ?? '');
    if (missing && binPath) {
      agents.push({
        id: rt, label: info.label, installed: true, ok: false, version: info.version, path: binPath, models: n, optional: true,
        detail: '已找到程序，正在探测可用模型…（冷启动可能需要 10–30 秒，稍后自动刷新）',
      });
      continue;
    }
    if (missing && !binPath && desktopApp) {
      agents.push({
        id: rt, label: info.label, installed: true, ok: false, path: desktopApp, models: n, optional: true,
        detail: `已检测到 Antigravity 桌面应用，但协作需要安装独立 CLI（agy，与桌面应用共享账号）。安装命令：${agyInstallCommand(platform)}`,
      });
      continue;
    }
    if (missing && !binPath && rt === 'acp:antigravity') {
      agents.push({
        id: rt, label: info.label, installed: false, ok: false, version: info.version, models: n, optional: true,
        detail: `${info.reason ?? '没有安装 agy'}（安装命令：${agyInstallCommand(platform)}）`,
      });
      continue;
    }
    agents.push({
      id: rt, label: info.label, installed: !missing || !!binPath, ok: info.available, version: info.version, path: binPath, models: n, optional: true,
      detail: info.available ? [info.detail, n ? `${n} 个模型` : ''].filter(Boolean).join(' · ') || '可用' : (info.reason ?? '不可用'),
    });
  }

  // 3. DeepSeek & custom OpenAI-compatible APIs
  for (const info of snap.runtimes) {
    if (info.runtime === 'claude-code' || info.runtime === 'codex' || info.runtime === 'acp:kiro' || info.runtime === 'acp:antigravity') continue;
    const n = countModels(info.runtime);
    agents.push({
      id: info.runtime, label: info.label, installed: info.available, ok: info.available, models: n, optional: true,
      detail: info.available ? `${n} 个模型` : (info.reason ?? '未配置'),
    });
  }

  const tools: ToolCheck[] = [
    git,
    { id: 'node', label: 'Node.js 运行时', installed: true, ok: true, version: process.version.replace(/^v/, ''), detail: `内置服务端运行时（${process.platform} ${process.arch}）` },
    lark,
  ];

  return {
    checkedAt: snap.checkedAt ?? Date.now(),
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    dataDir,
    agents,
    tools,
  };
}
