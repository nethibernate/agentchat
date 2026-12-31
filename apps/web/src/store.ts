import { useSyncExternalStore } from 'react';
import { bodyMentionsMember, DEFAULT_GROUP_BUDGET_USD, DEFAULT_THEME, DEFAULT_TURN_BUDGET_USD, MAX_AGENT_ROUNDS, type AgentModel, type AppNotification, type Catalog, type FolderNavMode, type Group, type GroupFolder, type GroupLimitDefaults, type Member, type Message, type NodeInfo, type RecentDir, type ServerEvent, type ColorMode, type ThemeChoice, type ThemeInfo, type ThemeList, type User, type UserInfo } from '@agentchat/shared';
import { api } from './api.ts';
import type { ProcessView } from './Process.tsx';
import type { DiffView } from './Diff.tsx';
import { desktop } from './desktop.ts';

export type { UserInfo } from '@agentchat/shared';

export type ModalKind = 'folder-new' | 'folder-edit' | 'move-folder' | 'group' | 'team' | 'settings' | 'limits' | 'env' | 'update' | 'account' | 'members' | 'permissions' | 'library' | 'models' | 'budget' | 'computers';
// The side panel next to the chat: a turn's steps, a member's turns, a merge's changes, or message search.
export type SideView = ProcessView | DiffView | { kind: 'search' };

export interface Toast {
  id: number;
  groupId?: string;
  modal?: ModalKind;
  title: string;
  body: string;
  kind: 'info' | 'warn' | 'ok';
}

interface State {
  me: User | null;
  folders: GroupFolder[];
  foldersLoaded: boolean;
  recentDirs: RecentDir[];
  groups: Group[];
  users: UserInfo[];
  nodes: NodeInfo[];                      // my computers
  nodeCatalogs: Record<string, Catalog | null>; // what each of my computers can run, as it last said
  messages: Record<string, Message[]>; // by group id, ascending
  hasMore: Record<string, boolean>;    // whether older history may exist for each group
  loadingOlder: Record<string, boolean>;
  activeFolder: string;                   // ALL_FOLDERS or a folder id
  activeGroup: string | null;
  online: boolean;
  toasts: Toast[];
  notifications: AppNotification[];
  unreadNotes: number;
  catalog: Catalog & { loaded: boolean }; // which models can join; detecting Codex/Kiro/Antigravity takes a while
  drafts: Record<string, string>;         // what is typed in each group's composer, not sent yet
  composerFocus: number;                  // bumped when something is put into the composer: it takes focus
  // Looks
  themes: ThemeInfo[];
  defaultTheme: ThemeChoice;              // the creator's pick for everyone who has not picked
  myTheme: ThemeChoice | null;            // this person's pick (null = the default)
  colorMode: ColorMode;                   // light, dark, or follow the computer
  folderNav: FolderNavMode;               // 'tree' (D: collapsible folders in group list, default) | 'rail' (B: expandable left rail)
  railCollapsed: boolean;                 // rail mode only: whether the left folder rail is collapsed
  groupLimits: GroupLimitDefaults;        // server-wide defaults for group budget, turn cap, and autonomous rounds
  // Where things are on screen (shared by the layouts a theme picks)
  modal: ModalKind | null;
  side: SideView | null;
  inbox: boolean;                         // the "待处理" view across all groups is open
  tabs: string[];                         // groups open as tabs (the tab-strip header)
  inspectorOpen: boolean;                 // narrow screens: the side panel shown over the chat
}

// Left-rail filter: show all groups across folders, or a specific folder.
export const ALL_FOLDERS = '__all__';
const FACTORY_GROUP_LIMITS: GroupLimitDefaults = {
  budgetUsd: DEFAULT_GROUP_BUDGET_USD,
  turnBudgetUsd: DEFAULT_TURN_BUDGET_USD,
  maxRounds: MAX_AGENT_ROUNDS,
};

let state: State = {
  me: null, folders: [], foldersLoaded: false, recentDirs: [], groups: [], users: [], nodes: [], nodeCatalogs: {}, messages: {}, hasMore: {}, loadingOlder: {},
  activeFolder: ALL_FOLDERS, activeGroup: null, online: false, toasts: [], notifications: [], unreadNotes: 0,
  catalog: { models: [], runtimes: [], loaded: false },
  drafts: {}, composerFocus: 0,
  themes: [], defaultTheme: DEFAULT_THEME, myTheme: null, colorMode: storedMode(), folderNav: storedFolderNav(), railCollapsed: storedRailCollapsed(), groupLimits: FACTORY_GROUP_LIMITS,
  modal: null, side: null, inbox: false, tabs: [], inspectorOpen: false,
};
// The mode is also kept in this browser, so the login screen and the first
// paint after a reload already use it.
const MODE_KEY = 'agentchat.colorMode';
const FOLDER_NAV_KEY = 'agentchat.folderNav';
const RAIL_COLLAPSED_KEY = 'agentchat.railCollapsed';
function storedMode(): ColorMode {
  try { const v = localStorage.getItem(MODE_KEY); return v === 'light' || v === 'dark' ? v : 'system'; } catch { return 'system'; }
}
function rememberMode(mode: ColorMode) {
  try { localStorage.setItem(MODE_KEY, mode); } catch { /* storage off */ }
}
function storedFolderNav(): FolderNavMode {
  try { const v = localStorage.getItem(FOLDER_NAV_KEY); return v === 'rail' ? 'rail' : 'tree'; } catch { return 'tree'; }
}
function rememberFolderNav(mode: FolderNavMode) {
  try { localStorage.setItem(FOLDER_NAV_KEY, mode); } catch { /* storage off */ }
}
function storedRailCollapsed(): boolean {
  try { return localStorage.getItem(RAIL_COLLAPSED_KEY) === '1'; } catch { return false; }
}
function rememberRailCollapsed(collapsed: boolean) {
  try { localStorage.setItem(RAIL_COLLAPSED_KEY, collapsed ? '1' : '0'); } catch { /* storage off */ }
}

const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => { state = { ...state, ...patch }; listeners.forEach(l => l()); };

// Drafts survive a reload, per account in this browser.
const draftsKey = () => `agentchat.drafts.${state.me?.id ?? ''}`;
const loadDrafts = (): Record<string, string> => {
  try { return JSON.parse(localStorage.getItem(draftsKey()) ?? '{}') as Record<string, string>; } catch { return {}; }
};
let draftTimer: ReturnType<typeof setTimeout> | undefined;
const saveDrafts = () => {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const kept = Object.fromEntries(Object.entries(state.drafts).filter(([, v]) => v.trim()));
    try { localStorage.setItem(draftsKey(), JSON.stringify(kept)); } catch { /* storage full or off */ }
  }, 300);
};

export const useStore = <T,>(sel: (s: State) => T): T =>
  useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => sel(state));
export const getState = () => state;

const upsert = <T extends { id: string }>(list: T[], item: T) =>
  list.some(x => x.id === item.id) ? list.map(x => (x.id === item.id ? item : x)) : [...list, item];

let toastSeq = 0;
const TOAST_MS = 8000;
let localUiConfigured: boolean | null = null;
let catalogLoading = false;

// Block-level Markdown starters must stay at column 0; separate prepended @name with a blank line.
const STARTS_BLOCK_MD = /^(?:#{1,6}\s|[-*+]\s|\d+\.\s|>\s|```|~~~|\|)/;
const prependMention = (draft: string, name: string) =>
  !draft ? `@${name} `
  : STARTS_BLOCK_MD.test(draft.trimStart()) ? `@${name}\n\n${draft}`
  : `@${name} ${draft}`;

export const actions = {
  setMe: (me: User | null) => {
    clearTimeout(draftTimer);
    const localThemes = !!desktop?.local?.themes;
    if (!me) {
      pendingOpenGroup = null;
      set({
        me: null, ...(localThemes ? {} : { myTheme: null }), drafts: {}, folders: [], foldersLoaded: false, recentDirs: [], groups: [], users: [], nodes: [], nodeCatalogs: {},
        messages: {}, hasMore: {}, loadingOlder: {}, notifications: [], unreadNotes: 0,
        groupLimits: FACTORY_GROUP_LIMITS,
        activeFolder: ALL_FOLDERS, activeGroup: null, side: null, inbox: false, tabs: [],
      });
      return;
    }
    if (localThemes) {
      // Desktop node owns its own UI theme & color mode (~/.agentchat/ui-prefs.json);
      // do not let a remote Hub account clobber local appearance. If upgrading from
      // an older version before ui-prefs.json existed, migrate the user's own local
      // server theme/colorMode once.
      set({ me, drafts: loadDrafts() });
      if (localUiConfigured !== true) {
        void (async () => {
          const info = await desktop?.serverInfo?.().catch(() => null);
          if (!info?.isLocal) return;
          if (localUiConfigured === null) {
            const cur = await desktop?.local?.themes?.().catch(() => null);
            if (!cur || cur.configured !== false) { localUiConfigured = true; return; }
            localUiConfigured = false;
          }
          if (localUiConfigured) return;
          let picked = me.theme ?? null;
          let mode = me.colorMode;
          if (me.theme === undefined) {
            const r = await api<{ picked: ThemeChoice | null; colorMode: ColorMode }>('GET', '/api/me/theme').catch(() => null);
            if (r) { picked = r.picked; mode = r.colorMode; }
          }
          if (localUiConfigured) return;
          localUiConfigured = true;
          const finalMode = mode && mode !== 'system' ? mode : storedMode();
          if (picked) {
            set({ myTheme: picked });
            desktop?.local?.setTheme?.(picked).catch(() => {});
          }
          if (finalMode !== 'system') {
            set({ colorMode: finalMode });
            rememberMode(finalMode);
            desktop?.local?.setColorMode?.(finalMode).catch(() => {});
          }
        })();
      }
      return;
    }
    set({ me, myTheme: me.theme ?? null, ...(me.colorMode ? { colorMode: me.colorMode } : {}), drafts: loadDrafts() });
    if (me.colorMode) rememberMode(me.colorMode);
    // Logging in answers with the account only; ask which look it picked.
    if (me.theme === undefined) {
      api<{ picked: ThemeChoice | null; colorMode: ColorMode }>('GET', '/api/me/theme').then(r => { set({ myTheme: r.picked, colorMode: r.colorMode }); rememberMode(r.colorMode); }).catch(() => {});
    }
  },
  setOnline: (online: boolean) => set({ online }),

  // ---- looks ----
  async loadThemes() {
    if (desktop?.local?.themes) {
      const local = await desktop.local.themes();
      const info = await desktop.serverInfo?.().catch(() => null);
      if (local.configured !== false) {
        localUiConfigured = true;
        const folderNav: FolderNavMode = local.folderNav === 'rail' ? 'rail' : local.folderNav === 'tree' ? 'tree' : storedFolderNav();
        const railCollapsed = typeof local.railCollapsed === 'boolean' ? local.railCollapsed : storedRailCollapsed();
        rememberMode(local.colorMode);
        rememberFolderNav(folderNav);
        rememberRailCollapsed(railCollapsed);
        set({ themes: local.themes, myTheme: local.picked, colorMode: local.colorMode, folderNav, railCollapsed });
      } else {
        if (localUiConfigured === null) localUiConfigured = false;
        // Upgrading from an older version without ~/.agentchat/ui-prefs.json:
        // preserve existing localStorage colorMode rather than resetting it to 'system'.
        const savedMode = storedMode();
        set({ themes: local.themes, colorMode: savedMode, folderNav: storedFolderNav(), railCollapsed: storedRailCollapsed() });
        if (!info?.isLocal && savedMode !== 'system') {
          localUiConfigured = true;
          desktop.local.setColorMode?.(savedMode).catch(() => {});
        }
      }
      // Only check defaultTheme on the user's own local server (for browser visitors' default).
      if (info?.isLocal) {
        api<ThemeList>('GET', '/api/themes').then(r => set({ defaultTheme: r.default })).catch(() => {});
      }
      return;
    }
    const r = await api<ThemeList>('GET', '/api/themes');
    set({ themes: r.themes, defaultTheme: r.default });
  },
  // Light, dark or system, for every theme. Shows at once, then saves.
  async setColorMode(mode: ColorMode) {
    const before = state.colorMode;
    set({ colorMode: mode });
    rememberMode(mode);
    if (desktop?.local?.setColorMode) {
      localUiConfigured = true;
      try {
        await desktop.local.setColorMode(mode);
      } catch (e) {
        set({ colorMode: before }); rememberMode(before); throw e;
      }
      if (state.me) {
        const info = await desktop.serverInfo?.().catch(() => null);
        if (info?.isLocal) api('PUT', '/api/me/color-mode', { mode }).catch(() => {});
      }
      return;
    }
    if (!state.me) return;
    try { await api('PUT', '/api/me/color-mode', { mode }); } catch (e) { set({ colorMode: before }); rememberMode(before); throw e; }
  },
  async setFolderNav(mode: FolderNavMode) {
    const before = state.folderNav;
    set({ folderNav: mode });
    rememberFolderNav(mode);
    if (desktop?.local?.setFolderNav) {
      localUiConfigured = true;
      try {
        await desktop.local.setFolderNav(mode);
      } catch (e) {
        set({ folderNav: before }); rememberFolderNav(before); throw e;
      }
    }
  },
  async setRailCollapsed(collapsed: boolean) {
    const before = state.railCollapsed;
    set({ railCollapsed: collapsed });
    rememberRailCollapsed(collapsed);
    if (desktop?.local?.setRailCollapsed) {
      localUiConfigured = true;
      try {
        await desktop.local.setRailCollapsed(collapsed);
      } catch (e) {
        set({ railCollapsed: before }); rememberRailCollapsed(before); throw e;
      }
    }
  },
  async setMyTheme(theme: ThemeChoice | null) {
    const before = state.myTheme;
    set({ myTheme: theme });
    if (desktop?.local?.setTheme) {
      localUiConfigured = true;
      try {
        const r = await desktop.local.setTheme(theme);
        set({ themes: r.themes, myTheme: r.picked });
      } catch (e) {
        set({ myTheme: before }); throw e;
      }
      if (state.me) {
        const info = await desktop.serverInfo?.().catch(() => null);
        if (info?.isLocal) api('PUT', '/api/me/theme', { theme }).catch(() => {});
      }
      return;
    }
    try { await api('PUT', '/api/me/theme', { theme }); } catch (e) { set({ myTheme: before }); throw e; }
  },
  async setDefaultTheme(theme: ThemeChoice) {
    const r = await api<{ default: ThemeChoice }>('PUT', '/api/themes/default', theme);
    set({ defaultTheme: r.default });
  },
  setThemes(themes: ThemeInfo[], def?: ThemeChoice) {
    set({ themes, ...(def ? { defaultTheme: def } : {}) });
  },

  // ---- what is on screen ----
  openModal: (modal: ModalKind) => set({ modal }),
  closeModal: () => set({ modal: null }),
  showSide: (side: SideView | null) => set({ side }),
  openInbox: () => set({ inbox: true, side: null }),
  toggleInspector: (open?: boolean) => set({ inspectorOpen: open ?? !state.inspectorOpen }),
  closeTab(id: string) {
    const tabs = state.tabs.filter(t => t !== id);
    set({ tabs });
    if (state.activeGroup === id) {
      const next = tabs[tabs.length - 1];
      if (next) void actions.openGroup(next); else set({ activeGroup: null });
    }
  },

  setDraft(groupId: string, text: string) {
    set({ drafts: { ...state.drafts, [groupId]: text } });
    saveDrafts();
  },

  // Put @name in front of a group's draft (if not already named) and focus the composer.
  mention(groupId: string, name: string) {
    let draft = state.drafts[groupId] ?? '';
    const allNames = state.groups.find(g => g.id === groupId)?.members.map(m => m.name);
    if (!bodyMentionsMember(draft, name, allNames)) draft = prependMention(draft, name);
    set({ drafts: { ...state.drafts, [groupId]: draft }, composerFocus: state.composerFocus + 1 });
    saveDrafts();
  },

  // Put a quote (a reply passage, a changed line) into a group's composer, with
  // @author in front when the draft does not name them yet. Visible and
  // editable before sending: nothing is added behind the person's back.
  quote(groupId: string, block: string, author?: string) {
    let draft = state.drafts[groupId] ?? '';
    const allNames = state.groups.find(g => g.id === groupId)?.members.map(m => m.name);
    if (author && !bodyMentionsMember(draft, author, allNames)) draft = prependMention(draft, author);
    const head = draft.replace(/\s+$/, '');
    set({ drafts: { ...state.drafts, [groupId]: `${head}${head ? '\n\n' : ''}${block}\n\n` }, composerFocus: state.composerFocus + 1 });
    saveDrafts();
  },

  async loadAll() {
    const [f, g, u, n, rd, gl] = await Promise.all([
      api<{ folders: GroupFolder[] }>('GET', '/api/folders'),
      api<{ groups: Group[] }>('GET', '/api/groups'),
      api<{ users: UserInfo[] }>('GET', '/api/users'),
      api<{ notifications: AppNotification[]; unread: number }>('GET', '/api/notifications'),
      api<{ dirs: RecentDir[] }>('GET', '/api/recent-dirs').catch(() => ({ dirs: [] as RecentDir[] })),
      api<{ limits: GroupLimitDefaults }>('GET', '/api/settings/group-limits').catch(() => null),
    ]);
    const activeFolder = state.activeFolder === ALL_FOLDERS || f.folders.some(x => x.id === state.activeFolder)
      ? state.activeFolder : ALL_FOLDERS;
    // Keep only the active group's cached messages so reconnects do not flash or
    // lose scroll position; inactive groups are cleared so opening them fetches fresh.
    const keepId = state.activeGroup && g.groups.some(x => x.id === state.activeGroup) ? state.activeGroup : null;
    const messages = keepId && state.messages[keepId] ? { [keepId]: state.messages[keepId]! } : {};
    const hasMore = keepId && state.hasMore[keepId] !== undefined ? { [keepId]: state.hasMore[keepId]! } : {};
    const curMe = state.me;
    const selfUser = curMe ? u.users.find(x => x.id === curMe.id) : undefined;
    set({
      folders: f.folders, foldersLoaded: true, recentDirs: rd.dirs, groups: g.groups, users: u.users, activeFolder,
      ...(curMe && selfUser && selfUser.description !== curMe.description ? { me: { ...curMe, description: selfUser.description } } : {}),
      messages, hasMore, loadingOlder: {}, notifications: n.notifications, unreadNotes: n.unread,
      ...(gl?.limits ? { groupLimits: gl.limits } : {}),
    });
    const targetOpen = pendingOpenGroup;
    pendingOpenGroup = null;
    if (targetOpen && g.groups.some(x => x.id === targetOpen)) {
      await actions.openGroup(targetOpen);
    } else if (keepId) await actions.syncGroup(keepId);
    else if (state.activeGroup) set({ activeGroup: null });
    // Only pull Hub's model catalog if this account can use Hub-local AIs or a
    // group already contains Hub-local AIs needing model metadata.
    const needHubCatalog = state.me?.role === 'owner'
      || g.groups.some(x => x.members.some(m => m.kind === 'agent' && !m.nodeId));
    if (!state.catalog.loaded && needHubCatalog) void actions.loadCatalog();
  },

  async loadRecentDirs() {
    const r = await api<{ dirs: RecentDir[] }>('GET', '/api/recent-dirs').catch(() => null);
    if (r) set({ recentDirs: r.dirs });
  },

  async loadGroupLimits(): Promise<GroupLimitDefaults | null> {
    const r = await api<{ limits: GroupLimitDefaults }>('GET', '/api/settings/group-limits').catch(() => null);
    if (r?.limits) set({ groupLimits: r.limits });
    return r?.limits ?? null;
  },

  async saveGroupLimits(patch: Partial<GroupLimitDefaults>) {
    const r = await api<{ limits: GroupLimitDefaults }>('PATCH', '/api/settings/group-limits', patch);
    set({ groupLimits: r.limits });
    return r.limits;
  },

  async syncGroup(id: string) {
    const list = state.messages[id];
    if (!list?.length) {
      const { messages } = await api<{ messages: Message[] }>('GET', `/api/groups/${id}/messages?limit=100`);
      set({ messages: { ...state.messages, [id]: messages }, hasMore: { ...state.hasMore, [id]: messages.length >= 100 } });
      actions.markRead(id);
      return;
    }
    const lastId = list[list.length - 1]!.id;
    const streamingBefore = new Set(list.filter(m => m.status === 'streaming').map(m => m.id));
    // Re-fetch both in-flight streaming replies and pending ask_human cards
    // (whose status is already 'done' but meta.question.state may settle offline).
    const mutableIds = list.filter(m => m.status === 'streaming' || m.meta.question?.state === 'pending').map(m => m.id);
    const minMutable = mutableIds.length ? Math.min(...mutableIds) : null;
    // If an old streaming/pending message sits >180 messages back, catch up from
    // lastId instead of blowing the 200-item window into a truncated tail wipe.
    const coverMutable = minMutable !== null && lastId - (minMutable - 1) < 180;
    const after = coverMutable ? minMutable! - 1 : lastId;
    const { messages: fetched, truncated } = await api<{ messages: Message[]; truncated?: boolean }>('GET', `/api/groups/${id}/messages?after=${after}&limit=200`);
    if (truncated) {
      const { messages } = await api<{ messages: Message[] }>('GET', `/api/groups/${id}/messages?limit=100`);
      set({ messages: { ...state.messages, [id]: messages }, hasMore: { ...state.hasMore, [id]: messages.length >= 100 } });
      actions.markRead(id);
      return;
    }
    const cur = state.messages[id] ?? [];
    const curById = new Map(cur.map(m => [m.id, m]));
    const resolved = fetched.map(m => {
      const live = curById.get(m.id);
      if (!live) return m;
      if (m.status === 'streaming' && live.status !== 'streaming') return live;
      if (m.status === 'streaming' && live.status === 'streaming' && live.body.length > m.body.length) return live;
      if (m.meta.question?.state === 'pending' && live.meta.question && live.meta.question.state !== 'pending') return live;
      return m;
    });
    const resolvedIds = new Set(resolved.map(m => m.id));
    // Only drop streaming messages that were within the fetched range (id > after)
    // and disappeared on the server (e.g. owner [[PASS]]).
    const kept = cur.filter(m => !resolvedIds.has(m.id) && !(m.id > after && streamingBefore.has(m.id)));
    const merged = [...kept, ...resolved].sort((a, b) => a.id - b.id);
    set({ messages: { ...state.messages, [id]: merged } });
    actions.markRead(id);
  },

  async loadOlder(id: string) {
    if (state.loadingOlder[id] || state.hasMore[id] === false) return;
    const list = state.messages[id];
    if (!list?.length) return;
    const oldest = list[0]!.id;
    set({ loadingOlder: { ...state.loadingOlder, [id]: true } });
    try {
      const { messages: older } = await api<{ messages: Message[] }>('GET', `/api/groups/${id}/messages?before=${oldest}&limit=100`);
      const cur = state.messages[id] ?? [];
      const seen = new Set(cur.map(m => m.id));
      const prepend = older.filter(m => !seen.has(m.id));
      set({
        messages: { ...state.messages, [id]: [...prepend, ...cur] },
        hasMore: { ...state.hasMore, [id]: older.length >= 100 },
        loadingOlder: { ...state.loadingOlder, [id]: false },
      });
    } catch {
      set({ loadingOlder: { ...state.loadingOlder, [id]: false } });
    }
  },

  async loadCatalog(refresh = false) {
    if (!refresh && catalogLoading) return null;
    catalogLoading = true;
    try {
      const c = await api<Catalog>('GET', refresh ? '/api/agent-models?refresh=1' : '/api/agent-models').catch(() => null);
      if (c) set({ catalog: { ...c, loaded: true } });
      return c;
    } finally {
      catalogLoading = false;
    }
  },

  // A group was deleted (here or by someone else): forget it and its notifications.
  removeGroup(id: string) {
    const { [id]: _gone, ...messages } = state.messages;
    const { [id]: _hm, ...hasMore } = state.hasMore;
    const { [id]: _lo, ...loadingOlder } = state.loadingOlder;
    set({
      groups: state.groups.filter(g => g.id !== id), messages, hasMore, loadingOlder,
      notifications: state.notifications.filter(n => n.groupId !== id),
      toasts: state.toasts.filter(t => t.groupId !== id),
      tabs: state.tabs.filter(t => t !== id),
      activeGroup: state.activeGroup === id ? null : state.activeGroup,
    });
    api<{ unread: number }>('GET', '/api/notifications').then(r => set({ unreadNotes: r.unread })).catch(() => {});
  },

  setCatalog(c: Catalog) {
    set({ catalog: { ...c, loaded: true } });
  },

  async loadUsers() {
    const { users } = await api<{ users: UserInfo[] }>('GET', '/api/users');
    const me = state.me;
    const self = me ? users.find(u => u.id === me.id) : undefined;
    set({
      users,
      ...(me && self && self.description !== me.description ? { me: { ...me, description: self.description } } : {}),
    });
  },

  async updateMyProfile(description: string) {
    const { user } = await api<{ user: User }>('PATCH', '/api/me/profile', { description });
    set({
      me: state.me ? { ...state.me, description: user.description ?? '' } : user,
      users: state.users.map(u => (u.id === user.id ? { ...u, description: user.description ?? '' } : u)),
    });
    return user;
  },

  async loadNodes(): Promise<NodeInfo[]> {
    const { nodes } = await api<{ nodes: NodeInfo[] }>('GET', '/api/nodes');
    set({ nodes });
    return nodes;
  },

  setNodeCatalog(id: string, c: Catalog | null) {
    set({ nodeCatalogs: { ...state.nodeCatalogs, [id]: c } });
  },

  // The models on one of my computers. Asked of that computer (the Hub only relays);
  // null when it is offline or does not answer.
  async loadNodeCatalog(id: string, refresh = false) {
    const c = await api<Catalog>('GET', refresh ? `/api/nodes/${id}/models?refresh=1` : `/api/nodes/${id}/models`).catch(() => null);
    set({ nodeCatalogs: { ...state.nodeCatalogs, [id]: c } });
    return c;
  },

  selectFolder(id: string) {
    set({ activeFolder: id || ALL_FOLDERS, activeGroup: null, inbox: false, side: null });
  },

  async openGroup(id: string) {
    const g = state.groups.find(x => x.id === id);
    if (!g) return set({ activeGroup: null });
    const tabs = state.tabs.includes(id) ? state.tabs : [...state.tabs, id].slice(-8);
    // Keep "全部群聊" when already viewing all; only switch folder if currently filtered to another folder.
    const nextFolder = state.activeFolder === ALL_FOLDERS || state.activeFolder === g.folderId
      ? state.activeFolder : (g.folderId ?? ALL_FOLDERS);
    set({ activeGroup: id, activeFolder: nextFolder, inbox: false, tabs, inspectorOpen: false, side: state.activeGroup === id ? state.side : null, toasts: state.toasts.filter(t => t.groupId !== id) });
    if (!state.messages[id]) {
      const { messages } = await api<{ messages: Message[] }>('GET', `/api/groups/${id}/messages?limit=100`);
      set({ messages: { ...state.messages, [id]: messages }, hasMore: { ...state.hasMore, [id]: messages.length >= 100 } });
    }
    actions.markRead(id);
  },

  markRead(id: string) {
    const list = state.messages[id];
    const last = list?.[list.length - 1];
    const g = state.groups.find(x => x.id === id);
    if (last && g && g.unread > 0 && document.visibilityState === 'visible') {
      api('POST', `/api/groups/${id}/read`, { messageId: last.id }).catch(() => {});
    }
  },

  // One toast per group (or per title when not tied to a group).
  toast(t: Omit<Toast, 'id'>) {
    const id = ++toastSeq;
    const same = (x: Toast) => (t.groupId ? x.groupId === t.groupId : !x.groupId && x.title === t.title);
    set({ toasts: [...state.toasts.filter(x => !same(x)), { ...t, id }].slice(-4) });
    setTimeout(() => actions.dismiss(id), TOAST_MS);
  },

  dismiss(id: number) {
    if (state.toasts.some(t => t.id === id)) set({ toasts: state.toasts.filter(t => t.id !== id) });
  },

  onEvent(e: ServerEvent) {
    if (e.type === 'folder.upserted') {
      const folders = upsert(state.folders, e.folder).sort((a, b) => a.sortOrder - b.sortOrder || a.createdAt - b.createdAt);
      set({ folders });
    } else if (e.type === 'folder.deleted') {
      const folders = state.folders.filter(f => f.id !== e.folderId);
      const groups = state.groups.map(g => (g.folderId === e.folderId ? { ...g, folderId: null } : g));
      set({ folders, groups, activeFolder: state.activeFolder === e.folderId ? ALL_FOLDERS : state.activeFolder });
    } else if (e.type === 'group.upserted') {
      set({ groups: upsert(state.groups, e.group) });
      // Lazily pull Hub's model catalog if this session later joins a group with a Hub-local AI.
      if (!state.catalog.loaded && e.group.members.some(m => m.kind === 'agent' && !m.nodeId)) {
        void actions.loadCatalog();
      }
      // The server sends the new message first and the updated unread count
      // second, so the open group gets marked read here.
      if (state.activeGroup === e.group.id && e.group.unread > 0) actions.markRead(e.group.id);
    } else if (e.type === 'group.deleted') {
      actions.removeGroup(e.groupId);
    } else if (e.type === 'group-limits.updated') {
      set({ groupLimits: e.limits });
    } else if (e.type === 'message.created' || e.type === 'message.updated') {
      if (e.message.meta.approval) return; // approval requests come with the group, not as chat
      const list = state.messages[e.message.groupId];
      const before = list?.find(m => m.id === e.message.id);
      if (list) {
        const next = before ? list.map(m => (m.id === e.message.id ? e.message : m)) : [...list, e.message].sort((a, b) => a.id - b.id);
        set({ messages: { ...state.messages, [e.message.groupId]: next } });
      }
    } else if (e.type === 'message.deleted') {
      // The owner listened in and passed: its reply goes away.
      const list = state.messages[e.groupId];
      if (list?.some(m => m.id === e.id)) set({ messages: { ...state.messages, [e.groupId]: list.filter(m => m.id !== e.id) } });
    } else if (e.type === 'notification.created') {
      if (state.notifications.some(n => n.id === e.notification.id)) return;
      set({ notifications: [e.notification, ...state.notifications].slice(0, 100), unreadNotes: state.unreadNotes + 1 });
      notified(e.notification);
    } else if (e.type === 'notifications.read') {
      const ids = new Set(e.ids);
      set({ notifications: state.notifications.map(n => (ids.has(n.id) ? { ...n, read: true } : n)), unreadNotes: e.unread });
    } else if (e.type === 'users.changed') {
      actions.loadUsers().catch(() => {});
    } else if (e.type === 'nodes.changed') {
      actions.loadNodes().then(list => {
        // Refresh cached catalogs for online nodes when the node pushes live model updates (e.g. Antigravity).
        for (const n of list) {
          if (n.online && Object.prototype.hasOwnProperty.call(state.nodeCatalogs, n.id)) {
            void actions.loadNodeCatalog(n.id);
          }
        }
      }).catch(() => {});
    }
  },

  async readNotifications(ids?: number[]) {
    const { unread } = await api<{ unread: number }>('POST', '/api/notifications/read', ids ? { ids } : { all: true });
    const set_ = ids ? new Set(ids) : null;
    set({ notifications: state.notifications.map(n => (!set_ || set_.has(n.id) ? { ...n, read: true } : n)), unreadNotes: unread });
  },
};

// If a desktop notification switches spaces and asks to open a group before
// loadAll() finishes populating state.groups, hold the id until loadAll() completes.
let pendingOpenGroup: string | null = null;

// The desktop app: the taskbar dot counts unread notifications (they are the
// ones meant for me), and a clicked system notification opens its group.
if (desktop) {
  let shown = -1;
  listeners.add(() => { if (state.unreadNotes !== shown) desktop!.setBadge(shown = state.unreadNotes); });
  desktop.onOpen(id => {
    if (state.groups.some(g => g.id === id)) { pendingOpenGroup = null; void actions.openGroup(id); }
    else pendingOpenGroup = id;
  });
  desktop.onOpenUpdate?.(() => {
    if (state.me) actions.openModal('update');
  });
}

const watching = (groupId: string) => state.activeGroup === groupId && document.visibilityState === 'visible';

function systemNotify(title: string, body: string, groupId: string) {
  // In the desktop app: a Windows notification; clicking it opens the group.
  if (desktop) return desktop.notify({ title, body: body.slice(0, 300), groupId });
  if (document.visibilityState === 'visible' || !('Notification' in window) || Notification.permission !== 'granted') return;
  const n = new Notification(title, { body: body.slice(0, 140), tag: groupId });
  n.onclick = () => { window.focus(); actions.openGroup(groupId); n.close(); };
}

const TOAST_KIND: Record<AppNotification['kind'], Toast['kind']> = {
  mention: 'info', approval: 'warn', done: 'ok', paused: 'warn', alert: 'warn', reminder: 'warn',
};

// The server decides what deserves a notification; show it unless I'm
// already looking at that group.
function notified(n: AppNotification) {
  if (watching(n.groupId)) return;
  actions.toast({ groupId: n.groupId, kind: TOAST_KIND[n.kind], title: n.title, body: n.body });
  systemNotify(n.title, n.body, n.groupId);
}

// The catalog entry for an agent member (its name is the model id, or custom name with m.model).
// Remote-node members look up their own computer's catalog first.
export const modelOf = (m: Pick<Member, 'name'> & { model?: string | null; def?: Member['def']; nodeId?: string | null }): AgentModel | undefined => {
  const id = m.def?.modelId ?? m.name;
  const pick = (list: AgentModel[] | undefined) =>
    list?.find(x => x.id === id) ?? (m.model ? list?.find(x => x.id === m.model || x.model === m.model) : undefined);
  return (m.nodeId ? pick(state.nodeCatalogs[m.nodeId]?.models) : undefined) ?? pick(state.catalog.models);
};

const RUNTIME_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex CLI', 'acp:kiro': 'Kiro CLI', 'acp:antigravity': 'Antigravity CLI' };
// Which program runs an agent member, for the member list and the @ popup.
// Members from a definition file show the model they run on instead.
export function clientOf(m: Pick<Member, 'name' | 'runtime'> & { model?: string | null; def?: Member['def']; nodeId?: string | null }): string {
  if (m.def) return `${m.def.modelId}${m.def.access === 'read' ? ' · 只读' : ''}`;
  const model = modelOf(m);
  if (model) return model.client;
  const r = m.runtime ?? 'claude-code';
  return RUNTIME_LABEL[r] ?? (r.startsWith('api:') ? 'API' : r);
}
