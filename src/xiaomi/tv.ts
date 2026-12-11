// Xiaomi TV (PatchWall / Mi Box): a small HTTP service on port 6095 takes remote-control key presses,
// no token needed. "isalive" answers only while the TV is on — that is how we know power.
// A sleeping TV does not take keys: it is woken with Wake-on-LAN (needs its MAC and, on the TV,
// network standby / "Включение по сети" turned on). Off always works.
import { createSocket } from 'node:dgram';
import { readFileSync } from 'node:fs';

export const TV_PORT = 6095;
export const TV_KEYS = ['power', 'volumeup', 'volumedown', 'home', 'back', 'menu', 'enter', 'up', 'down', 'left', 'right'] as const;
export const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/;

export function normalizeMac(s: string | undefined | null): string | null {
  const m = (s ?? '').trim().toLowerCase().replace(/-/g, ':');
  return MAC_RE.test(m) ? m : null;
}

export function magicPacket(mac: string): Buffer {
  const m = Buffer.from(mac.replace(/:/g, ''), 'hex');
  return Buffer.concat([Buffer.alloc(6, 0xff), ...Array.from({ length: 16 }, () => m)]);
}

// MAC by IP from the host's ARP table: works when the engine runs on Linux in the host network.
export function arpMac(ip: string, path = '/proc/net/arp'): string | null {
  try {
    for (const line of readFileSync(path, 'ascii').split('\n').slice(1)) {
      const p = line.trim().split(/\s+/);
      if (p[0] === ip && p[3] && p[3] !== '00:00:00:00:00:00') return normalizeMac(p[3]);
    }
  } catch { /* not Linux or no access */ }
  return null;
}

export type WolSender = (packet: Buffer, targets: string[]) => Promise<void>;

const sendWol: WolSender = (packet, targets) => new Promise((resolve) => {
  const s = createSocket('udp4');
  s.on('error', () => { s.close(); resolve(); });
  s.bind(() => {
    s.setBroadcast(true);
    let left = targets.length * 2;
    const done = () => { if (--left <= 0) { s.close(); resolve(); } };
    for (const addr of targets) for (const port of [9, 7]) s.send(packet, port, addr, done);
  });
});

export class MiTv {
  readonly host: string;
  mac: string | null;              // from config, or learned from ARP while the TV is on
  private readonly port: number;
  private readonly fetchImpl: typeof fetch;
  private readonly wol: WolSender;
  private readonly arp: (ip: string) => string | null;

  constructor(host: string, o: { port?: number; fetchImpl?: typeof fetch; mac?: string | null; wol?: WolSender; arp?: (ip: string) => string | null } = {}) {
    this.host = host;
    this.port = o.port ?? TV_PORT;
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.mac = normalizeMac(o.mac);
    this.wol = o.wol ?? sendWol;
    this.arp = o.arp ?? arpMac;
  }

  private async get(path: string, timeoutMs: number): Promise<{ status?: number; msg?: string }> {
    const res = await this.fetchImpl(`http://${this.host}:${this.port}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`телевизор ответил ${res.status}`);
    return res.json() as Promise<{ status?: number; msg?: string }>;
  }

  async alive(): Promise<boolean> {
    let on = false;
    try { on = (await this.get('/request?action=isalive', 2_000)).status === 0; } catch { /* asleep */ }
    if (on && !this.mac) this.mac = this.arp(this.host);
    return on;
  }

  async key(code: string): Promise<void> {
    if (!(TV_KEYS as readonly string[]).includes(code)) throw new Error(`кнопки «${code}» нет; есть: ${TV_KEYS.join(', ')}`);
    let r: { status?: number; msg?: string };
    try { r = await this.get(`/controller?action=keyevent&keycode=${code}`, 3_000); } catch { throw new Error('телевизор не отвечает (выключен или спит)'); }
    if (r.status !== 0) throw new Error(`телевизор не принял кнопку: ${r.msg ?? r.status}`);
  }

  // Magic packet to everyone, to the /24 broadcast and to the TV itself. false: MAC unknown.
  async wake(): Promise<boolean> {
    if (!this.mac) return false;
    const targets = ['255.255.255.255'];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(this.host)) targets.push(this.host.replace(/\.\d+$/, '.255'), this.host);
    await this.wol(magicPacket(this.mac), targets);
    return true;
  }
}
