// What the desktop app (apps/desktop) adds to the page through its preload
// script. In a plain browser `desktop` is undefined and the page works as before.
import type {
  ClaudeSubagentCandidate, ColorMode, EnvStatus, FolderNavMode, LarkFetchResult,
  ListenModelState, LocalModelsResult, LocalThemesResult, ThemeChoice, ThemeInfo, ThemeManifest, UpdateStatus,
} from '@agentchat/shared';

export interface DesktopNodeStatus {
  paired: boolean;
  suggestedName: string;          // "<user> 的 <computer>", for a new pairing
  autoPairOff?: boolean;          // user manually disconnected this Hub: don't auto-pair again
  nodeId?: string; name?: string;
  userId?: string;                // account on this Hub that paired the local node
  allowedDirs?: string[];
  state?: 'connecting' | 'online' | 'offline' | 'refused';
  refusedWhy?: string;
  error?: string;
}

export interface DesktopServerInfo {
  isLocal: boolean;
  label: string;
  origin: string;
}

export interface DesktopBridge {
  version: string;
  // The system folder picker; null when cancelled. With `allowFor` (this
  // computer's node id on this Hub) the picked folder is also let in for the
  // AIs this computer runs for it.
  pickFolder(start?: string, allowFor?: string): Promise<string | null>;
  // A Windows notification; clicking it brings the window up and opens the group.
  notify(n: { title: string; body: string; groupId?: string }): void;
  // The dot on the taskbar: things waiting for me.
  setBadge(count: number): void;
  onOpen(cb: (groupId: string) => void): void;
  onOpenUpdate?(cb: () => void): () => void;
  // Incremental OTA bundle updater (~2 MB cross-platform payload).
  updater?: {
    status(): Promise<UpdateStatus>;
    check(): Promise<UpdateStatus>;
    download(): Promise<UpdateStatus>;
    cancel(): Promise<UpdateStatus>;
    install(): Promise<void>;
    skip(version?: string): Promise<UpdateStatus>;
    setConfig(cfg: { feedUrl?: string; autoDownload?: boolean }): Promise<UpdateStatus>;
    openRelease(): Promise<void>;
    onChanged(cb: (status: UpdateStatus) => void): () => void;
  };
  // Identity of the server this window is currently viewing.
  serverInfo?(): Promise<DesktopServerInfo | null>;
  // Switch back to the in-window server launcher (pick local or another server).
  openConnect?(): void;
  // Start with Windows (in the tray).
  getAutoStart(): Promise<boolean>;
  setAutoStart(on: boolean): Promise<boolean>;
  // This computer as a node of the Hub this page came from. status() is null
  // when the page is this computer's own AgentChat: its AIs run here anyway.
  node: {
    status(): Promise<DesktopNodeStatus | null>;
    pair(code: string, userId?: string): Promise<DesktopNodeStatus>;
    unpair(): Promise<DesktopNodeStatus>;
    disallow(dir: string): Promise<DesktopNodeStatus>;
  };
  // Direct local-machine capabilities (never routed through a remote Hub).
  local?: {
    checkEnv(refresh?: boolean, immediate?: boolean): Promise<EnvStatus>;
    models(refresh?: boolean, immediate?: boolean): Promise<LocalModelsResult>;
    setModelTags(id: string, body: Record<string, unknown>): Promise<LocalModelsResult>;
    setListenModel(value: string): Promise<ListenModelState>;
    claudeSubagents(): Promise<{ candidates: ClaudeSubagentCandidate[] }>;
    themes?(): Promise<LocalThemesResult>;
    setTheme?(theme: ThemeChoice | null): Promise<LocalThemesResult>;
    setColorMode?(mode: ColorMode): Promise<{ colorMode: ColorMode }>;
    setFolderNav?(mode: FolderNavMode): Promise<{ folderNav: FolderNavMode }>;
    setRailCollapsed?(collapsed: boolean): Promise<{ railCollapsed: boolean }>;
    installTheme?(body: { name: string; data: string; overwrite?: boolean; dryRun?: boolean }): Promise<
      { theme: ThemeManifest; exists: ThemeInfo['source'] | null } | { theme: ThemeInfo; themes: ThemeInfo[] }
    >;
    removeTheme?(id: string): Promise<{ themes: ThemeInfo[] }>;
    larkAvailable?(): Promise<{ available: boolean }>;
    larkFetchDoc?(url: string): Promise<LarkFetchResult>;
    onModelsChanged?(cb: () => void): () => void;
  };
}

export const desktop: DesktopBridge | undefined = (window as unknown as { agentchat?: DesktopBridge }).agentchat;
