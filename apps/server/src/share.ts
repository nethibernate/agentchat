import { createServer, type Server } from 'node:http';
import type { Socket } from 'node:net';
import { networkInterfaces } from 'node:os';
import type { FastifyInstance } from 'fastify';
import type { ShareState } from '@agentchat/shared';

// LAN sharing. The server always listens on 127.0.0.1; sharing adds one more
// listener on each of this computer's LAN addresses, feeding the same app.
// Unlike starting with HOST=0.0.0.0 it can be switched on and off at runtime,
// and switching off also drops every connection that came in over the LAN.

export interface LanAddress { ip: string; iface: string }

export interface ShareOptions {
  envHost?: string;                  // HOST from the environment
  webBuilt: boolean;
  addresses?: () => LanAddress[];    // tests pass loopback aliases here
  load(): boolean;                   // persisted on/off
  save(on: boolean): void;
}

const isLoopback = (h: string) => h === '127.0.0.1' || h === 'localhost' || h === '::1';
// Adapters of virtual machines, WSL, Docker: other computers usually cannot reach them.
const VIRTUAL = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|vmnet|docker|veth|virbr|^br-/i;

export function lanAddresses(): LanAddress[] {
  const out: LanAddress[] = [];
  for (const [iface, list] of Object.entries(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) out.push({ ip: a.address, iface });
    }
  }
  return out;
}

export class LanShare {
  private servers = new Map<string, Server>();
  private ifaces = new Map<string, string>();   // ip → adapter name
  private sockets = new Set<Socket>();
  private errors: string[] = [];
  private timer: NodeJS.Timeout | null = null;
  private on = false;

  constructor(private app: FastifyInstance, private opts: ShareOptions) {}

  private get fromEnv(): boolean { return !!this.opts.envHost && !isLoopback(this.opts.envHost); }
  private addresses(): LanAddress[] {
    const list = (this.opts.addresses ?? lanAddresses)();
    for (const a of list) this.ifaces.set(a.ip, a.iface);
    return list;
  }
  private port(): number {
    const a = this.app.server.address();
    return a && typeof a === 'object' ? a.port : 0;
  }

  state(): ShareState {
    const port = this.port();
    const describe = (ips: string[]) => ips
      .map(ip => { const iface = this.ifaces.get(ip) ?? ''; return { url: `http://${ip}:${port}`, iface, virtual: VIRTUAL.test(iface) }; })
      .sort((a, b) => Number(a.virtual) - Number(b.virtual));
    if (this.fromEnv) {
      const host = this.opts.envHost!;
      const ips = host === '0.0.0.0' || host === '::' ? this.addresses().map(a => a.ip) : [host];
      return { enabled: true, source: 'env', urls: describe(ips), port, webBuilt: this.opts.webBuilt, errors: [] };
    }
    return {
      enabled: this.on, source: this.on ? 'setting' : 'off', urls: describe([...this.servers.keys()]),
      port, webBuilt: this.opts.webBuilt, errors: [...this.errors],
    };
  }

  // After the main server listens: switch back on if it was on before a restart.
  restored: Promise<void> = Promise.resolve();
  restore(): Promise<void> {
    this.restored = !this.fromEnv && this.opts.load() ? this.enable(false) : Promise.resolve();
    return this.restored;
  }

  async set(on: boolean): Promise<ShareState> {
    if (this.fromEnv) return this.state();
    if (on) await this.enable(true); else await this.disable(true);
    return this.state();
  }

  private async enable(persist: boolean): Promise<void> {
    this.on = true;
    if (persist) this.opts.save(true);
    await this.sync();
    // Addresses change (DHCP, Wi-Fi ↔ cable): follow them while sharing.
    this.timer ??= setInterval(() => { void this.sync(); }, 60_000);
    this.timer.unref();
  }

  async disable(persist: boolean): Promise<void> {
    this.on = false;
    if (persist) this.opts.save(false);
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    const closing = [...this.servers.values()].map(s => new Promise<void>(res => s.close(() => res())));
    this.servers.clear();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.errors = [];
    await Promise.all(closing);
  }

  // Listen on every current LAN address; stop listening on ones that went away.
  private async sync(): Promise<void> {
    if (!this.on) return;
    const port = this.port();
    const want = new Set(this.addresses().map(a => a.ip));
    this.errors = [];
    for (const [ip, s] of this.servers) {
      if (!want.has(ip)) { s.close(); this.servers.delete(ip); }
    }
    for (const ip of want) {
      if (this.servers.has(ip)) continue;
      const s = createServer();
      s.on('request', (req, res) => this.app.server.emit('request', req, res));
      s.on('upgrade', (req, sock, head) => this.app.server.emit('upgrade', req, sock, head));
      s.on('connection', sock => { this.sockets.add(sock); sock.on('close', () => this.sockets.delete(sock)); });
      try {
        await new Promise<void>((res, rej) => { s.once('error', rej); s.listen(port, ip, () => { s.off('error', rej); res(); }); });
        this.servers.set(ip, s);
      } catch (err) {
        this.errors.push(`${ip}:${port} ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
      }
    }
    if (!want.size) this.errors.push('这台电脑现在没有局域网地址（没有连接网络？）');
  }
}
