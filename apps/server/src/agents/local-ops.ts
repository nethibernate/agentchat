import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { ClaudeSubagentCandidate, EnvStatus, ListenModelState, LocalModelsResult } from '@agentchat/shared';
import type { AgentAdapter } from './adapter.ts';
import type { ModelCatalog } from './catalog.ts';
import { checkLocalEnv } from './env-check.ts';
import { catalogLookup, fromClaudeSubagent, interpret } from './library.ts';
import { applyTagEdit, listenModelStateOf, triageModelsFor, type ModelPrefsStore } from './node-config.ts';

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

export interface LocalOpsDeps {
  catalog: ModelCatalog;
  adapters: Record<string, AgentAdapter>;
  prefs: ModelPrefsStore;
  dataDir: string;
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
  reloadPrefs(): void;
  dispatch(op: string, payload?: Record<string, unknown>): Promise<unknown>;
}

export function createLocalOps(deps: LocalOpsDeps): LocalOps {
  const { catalog, adapters, prefs, dataDir } = deps;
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

    async dispatch(op: string, payload: Record<string, unknown> = {}): Promise<unknown> {
      if (op === 'env') return ops.checkEnv(!!payload.refresh, !!payload.immediate);
      if (op === 'models') return ops.getModels(!!payload.refresh, !!payload.immediate);
      if (op === 'setModelTags') return ops.setModelTags(String(payload.id ?? ''), payload.body);
      if (op === 'setListenModel') return ops.setListenModel(String(payload.value ?? ''));
      if (op === 'claudeSubagents') return ops.listClaudeSubagents(undefined, typeof payload.origin === 'string' ? payload.origin : undefined);
      if (op === 'reloadPrefs') { ops.reloadPrefs(); return { ok: true }; }
      throw new Error(`未知的本机操作：${op}`);
    },
  };

  return ops;
}
