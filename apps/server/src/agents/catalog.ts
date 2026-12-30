import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { ACP_AGENTS } from './acp.ts';
import { findClaude, listClaudeModels, probeClaude } from './claude-bin.ts';
import { findCli, shellSafeCommand, winNeedsShell } from './cli-bin.ts';
import { AGENT_MODELS, type AgentModel, type Catalog, type ModelPrice, type Runtime, type RuntimeInfo } from '@agentchat/shared';
import { StdioRpc } from './rpc.ts';
import { agentEnv, registerSecret, type EnvKind } from './env.ts';
import { DEEPSEEK_PRICES, withTags, type TagOverrides } from './model-meta.ts';

// Which models can join a group, discovered from what is installed:
//   Claude Code — local `claude` CLI or Claude Desktop built-in (`supportedModels`, fallback AGENT_MODELS)
//   Codex       — `codex app-server` model/list
//   Kiro        — `kiro-cli chat --list-models`
//   Antigravity — `agy acp`, the model and thinking-level options of a new session
//   API models  — <dataDir>/api-models.json, available when their key env var is set

export interface ApiModelConfig {
  name: string;          // member name, e.g. "grok-4"
  baseUrl: string;       // OpenAI-compatible, e.g. https://api.x.ai/v1
  apiKeyEnv: string;     // e.g. XAI_API_KEY
  model: string;         // model id sent to the API
  provider?: string;
  efforts?: string[];    // sent as reasoning_effort when set
  vision?: boolean;      // true when this OpenAI-compatible model accepts image_url content blocks
  price?: ModelPrice;    // optional USD per 1M tokens for budget tracking
  contextWindow?: number; // optional context window size in tokens
}

export interface CatalogOptions {
  detect: boolean;              // false in tests
  apiConfigFile?: string;
  apiConfigFiles?: string[];    // checked in order (first wins on duplicate name)
  extra?: AgentModel[];         // tests add models for other runtimes
  overrides?: () => TagOverrides; // your edits to model tags and "owner may use"
}

export const runtimeKind = (r: Runtime): 'claude-code' | 'codex' | 'acp' | 'api' =>
  r === 'codex' ? r : (r.split(':')[0] as 'claude-code' | 'acp' | 'api');

const DEEPSEEK_KEY = 'DEEPSEEK_API_KEY';
registerSecret(DEEPSEEK_KEY);

// DeepSeek two ways: inside Claude Code (its full tool set, against DeepSeek's
// Anthropic-compatible endpoint) and through AgentChat's own API adapter.
// Listed without a key too, as unavailable, so you can see how to turn them on.
function deepseek(hasClaudeExe = true): { models: AgentModel[]; runtimes: RuntimeInfo[] } {
  const has = !!process.env[DEEPSEEK_KEY];
  const claudeOk = has && hasClaudeExe;
  const claudeWhy = !has
    ? { reason: `没有设置环境变量 ${DEEPSEEK_KEY}` }
    : !hasClaudeExe
      ? { reason: '没有安装 Claude Code（Claude Code · DeepSeek 需要本机安装 claude CLI 或 Claude 桌面版）' }
      : {};
  const apiWhy = has ? {} : { reason: `没有设置环境变量 ${DEEPSEEK_KEY}` };
  const runtimes: RuntimeInfo[] = [
    { runtime: 'claude-code:deepseek', label: 'Claude Code · DeepSeek', available: claudeOk, ...claudeWhy },
    { runtime: 'api:deepseek', label: 'DeepSeek API', available: has, ...apiWhy },
  ];
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  const models: AgentModel[] = [];
  for (const [model, label] of [['deepseek-flash', 'DeepSeek V4.1 Flash'], ['deepseek-v4-pro', 'DeepSeek V4 Pro']] as const) {
    models.push({ id: model, model: `${model}[1m]`, runtime: 'claude-code:deepseek', provider: 'DeepSeek', client: 'Claude Code · DeepSeek', efforts, defaultEffort: 'high', note: label, price: DEEPSEEK_PRICES[model] });
    models.push({ id: `${model}-api`, model, runtime: 'api:deepseek', provider: 'DeepSeek', client: 'DeepSeek API', efforts: [], defaultEffort: '', note: label, price: DEEPSEEK_PRICES[model] });
  }
  return { models, runtimes };
}

export const DEEPSEEK_API: ApiModelConfig = { name: 'deepseek', baseUrl: 'https://api.deepseek.com', apiKeyEnv: DEEPSEEK_KEY, model: 'deepseek-flash', provider: 'DeepSeek' };

// Probes run with the same environment as the runtime they look for, so they
// find the same program (Codex: PATH without WindowsApps).
const run = (cmd: string, args: string[], ms: number, kind: EnvKind) => new Promise<{ ok: boolean; out: string }>(res => {
  const useShell = winNeedsShell(cmd);
  execFile(shellSafeCommand(cmd, useShell), args, { timeout: ms, windowsHide: true, shell: useShell, env: agentEnv(kind) as NodeJS.ProcessEnv, maxBuffer: 4 * 1024 * 1024 },
    (err, stdout, stderr) => res({ ok: !err, out: String(stdout) + String(stderr) }));
});

export class ModelCatalog {
  private models: AgentModel[] = [];
  private runtimes: RuntimeInfo[] = [];
  private apiConfigs = new Map<string, ApiModelConfig>();
  private refreshSeq = 0;
  private checkedAt = 0;
  private changeListeners = new Set<(snap: Catalog) => void>();
  private probed: {
    claude: { exe: string | null; models: AgentModel[]; info: RuntimeInfo };
    codex: { models: AgentModel[]; info: RuntimeInfo } | null;
    kiro: { models: AgentModel[]; info: RuntimeInfo } | null;
    agy: { models: AgentModel[]; info: RuntimeInfo } | null;
  };
  ready: Promise<void>;

  constructor(private opts: CatalogOptions) {
    if (!opts.detect) {
      this.probed = {
        claude: { exe: 'test', models: [...AGENT_MODELS], info: { runtime: 'claude-code', label: 'Claude Code', available: true } },
        codex: null, kiro: null, agy: null,
      };
    } else {
      const exe = findClaude();
      this.probed = {
        claude: exe
          ? { exe, models: [], info: { runtime: 'claude-code', label: 'Claude Code', available: false, reason: '正在检测本机 Claude Code…' } }
          : { exe: null, models: [], info: { runtime: 'claude-code', label: 'Claude Code', available: false, reason: '没有安装 Claude Code（请安装 claude CLI 或 Claude 桌面版）' } },
        codex: null, kiro: null, agy: null,
      };
    }
    // Build initial snapshot + load api-models.json synchronously right away so
    // api:* models are usable immediately and missing Claude is never falsely advertised.
    this.rebuild(opts.detect);
    this.ready = opts.detect ? this.refresh().catch(() => {}) : Promise.resolve();
  }

  private rebuild(checkApiKeys: boolean): void {
    const { claude, codex, kiro, agy } = this.probed;
    const claudeNames = new Set([...claude.models.map(m => m.id), ...AGENT_MODELS.map(m => m.id)]);
    const kiroModels = (kiro?.models ?? []).map(m => ({
      ...m, id: m.id === 'auto' ? 'kiro' : claudeNames.has(m.id) || m.id.startsWith('codex-') ? `kiro-${m.id}` : m.id,
    }));
    const ds = deepseek(!!claude.exe);
    this.models = [
      ...claude.models, ...ds.models,
      ...(codex?.models ?? []), ...kiroModels, ...(agy?.models ?? []),
      ...(this.opts.extra ?? []),
    ];
    this.runtimes = [
      claude.info, ...ds.runtimes.slice(0, 1),
      ...(codex ? [codex.info] : []),
      ...(kiro ? [kiro.info] : []),
      ...(agy ? [agy.info] : []),
      ...ds.runtimes.slice(1),
    ];
    this.loadApiConfig(checkApiKeys);
  }

  // Subscribe to live catalog updates (e.g. slow CLI probes finishing or local tag edits).
  onChange(cb: (snap: Catalog) => void): () => void {
    this.changeListeners.add(cb);
    return () => { this.changeListeners.delete(cb); };
  }

  notifyChanged(): void {
    if (!this.changeListeners.size) return;
    const snap = this.snapshot();
    for (const cb of this.changeListeners) {
      try { cb(snap); } catch { /* listener error does not break catalog */ }
    }
  }

  // Models carry their tags (defaults + your edits) and whether the owner may use them.
  snapshot(): Catalog {
    const o = this.opts.overrides?.() ?? {};
    return { models: this.models.map(m => withTags(m, o)), runtimes: this.runtimes, ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}) };
  }
  get(name: string): AgentModel | undefined {
    const m = this.models.find(x => x.id === name);
    return m ? withTags(m, this.opts.overrides?.() ?? {}) : undefined;
  }
  apiConfig(runtime: Runtime): ApiModelConfig | undefined {
    const name = runtime.slice('api:'.length);
    return name === 'deepseek' ? DEEPSEEK_API : this.apiConfigs.get(name);
  }

  // Detection can fail for passing reasons (Kiro: "dispatch failure" when its
  // service is briefly unreachable). Look again when asked, at most once a minute.
  private lastRefresh = 0;
  refreshIfStale(): Promise<void> {
    const flaky = this.runtimes.some(r => !r.available && !/没有安装/.test(r.reason ?? ''));
    if (!this.opts.detect || !flaky || Date.now() - this.lastRefresh < 60_000) return this.ready;
    this.ready = this.refresh().catch(() => {});
    return this.ready;
  }

  async refresh(): Promise<void> {
    this.lastRefresh = Date.now();
    const seq = ++this.refreshSeq;
    const apply = (fn: () => void) => {
      if (this.refreshSeq !== seq) return;
      fn();
      this.checkedAt = Date.now();
      this.rebuild(true);
      this.notifyChanged();
    };
    // Publish each runtime as soon as its own probe finishes so a slow CLI
    // (Kiro / Antigravity) never blocks faster runtimes like Claude or Codex.
    await Promise.all([
      this.detectClaude().then(r => apply(() => { this.probed.claude = r; })),
      this.detectCodex().then(r => apply(() => { this.probed.codex = r; })),
      this.detectKiro().then(r => apply(() => { this.probed.kiro = r; })),
      this.detectAntigravity().then(r => apply(() => { this.probed.agy = r; })),
    ]);
  }

  private async detectClaude(): Promise<{ exe: string | null; models: AgentModel[]; info: RuntimeInfo }> {
    const info: RuntimeInfo = { runtime: 'claude-code', label: 'Claude Code', available: false };
    const p = await probeClaude();
    if (!p.installed || !p.exe) return { exe: null, models: [], info: { ...info, reason: p.reason ?? '没有安装 Claude Code' } };
    if (p.login === 'none') return { exe: p.exe, models: [], info: { ...info, ...(p.version ? { version: p.version } : {}), reason: p.reason } };
    let models: AgentModel[] = [];
    let probeErr = '';
    try { models = await listClaudeModels(p.exe); } catch (e) { probeErr = String((e as Error)?.message ?? e).slice(0, 120); }
    // Never fabricate placeholder models when live probing fails — treat Claude Code
    // identically to Codex, Kiro, and Antigravity.
    if (!models.length) {
      return {
        exe: p.exe, models: [],
        info: {
          ...info,
          ...(p.version ? { version: p.version } : {}),
          reason: probeErr ? `无法获取 Claude 模型列表：${probeErr}` : '没有从 Claude Code 读到可用模型',
        },
      };
    }
    const loginLabel = p.login === 'subscription' ? '已登录（订阅）' : p.login === 'apiKey' ? 'API Key / 网关' : undefined;
    return { exe: p.exe, models, info: { ...info, available: true, ...(p.version ? { version: p.version } : {}), ...(loginLabel ? { detail: loginLabel } : {}) } };
  }

  private loadApiConfig(checkKeys: boolean): void {
    const files = [
      ...(this.opts.apiConfigFiles ?? []),
      ...(this.opts.apiConfigFile ? [this.opts.apiConfigFile] : []),
    ].filter((f, i, a) => f && a.indexOf(f) === i);
    const seen = new Set<string>();
    for (const file of files) {
      if (!existsSync(file)) continue;
      let list: ApiModelConfig[] = [];
      try { list = JSON.parse(readFileSync(file, 'utf8')) as ApiModelConfig[]; } catch { continue; }
      if (!Array.isArray(list)) continue;
      for (const c of list) {
        if (!c?.name || seen.has(c.name)) continue;
        seen.add(c.name);
        registerSecret(c.apiKeyEnv);
        const runtime = `api:${c.name}` as Runtime;
        const hasKey = !checkKeys || !!process.env[c.apiKeyEnv];
        this.runtimes = this.runtimes.filter(r => r.runtime !== runtime).concat({
          runtime, label: `API · ${c.provider ?? c.baseUrl}`, available: hasKey, ...(hasKey ? {} : { reason: `没有设置环境变量 ${c.apiKeyEnv}` }),
        });
        this.models = this.models.filter(m => m.id !== c.name);
        if (!hasKey) continue;
        const p = c.price;
        const validPrice = p && [p.inputPerM, p.cachedPerM, p.outputPerM].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0)
          ? { inputPerM: p.inputPerM, cachedPerM: p.cachedPerM, outputPerM: p.outputPerM, ...(p.offPeak === 'deepseek' ? { offPeak: 'deepseek' as const } : {}) } : undefined;
        const cw = typeof c.contextWindow === 'number' && Number.isFinite(c.contextWindow) && c.contextWindow > 0 ? Math.round(c.contextWindow) : undefined;
        const cfg: ApiModelConfig = { ...c, ...(validPrice ? { price: validPrice } : { price: undefined }), ...(cw ? { contextWindow: cw } : { contextWindow: undefined }) };
        this.apiConfigs.set(c.name, cfg);
        this.models.push({
          id: c.name, model: c.model, runtime, provider: c.provider ?? 'API', client: `API · ${c.model}`,
          efforts: c.efforts ?? [], defaultEffort: c.efforts?.[Math.floor((c.efforts.length - 1) / 2)] ?? '',
          ...(validPrice ? { price: validPrice } : {}),
        });
      }
    }
  }

  private async detectCodex(): Promise<{ models: AgentModel[]; info: RuntimeInfo }> {
    const info: RuntimeInfo = { runtime: 'codex', label: 'Codex CLI', available: false };
    const env = agentEnv('codex');
    const cmd = findCli('codex', { env }) ?? 'codex';
    const ver = await run(cmd, ['--version'], 15000, 'codex');
    if (!ver.ok) return { models: [], info: { ...info, reason: '没有安装 Codex CLI' } };
    const version = /(\d+(?:\.\d+)+)/.exec(ver.out)?.[1];
    const rpc = new StdioRpc(cmd, ['app-server'], { env });
    try {
      await rpc.request('initialize', { clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' }, capabilities: { experimentalApi: true, requestAttestation: false } }, 30000);
      rpc.notify('initialized', {});
      const res = await rpc.request<{ data: { model: string; displayName: string; hidden: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string }[] }>('model/list', {}, 30000);
      const models = res.data.filter(m => !m.hidden).map(m => {
        const efforts = m.supportedReasoningEfforts.map(e => e.reasoningEffort);
        const def = efforts.includes('medium') ? 'medium' : m.defaultReasoningEffort;
        return {
          id: `codex-${m.model.replace(/^gpt-/, '')}`, model: m.model, runtime: 'codex' as const, provider: 'OpenAI',
          client: 'Codex CLI', efforts, defaultEffort: def,
        };
      });
      return { models, info: { ...info, ...(version ? { version } : {}), available: models.length > 0, ...(models.length ? {} : { reason: 'Codex 没有返回可用模型' }) } };
    } catch (err) {
      return { models: [], info: { ...info, ...(version ? { version } : {}), reason: `Codex 无法启动：${String((err as Error).message).slice(0, 120)}` } };
    } finally {
      rpc.close();
    }
  }

  // Antigravity lists its models in a session's config options: one entry per
  // model, its thinking levels as efforts. The probe session is closed again.
  private async detectAntigravity(): Promise<{ models: AgentModel[]; info: RuntimeInfo }> {
    const info: RuntimeInfo = { runtime: 'acp:antigravity', label: 'Antigravity CLI', available: false };
    const cfg = ACP_AGENTS.antigravity!;
    const env = agentEnv('acp');
    const cmd = findCli('agy', { env }) ?? cfg.command;
    const ver = await run(cmd, ['--version'], 15000, 'acp');
    if (!ver.ok) return { models: [], info: { ...info, reason: '没有安装 Antigravity CLI（agy）' } };
    const version = /(\d+(?:\.\d+)+)/.exec(ver.out)?.[1];
    const rpc = new StdioRpc(cmd, cfg.args, { cwd: tmpdir(), env });
    try {
      cfg.prepare?.();
      const init = await rpc.request<{ authMethods?: unknown[] }>('initialize', {
        protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'agentchat', title: 'AgentChat', version: '0.1' },
      }, 60000);
      void init;
      type Opt = { id: string; category?: string; currentValue?: string; options?: { value: string; name?: string }[] };
      const s = await rpc.request<{ sessionId: string; configOptions?: Opt[] }>('session/new', { cwd: tmpdir(), mcpServers: [] }, 90000);
      rpc.request('session/close', { sessionId: s.sessionId }, 5000).catch(() => {});
      const of = (c: string) => (s.configOptions ?? []).find(o => (o.category ?? o.id) === c);
      const levels = of('thought_level');
      const efforts = (levels?.options ?? []).map(o => o.value);
      const def = efforts.includes('medium') ? 'medium' : levels?.currentValue ?? '';
      const models: AgentModel[] = (of('model')?.options ?? []).map(o => ({
        id: o.value.startsWith('gemini') ? o.value : `agy-${o.value}`, model: o.value, runtime: 'acp:antigravity', provider: 'Google',
        client: 'Antigravity CLI', efforts, defaultEffort: def,
      }));
      return { models, info: { ...info, ...(version ? { version } : {}), available: models.length > 0, ...(models.length ? {} : { reason: '没有读到 Antigravity 的模型列表' }) } };
    } catch (err) {
      const msg = String((err as Error).message);
      return { models: [], info: { ...info, ...(version ? { version } : {}), reason: /auth|login|sign/i.test(msg) ? 'Antigravity 没有登录：在终端运行 agy 登录一次' : `Antigravity 无法启动：${msg.slice(0, 120)}` } };
    } finally {
      rpc.close();
    }
  }

  private async detectKiro(): Promise<{ models: AgentModel[]; info: RuntimeInfo }> {
    const info: RuntimeInfo = { runtime: 'acp:kiro', label: 'Kiro CLI', available: false };
    const env = agentEnv('acp');
    const cmd = findCli('kiro-cli', { env }) ?? 'kiro-cli';
    let r = await run(cmd, ['chat', '--list-models'], 30000, 'acp');
    if (!r.ok && !/not recognized|ENOENT|找不到/i.test(r.out)) {
      await new Promise(res => setTimeout(res, 3000));
      r = await run(cmd, ['chat', '--list-models'], 30000, 'acp');
    }
    if (!r.ok) return { models: [], info: { ...info, reason: /not recognized|ENOENT|找不到/i.test(r.out) ? '没有安装 Kiro CLI' : `Kiro 无法列出模型：${r.out.trim().slice(0, 120)}` } };
    const models: AgentModel[] = [];
    for (const line of r.out.split(/\r?\n/)) {
      const m = line.match(/^\s*\*?\s*([a-z0-9][\w.-]*)\s+([\d.]+x credits)\s+(.*)$/i);
      if (!m) continue;
      const [, id, credits, desc] = m;
      const provider = /^claude/.test(id!) ? 'Anthropic' : /^gpt/.test(id!) ? 'OpenAI' : /^grok/.test(id!) ? 'xAI' : id === 'auto' ? 'Kiro' : desc!.split(' ')[0]!;
      models.push({ id: id!, model: id === 'auto' ? '' : id!, runtime: 'acp:kiro', provider, client: 'Kiro CLI', efforts: [], defaultEffort: '', note: credits });
    }
    return { models, info: { ...info, available: models.length > 0, ...(models.length ? {} : { reason: '没有读到 Kiro 的模型列表' }) } };
  }
}
