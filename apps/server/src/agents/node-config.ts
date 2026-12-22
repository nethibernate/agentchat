import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { AgentModel, ColorMode, FolderNavMode, ListenModelState, ModelTags, ThemeChoice } from '@agentchat/shared';
import type { AgentAdapter } from './adapter.ts';
import { runtimeKind, type ModelCatalog } from './catalog.ts';
import { pickAutoTriageModel, type TagOverrides } from './model-meta.ts';
import { adapterTriage, apiTriage, claudeTriage, type Triage } from './triage.ts';

// Per-computer local preferences stored in ~/.agentchat/ so every node (whether
// acting as a standalone Hub or connected to a colleague's Hub) owns its own
// model tags, "owner may use" switches, and listening-triage model preference.

export const nodeHomeDir = () => resolve(process.env.AGENTCHAT_HOME ?? join(homedir(), '.agentchat'));

export interface UiPrefs {
  theme: ThemeChoice | null;
  colorMode: ColorMode;
  folderNav: FolderNavMode;
  railCollapsed: boolean;
  configured: boolean;
}

export interface ModelPrefsStore {
  getTagOverrides(): TagOverrides;
  setTagOverrides(next: TagOverrides): void;
  getListenModel(): string;
  setListenModel(value: string): void;
  getUiPrefs?(): UiPrefs;
  setUiTheme?(theme: ThemeChoice | null): void;
  setUiColorMode?(mode: ColorMode): void;
  setUiFolderNav?(mode: FolderNavMode): void;
  setUiRailCollapsed?(collapsed: boolean): void;
}

export class FileModelPrefs implements ModelPrefsStore {
  private tagsFile: string;
  private listenFile: string;
  private uiFile: string;

  constructor(
    dir: string,
    private legacy?: {
      getTags?: () => string | null;
      getListen?: () => string | null;
    },
  ) {
    this.tagsFile = join(dir, 'model-tags.json');
    this.listenFile = join(dir, 'listen-model.json');
    this.uiFile = join(dir, 'ui-prefs.json');
  }

  getTagOverrides(): TagOverrides {
    try {
      if (existsSync(this.tagsFile)) {
        const raw = JSON.parse(readFileSync(this.tagsFile, 'utf8'));
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as TagOverrides) : {};
      }
      const seeded = this.legacy?.getTags?.();
      if (seeded) {
        const raw = JSON.parse(seeded);
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as TagOverrides) : {};
      }
    } catch { /* corrupt file falls back to defaults */ }
    return {};
  }

  setTagOverrides(next: TagOverrides): void {
    mkdirSync(dirname(this.tagsFile), { recursive: true });
    writeFileSync(this.tagsFile, JSON.stringify(next, null, 2));
  }

  getListenModel(): string {
    try {
      if (existsSync(this.listenFile)) {
        const raw = JSON.parse(readFileSync(this.listenFile, 'utf8')) as { value?: unknown };
        return typeof raw?.value === 'string' ? raw.value : '';
      }
      return this.legacy?.getListen?.() ?? '';
    } catch {
      return '';
    }
  }

  setListenModel(value: string): void {
    mkdirSync(dirname(this.listenFile), { recursive: true });
    writeFileSync(this.listenFile, JSON.stringify({ value }, null, 2));
  }

  getUiPrefs(): UiPrefs {
    try {
      if (existsSync(this.uiFile)) {
        const raw = JSON.parse(readFileSync(this.uiFile, 'utf8')) as {
          theme?: unknown;
          colorMode?: unknown;
          folderNav?: unknown;
          railCollapsed?: unknown;
        };
        const colorMode: ColorMode = raw?.colorMode === 'light' || raw?.colorMode === 'dark' ? raw.colorMode : 'system';
        const folderNav: FolderNavMode = raw?.folderNav === 'rail' ? 'rail' : 'tree';
        const railCollapsed = raw?.railCollapsed === true;
        const t = raw?.theme as { id?: unknown; options?: unknown } | null | undefined;
        const theme: ThemeChoice | null = t && typeof t === 'object' && typeof t.id === 'string'
          ? {
            id: t.id,
            options: t.options && typeof t.options === 'object' && !Array.isArray(t.options)
              ? Object.fromEntries(Object.entries(t.options as Record<string, unknown>).filter(([, v]) => typeof v === 'string') as [string, string][])
              : {},
          }
          : null;
        return { theme, colorMode, folderNav, railCollapsed, configured: true };
      }
    } catch { /* corrupt file falls back to defaults */ }
    return { theme: null, colorMode: 'system', folderNav: 'tree', railCollapsed: false, configured: false };
  }

  private writeUiPrefs(next: Omit<UiPrefs, 'configured'>): void {
    mkdirSync(dirname(this.uiFile), { recursive: true });
    writeFileSync(this.uiFile, JSON.stringify(next, null, 2));
  }

  setUiTheme(theme: ThemeChoice | null): void {
    const cur = this.getUiPrefs();
    this.writeUiPrefs({ theme, colorMode: cur.colorMode, folderNav: cur.folderNav, railCollapsed: cur.railCollapsed });
  }

  setUiColorMode(colorMode: ColorMode): void {
    const cur = this.getUiPrefs();
    this.writeUiPrefs({ theme: cur.theme, colorMode, folderNav: cur.folderNav, railCollapsed: cur.railCollapsed });
  }

  setUiFolderNav(folderNav: FolderNavMode): void {
    const cur = this.getUiPrefs();
    this.writeUiPrefs({ theme: cur.theme, colorMode: cur.colorMode, folderNav, railCollapsed: cur.railCollapsed });
  }

  setUiRailCollapsed(railCollapsed: boolean): void {
    const cur = this.getUiPrefs();
    this.writeUiPrefs({ theme: cur.theme, colorMode: cur.colorMode, folderNav: cur.folderNav, railCollapsed });
  }
}

export type TagEdit = Partial<ModelTags> & { ownerUse?: boolean; reset?: boolean };

export function applyTagEdit(prefs: ModelPrefsStore, id: string, body: TagEdit): TagOverrides {
  const all = { ...prefs.getTagOverrides() };
  const { reset, ...edit } = body;
  if (reset) delete all[id];
  else all[id] = { ...all[id], ...edit };
  prefs.setTagOverrides(all);
  return all;
}

// Available models on this machine that have a live runtime adapter for triage.
export function triageModelsFor(catalog: ModelCatalog, adapters: Record<string, AgentAdapter>): AgentModel[] {
  const snap = catalog.snapshot();
  const rtAvail = new Map(snap.runtimes.map(r => [r.runtime, r.available]));
  return snap.models.filter(m => !!adapters[runtimeKind(m.runtime)] && (rtAvail.get(m.runtime) ?? true));
}

export function resolveListenModel(
  catalog: ModelCatalog,
  adapters: Record<string, AgentAdapter>,
  value: string,
): AgentModel | null {
  if (value === 'none') return null;
  const options = triageModelsFor(catalog, adapters);
  return options.find(m => m.id === value) ?? pickAutoTriageModel(options);
}

export function listenModelStateOf(
  catalog: ModelCatalog,
  adapters: Record<string, AgentAdapter>,
  value: string,
): ListenModelState {
  const options = triageModelsFor(catalog, adapters);
  const eff = resolveListenModel(catalog, adapters, value);
  return {
    value,
    effective: eff?.id ?? null,
    options: options.map(m => ({ id: m.id, client: m.client, tags: m.tags })),
  };
}

export function buildLocalTriage(
  catalog: ModelCatalog,
  adapters: Record<string, AgentAdapter>,
  listenValue: string,
): Triage | null {
  const m = resolveListenModel(catalog, adapters, listenValue);
  if (!m) return null;
  const kind = runtimeKind(m.runtime);
  if (kind === 'claude-code') return claudeTriage(m);
  if (kind === 'api') {
    const cfg = catalog.apiConfig(m.runtime);
    return cfg ? apiTriage(cfg, m) : null;
  }
  const adapter = adapters[kind];
  return adapter ? adapterTriage(adapter, m) : null;
}
