// Counts failed attempts (wrong password, bad link) per key in a sliding
// window. Once a key reaches the limit it is refused until old failures age out.
export const THROTTLE = { max: 10, windowMs: 10 * 60 * 1000 };

export class Throttle {
  private fails = new Map<string, number[]>();

  constructor(private limits = THROTTLE) {}

  // Milliseconds until the key may try again, or 0.
  blockedFor(key: string, now = Date.now()): number {
    const list = this.recent(key, now);
    return list.length >= this.limits.max ? list[0]! + this.limits.windowMs - now : 0;
  }

  fail(key: string, now = Date.now()): void {
    const list = this.recent(key, now);
    list.push(now);
    this.fails.set(key, list);
  }

  clear(key: string): void { this.fails.delete(key); }

  private recent(key: string, now: number): number[] {
    const list = (this.fails.get(key) ?? []).filter(t => now - t < this.limits.windowMs);
    if (list.length) this.fails.set(key, list); else this.fails.delete(key);
    return list;
  }
}
