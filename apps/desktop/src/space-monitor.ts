// Background notification monitor for all joined spaces (local server + remote Hubs).
// Because Electron's single BrowserWindow only displays one space at a time, this
// polls /api/notifications on background spaces using the injected session fetch
// so pending approvals and @mentions in other spaces still update the global
// tray/taskbar badge and fire clickable OS notifications.

export interface SpaceTarget {
  origin: string;
  label: string;
  key: string | null; // null = local server, else hub origin
}

export interface SpaceNotification {
  id: number;
  groupId: string;
  title: string;
  body: string;
  read: boolean;
}

export interface SpaceMonitorHooks {
  spaces: () => SpaceTarget[];
  activeOrigin: () => string | null;
  onBadge: (total: number, byOrigin: ReadonlyMap<string, number>) => void;
  onNotify: (space: SpaceTarget, note: SpaceNotification) => void;
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  intervalMs?: number;
}

const DEFAULT_POLL_MS = 15_000;

export class SpaceMonitor {
  private unread = new Map<string, number>();
  private seenMax = new Map<string, number>();
  // Origins just moved from foreground to background: suppress OS notifications
  // until their first post-switch poll captures the foreground high-water mark.
  private seeding = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private stopped = false;

  constructor(private hooks: SpaceMonitorHooks) {}

  start(): void {
    if (this.timer || this.stopped) return;
    void this.poll();
    this.timer = setInterval(() => { void this.poll(); }, this.hooks.intervalMs ?? DEFAULT_POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  // Called when the active renderer page reports its live unread notification count.
  setLiveUnread(origin: string, count: number): void {
    const clean = Math.max(0, Math.floor(Number(count) || 0));
    if (this.unread.get(origin) === clean) return;
    this.unread.set(origin, clean);
    this.emitBadge();
  }

  // Drop state for a space the user left.
  forget(origin: string): void {
    const changed = this.unread.delete(origin);
    this.seenMax.delete(origin);
    this.seeding.delete(origin);
    if (changed) this.emitBadge();
  }

  // Mark the newly backgrounded space as seeding synchronously so a concurrent
  // periodic poll cannot re-notify items the user just saw while it was active.
  onSwitch(previousOrigin: string | null): void {
    if (!previousOrigin) return;
    this.seeding.add(previousOrigin);
    void this.pollOne(previousOrigin, true);
  }

  totalUnread(): number {
    let sum = 0;
    for (const v of this.unread.values()) sum += v;
    return sum;
  }

  unreadOf(origin: string): number {
    return this.unread.get(origin) ?? 0;
  }

  private emitBadge(): void {
    this.hooks.onBadge(this.totalUnread(), this.unread);
  }

  private doFetch(url: string): Promise<Response> {
    return this.hooks.fetch(url, { credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(5000) });
  }

  async poll(): Promise<void> {
    if (this.polling || this.stopped) return;
    this.polling = true;
    try {
      const list = this.hooks.spaces();
      const known = new Set(list.map(s => s.origin));
      let pruned = false;
      for (const o of [...this.unread.keys()]) {
        if (!known.has(o)) { this.unread.delete(o); this.seenMax.delete(o); this.seeding.delete(o); pruned = true; }
      }
      if (pruned) this.emitBadge();
      const active = this.hooks.activeOrigin();
      await Promise.all(list.filter(s => s.origin !== active).map(s => this.pollSpace(s, false)));
    } finally {
      this.polling = false;
    }
  }

  private async pollOne(origin: string, silentSeed: boolean): Promise<void> {
    const space = this.hooks.spaces().find(s => s.origin === origin);
    if (space) await this.pollSpace(space, silentSeed);
  }

  private async pollSpace(space: SpaceTarget, silentSeed: boolean): Promise<void> {
    const wasSeeding = silentSeed || this.seeding.has(space.origin);
    try {
      const res = await this.doFetch(`${space.origin}/api/notifications`);
      if (!res.ok) {
        this.seeding.delete(space.origin);
        if (this.unread.get(space.origin)) { this.unread.set(space.origin, 0); this.emitBadge(); }
        return;
      }
      const data = await res.json() as { notifications?: SpaceNotification[]; unread?: number };
      const notes = Array.isArray(data.notifications) ? data.notifications : [];
      const count = Math.max(0, Math.floor(Number(data.unread) || 0));
      const maxId = notes.reduce((m, n) => Math.max(m, Number(n.id) || 0), 0);
      const prevMax = this.seenMax.get(space.origin);
      this.seenMax.set(space.origin, Math.max(prevMax ?? 0, maxId));
      this.seeding.delete(space.origin);

      if (this.unread.get(space.origin) !== count) {
        this.unread.set(space.origin, count);
        this.emitBadge();
      }
      // First observation, just switched to background, or switched back to active mid-flight: seed only.
      if (prevMax === undefined || wasSeeding || this.hooks.activeOrigin() === space.origin) return;
      const fresh = notes.filter(n => !n.read && n.id > prevMax).sort((a, b) => a.id - b.id);
      for (const n of fresh.slice(-3)) this.hooks.onNotify(space, n);
    } catch {
      // Offline / unreachable background Hub: keep silent, try again next tick.
    }
  }
}
