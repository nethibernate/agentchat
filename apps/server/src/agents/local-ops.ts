import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import {
  COLOR_MODES, DOC_LIMITS, FOLDER_NAV_MODES,
  type ClaudeSubagentCandidate, type ColorMode, type EnvStatus, type FolderNavMode, type LarkFetchResult,
  type ListenModelState, type LocalModelsResult, type LocalThemesResult, type ThemeChoice, type ThemeInfo, type ThemeManifest,
} from '@agentchat/shared';
import type { AgentAdapter } from './adapter.ts';
import type { ModelCatalog } from './catalog.ts';
import { checkLocalEnv } from './env-check.ts';
import { larkCli, larkFetchDoc } from './lark.ts';
import { catalogLookup, fromClaudeSubagent, interpret } from './library.ts';
import { applyTagEdit, listenModelStateOf, triageModelsFor, type ModelPrefsStore } from './node-config.ts';
import { ThemeError, ThemeLibrary } from '../themes.ts';

// Self-contained local node operations (zero Hub round-trip). Used identically by
// Electron's local Hub server (`server.mjs`) and the local node daemon (`node.mjs daemon`)
// so every computer has 100% peer-equal local diagnostics, model management,
// triage preferences, and Claude Code subagent import.

export const tagEditSchema = z.object({
  capability: z.enum(['top', 'strong', 'standard', 'light']).optional(),
  cost: z.enum(['high', 'medium', 'low', 'very-low', 'subscription']).optional(),
  speed: z.enum(['fast', 'medium', 'slow']).optional(),
  context: z.string().max(20).optional(),
  strengths: z.array(z.string().trim().min(1).max(20)).max(12).optional(),
  note: z.string().max(200).optional(),
  ownerUse: z.boolean().optional(),
  reset: z.boolean().optional(),
});

const themeChoiceSchema = z.object({
  id: z.string().max(40),
  options: z.record(z.string(), z.string().max(20)).default({}),
});
const themeInstallSchema = z.object({
  name: z.string().max(200),
  data: z.string().max(8 * 1024 * 1024),
  overwrite: z.boolean().optional(),
  dryRun: z.boolean().optional(),
});
const larkUrlSchema = z.string().trim().url().max(2000).refine(u => /^https:\/\//i.test(u), '只支持 https 链接');

export interface LocalOpsDeps {
  catalog: ModelCatalog;
  adapters: Record<string, AgentAdapter>;
  prefs: ModelPrefsStore;
  dataDir: string;
  themes?: ThemeLibrary;
  probe?: boolean;
  homeDir?: string;   // tests may override homedir() for ~/.claude/agents scan
  extraClaudeDirs?: (origin?: string) => string[]; // optional trusted local dirs (scoped to calling Hub)
}

export interface LocalOps {
  checkEnv(refresh?: boolean, immediate?: boolean): Promise<EnvStatus>;
  getModels(refresh?: boolean, immediate?: boolean): Promise<LocalModelsResult>;
  setModelTags(id: string, body: unknown): LocalModelsResult;
  setListenModel(value: string): ListenModelState;
  listClaudeSubagents(extraDirs?: string[], origin?: string): { candidates: ClaudeSubagentCandidate[] };
  getThemes(): LocalThemesResult;
  setTheme(theme: unknown): LocalThemesResult;
  setColorMode(mode: unknown): { colorMode: ColorMode };
  setFolderNav(mode: unknown): { folderNav: FolderNavMode };
  setRailCollapsed(collapsed: unknown): { railCollapsed: boolean };
  installTheme(rawBody: unknown): { theme: ThemeManifest; exists: ThemeInfo['source'] | null } | { theme: ThemeInfo; themes: ThemeInfo[] };
  removeTheme(id: string): { themes: ThemeInfo[] };
  larkAvailable(): { available: boolean };
  larkFetchDoc(url: string): Promise<LarkFetchResult>;
  reloadPrefs(): void;
  dispatch(op: string, payload?: Record<string, unknown>): Promise<unknown>;
}

export function createLocalOps(deps: LocalOpsDeps): LocalOps {
  const { catalog, adapters, prefs, dataDir } = deps;
  const themes = deps.themes ?? new ThemeLibrary();
  const doProbe = deps.probe !== false;

  const waitCatalog = async (refresh: boolean) => {
    if (!doProbe) return;
    await Promise.race([
      refresh ? catalog.refresh().catch(() => {}) : catalog.refreshIfStale(),
      new Promise<void>(r => { const t = setTimeout(r, refresh ? 20_000 : 8_000); t.unref?.(); }),
    ]);
  };

  const listenState = (): ListenModelState => listenModelStateOf(catalog, adapters, prefs.getListenModel());

  const ops: LocalOps = {
    checkEnv: (refresh = false, immediate = false) => checkLocalEnv(catalog, dataDir, { refresh, probe: doProbe, immediate }),

    getModels: async (refresh = false, immediate = false) => {
      if (!immediate || refresh) await waitCatalog(refresh);
      return { catalog: catalog.snapshot(), listen: listenState() };
    },

    setModelTags: (id: string, rawBody: unknown) => {
      const modelId = z.string().min(1).max(120).parse(id);
      if (!catalog.get(modelId)) throw new Error('没有这个模型');
      const body = tagEditSchema.parse(rawBody);
      applyTagEdit(prefs, modelId, body);
      catalog.notifyChanged();
      return { catalog: catalog.snapshot(), listen: listenState() };
    },

    setListenModel: (rawValue: string) => {
      const value = z.string().max(80).parse(rawValue);
      if (value && value !== 'none' && !triageModelsFor(catalog, adapters).some(m => m.id === value)) {
        throw new Error('这个模型不能用来做旁听判断');
      }
      prefs.setListenModel(value);
      return listenState();
    },

    listClaudeSubagents: (extraDirs?: string[], origin?: string) => {
      const home = deps.homeDir ?? homedir();
      const lookup = catalogLookup(() => catalog.snapshot());
      const dirs = [
        join(home, '.claude', 'agents'),
        ...(extraDirs ?? deps.extraClaudeDirs?.(origin) ?? []).map(d => join(d, '.claude', 'agents')),
      ];
      const seen = new Set<string>();
      const candidates: ClaudeSubagentCandidate[] = [];
      for (const root of dirs) {
        const key = process.platform === 'win32' ? root.toLowerCase() : root;
        if (seen.has(key)) continue;
        seen.add(key);
        let names: string[] = [];
        try { names = readdirSync(root).filter(f => f.endsWith('.md')).sort().slice(0, 100); } catch { continue; }
        for (const f of names) {
          const full = join(root, f);
          const id = basename(f, '.md');
          try {
            const conv = fromClaudeSubagent(readFileSync(full, 'utf8'), id);
            candidates.push({
              source: full, id, content: conv.content, notes: conv.notes,
              def: interpret(id, '', 'personal', null, conv.content, lookup, []),
            });
          } catch { /* skip unreadable file */ }
        }
      }
      return { candidates };
    },

    reloadPrefs: () => {
      catalog.notifyChanged();
    },

    getThemes: (): LocalThemesResult => {
      const ui = prefs.getUiPrefs?.() ?? { theme: null, colorMode: 'system' as ColorMode, folderNav: 'tree' as FolderNavMode, railCollapsed: false, configured: false };
      const picked = ui.theme && themes.get(ui.theme.id) ? ui.theme : null;
      return {
        themes: themes.list(),
        picked,
        colorMode: ui.colorMode,
        folderNav: ui.folderNav,
        railCollapsed: ui.railCollapsed,
        configured: ui.configured,
      };
    },

    setTheme: (rawTheme: unknown): LocalThemesResult => {
      const theme = themeChoiceSchema.nullable().parse(rawTheme);
      if (theme) {
        const bad = themes.validChoice(theme);
        if (bad) throw new Error(bad);
      }
      prefs.setUiTheme?.(theme);
      return ops.getThemes();
    },

    setColorMode: (rawMode: unknown): { colorMode: ColorMode } => {
      const mode = z.enum(COLOR_MODES as [ColorMode, ...ColorMode[]]).parse(rawMode);
      prefs.setUiColorMode?.(mode);
      return { colorMode: mode };
    },

    setFolderNav: (rawMode: unknown): { folderNav: FolderNavMode } => {
      const mode = z.enum(FOLDER_NAV_MODES as [FolderNavMode, ...FolderNavMode[]]).parse(rawMode);
      prefs.setUiFolderNav?.(mode);
      return { folderNav: mode };
    },

    setRailCollapsed: (rawCollapsed: unknown): { railCollapsed: boolean } => {
      const collapsed = z.boolean().parse(rawCollapsed);
      prefs.setUiRailCollapsed?.(collapsed);
      return { railCollapsed: collapsed };
    },

    installTheme: (rawBody: unknown) => {
      const b = themeInstallSchema.parse(rawBody);
      if (!/\.zip$/i.test(b.name)) throw new Error('主题要打包成 .zip');
      const bytes = new Uint8Array(Buffer.from(b.data, 'base64'));
      try {
        if (b.dryRun) {
          const { manifest } = themes.inspectZip(bytes);
          return { theme: manifest, exists: themes.exists(manifest.id) };
        }
        const theme = themes.install(bytes, !!b.overwrite);
        return { theme, themes: themes.list() };
      } catch (e) {
        if (e instanceof ThemeError) throw new Error(e.message);
        throw e;
      }
    },

    removeTheme: (rawId: string) => {
      const id = z.string().min(1).max(40).parse(rawId);
      try {
        themes.remove(id);
      } catch (e) {
        if (e instanceof ThemeError) throw new Error(e.message);
        throw e;
      }
      return { themes: themes.list() };
    },

    larkAvailable: () => ({ available: !!larkCli() }),

    larkFetchDoc: async (rawUrl: string): Promise<LarkFetchResult> => {
      const url = larkUrlSchema.parse(rawUrl);
      const got = await larkFetchDoc(url, deps.homeDir ?? homedir());
      if (got.body.length > DOC_LIMITS.body) {
        throw new Error(`这份飞书文档有 ${got.body.length} 字，超过了 ${DOC_LIMITS.body} 字的上限`);
      }
      return got;
    },

    async dispatch(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
      if (op === 'env') return ops.checkEnv(!!payload.refresh, !!payload.immediate);
      if (op === 'models') return ops.getModels(!!payload.refresh, !!payload.immediate);
      if (op === 'setModelTags') return ops.setModelTags(String(payload.id ?? ''), payload.body);
      if (op === 'setListenModel') return ops.setListenModel(String(payload.value ?? ''));
      if (op === 'claudeSubagents') return ops.listClaudeSubagents(undefined, typeof payload.origin === 'string' ? payload.origin : undefined);
      if (op === 'themes') return ops.getThemes();
      if (op === 'setTheme') return ops.setTheme(payload.theme ?? null);
      if (op === 'setColorMode') return ops.setColorMode(payload.mode);
      if (op === 'setFolderNav') return ops.setFolderNav(payload.mode);
      if (op === 'setRailCollapsed') return ops.setRailCollapsed(payload.collapsed);
      if (op === 'installTheme') return ops.installTheme(payload.body);
      if (op === 'removeTheme') return ops.removeTheme(String(payload.id ?? ''));
      if (op === 'larkAvailable') return ops.larkAvailable();
      if (op === 'larkFetchDoc') return ops.larkFetchDoc(String(payload.url ?? ''));
      if (op === 'reloadPrefs') { ops.reloadPrefs(); return { ok: true }; }
      throw new Error(`未知的本机操作：${op}`);
    },
  };

  return ops;
}
