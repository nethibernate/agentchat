// One connection between the Hub and a node: JSON messages, requests in both
// directions. A request is { id, method, params } and gets { id, result } or
// { id, error }; a notice is { method, params } and gets no answer.

export const NODE_PROTOCOL = 1; // a node with another major version is refused

// What a peer needs from the socket (a ws WebSocket on both sides).
export interface Wire {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(ev: 'message', fn: (data: unknown) => void): void;
  on(ev: 'close', fn: () => void): void;
}

type Handler = (params: any) => unknown;
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void };

export class PeerError extends Error {}

export class Peer {
  private next = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Map<string, Handler>();
  private closeFns: (() => void)[] = [];
  closed = false;

  constructor(private wire: Wire) {
    wire.on('message', d => this.receive(String(d)));
    wire.on('close', () => this.shut());
  }

  // Answer requests (or take notices) for one method.
  handle(method: string, fn: Handler): this {
    this.handlers.set(method, fn);
    return this;
  }

  onClose(fn: () => void): void {
    if (this.closed) fn(); else this.closeFns.push(fn);
  }

  request<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    if (this.closed) return Promise.reject(new PeerError('连接已断开'));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (!this.closed) this.write({ method, params });
  }

  close(code = 1000, reason = ''): void {
    try { this.wire.close(code, reason); } catch { /* already closed */ }
    this.shut();
  }

  private write(msg: object) {
    try { this.wire.send(JSON.stringify(msg)); } catch { this.shut(); }
  }

  private shut() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) p.reject(new PeerError('连接已断开'));
    this.pending.clear();
    for (const fn of this.closeFns.splice(0)) { try { fn(); } catch { /* keep closing */ } }
  }

  private async receive(text: string) {
    let msg: { id?: number; method?: string; params?: unknown; result?: unknown; error?: string };
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    // An answer to one of ours.
    if (msg.method === undefined) {
      const p = typeof msg.id === 'number' ? this.pending.get(msg.id) : undefined;
      if (!p) return;
      this.pending.delete(msg.id!);
      if (msg.error !== undefined) p.reject(new PeerError(String(msg.error))); else p.resolve(msg.result);
      return;
    }
    const fn = this.handlers.get(msg.method);
    const isRequest = typeof msg.id === 'number';
    if (!fn) {
      if (isRequest) this.write({ id: msg.id, error: `不支持的请求：${msg.method}` });
      return;
    }
    try {
      const result = await fn(msg.params ?? {});
      if (isRequest) this.write({ id: msg.id, result: result ?? null });
    } catch (e) {
      if (isRequest) this.write({ id: msg.id, error: String((e as Error)?.message ?? e) });
    }
  }
}
