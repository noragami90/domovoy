// Xiaomi miIO: the local UDP protocol (port 54321) of Mi Home Wi-Fi devices — vacuums, humidifiers, purifiers.
// Every packet is a 32-byte header plus an AES-128-CBC payload. Key = md5(token), IV = md5(key + token).
// Header: magic 0x2131, length, 4 unknown bytes (0), device id, stamp (device seconds), md5 checksum
// of header[0:16] + token + payload. A "hello" (all 0xff) tells us the device id and its clock.
// The token is per device and comes from the Mi Home account (see src/cli/xiaomi.ts).
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import dgram from 'node:dgram';

export const MIIO_PORT = 54321;
const HELLO = Buffer.from('21310020' + 'ff'.repeat(28), 'hex');

const md5 = (...parts: Buffer[]) => createHash('md5').update(Buffer.concat(parts)).digest();

export function tokenBytes(token: string): Buffer {
  if (!/^[0-9a-fA-F]{32}$/.test(token)) throw new Error('токен Xiaomi — 32 шестнадцатеричных символа');
  return Buffer.from(token, 'hex');
}

export class MiioCodec {
  private readonly token: Buffer;
  private readonly key: Buffer;
  private readonly iv: Buffer;

  constructor(token: string) {
    this.token = tokenBytes(token);
    this.key = md5(this.token);
    this.iv = md5(this.key, this.token);
  }

  encrypt(plain: Buffer): Buffer {
    const c = createCipheriv('aes-128-cbc', this.key, this.iv);
    return Buffer.concat([c.update(plain), c.final()]);
  }

  decrypt(data: Buffer): Buffer {
    const d = createDecipheriv('aes-128-cbc', this.key, this.iv);
    return Buffer.concat([d.update(data), d.final()]);
  }

  pack(deviceId: number, stamp: number, payload: object): Buffer {
    const body = this.encrypt(Buffer.from(JSON.stringify(payload), 'utf8'));
    const head = Buffer.alloc(32);
    head.writeUInt16BE(0x2131, 0);
    head.writeUInt16BE(32 + body.length, 2);
    head.writeUInt32BE(0, 4);
    head.writeUInt32BE(deviceId >>> 0, 8);
    head.writeUInt32BE(stamp >>> 0, 12);
    md5(head.subarray(0, 16), this.token, body).copy(head, 16);
    return Buffer.concat([head, body]);
  }

  // Returns the decoded JSON, or null for a packet without payload (a hello reply).
  unpack(packet: Buffer): { deviceId: number; stamp: number; data: unknown } {
    const { deviceId, stamp } = parseHeader(packet);
    const body = packet.subarray(32, packet.readUInt16BE(2));
    if (!body.length) return { deviceId, stamp, data: null };
    const sum = md5(packet.subarray(0, 16), this.token, body);
    if (!sum.equals(packet.subarray(16, 32))) throw new Error('неверная контрольная сумма — проверь токен');
    // Some firmwares end the JSON with \0 or send a stray comma; strip what JSON.parse cannot take.
    const text = this.decrypt(body).toString('utf8').replace(/\0+$/, '').replace(/,\s*([}\]])/g, '$1');
    return { deviceId, stamp, data: JSON.parse(text) };
  }
}

export function parseHeader(packet: Buffer): { deviceId: number; stamp: number } {
  if (packet.length < 32 || packet.readUInt16BE(0) !== 0x2131) throw new Error('это не пакет miIO');
  return { deviceId: packet.readUInt32BE(8), stamp: packet.readUInt32BE(12) };
}

export interface MiioOptions {
  host: string;
  token: string;
  port?: number;
  timeoutMs?: number;
  retries?: number;
  now?: () => number;
}

interface Reply { id?: number; result?: unknown; error?: { code?: number; message?: string } }

// One device. Calls are serialized: the device answers one request at a time and matches replies by id.
export class MiioDevice {
  readonly host: string;
  private readonly port: number;
  private readonly codec: MiioCodec;
  private readonly timeoutMs: number;
  private readonly retries: number;
  private readonly now: () => number;
  private deviceId: number | null = null;
  private stampBase = 0;       // device stamp at the last handshake
  private stampAt = 0;         // our clock (ms) at the last handshake
  private nextId = Math.floor(Math.random() * 9000) + 1000;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(o: MiioOptions) {
    this.host = o.host;
    this.port = o.port ?? MIIO_PORT;
    this.codec = new MiioCodec(o.token);
    this.timeoutMs = o.timeoutMs ?? 3_000;
    this.retries = o.retries ?? 2;
    this.now = o.now ?? Date.now;
  }

  get id(): number | null { return this.deviceId; }

  call<T = unknown>(method: string, params: unknown = []): Promise<T> {
    const run = this.queue.then(() => this.callNow<T>(method, params));
    this.queue = run.catch(() => {});
    return run;
  }

  private async callNow<T>(method: string, params: unknown): Promise<T> {
    let lastError: Error | null = null;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        // A fresh handshake after any failure: the device may have rebooted and reset its clock.
        if (this.deviceId === null || attempt > 0) await this.handshake();
        const id = this.nextId++;
        if (this.nextId > 9999) this.nextId = 1000;
        const stamp = this.stampBase + Math.floor((this.now() - this.stampAt) / 1000) + 1;
        const packet = this.codec.pack(this.deviceId!, stamp, { id, method, params });
        const answer = await this.exchange(packet, (p) => {
          const r = this.codec.unpack(p).data as Reply | null;
          return r && r.id === id ? r : undefined;
        });
        if (answer.error) throw new MiioError(answer.error.message ?? 'ошибка устройства', answer.error.code);
        return answer.result as T;
      } catch (err) {
        if (err instanceof MiioError) throw err; // the device understood us and said no: no point retrying
        lastError = err as Error;
      }
    }
    throw new Error(`Xiaomi ${this.host}: ${lastError?.message ?? 'нет ответа'}`);
  }

  async handshake(): Promise<{ deviceId: number; stamp: number }> {
    const h = await this.exchange(HELLO, (p) => parseHeader(p));
    this.deviceId = h.deviceId;
    this.stampBase = h.stamp;
    this.stampAt = this.now();
    return h;
  }

  private exchange<R>(packet: Buffer, accept: (p: Buffer) => R | undefined): Promise<R> {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      const done = (fn: () => void) => { clearTimeout(timer); sock.close(); fn(); };
      const timer = setTimeout(() => done(() => reject(new Error('нет ответа (устройство выключено или другой IP?)'))), this.timeoutMs);
      sock.on('error', (e) => done(() => reject(e)));
      sock.on('message', (msg) => {
        try {
          const r = accept(msg);
          if (r !== undefined) done(() => resolve(r));
        } catch (e) { done(() => reject(e as Error)); }
      });
      sock.send(packet, this.port, this.host, (e) => { if (e) done(() => reject(e)); });
    });
  }
}

export class MiioError extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) { super(message); this.code = code; }
}

// MIoT spec calls (newer devices): properties and actions are addressed by service id + property/action id.
export interface PropRef { siid: number; piid: number }
export interface PropValue extends PropRef { did?: string; code: number; value?: unknown }

export async function getProperties(dev: MiioDevice, props: (PropRef & { did: string })[]): Promise<PropValue[]> {
  // Devices cap the batch size (often 16): ask in chunks.
  const out: PropValue[] = [];
  for (let i = 0; i < props.length; i += 15) out.push(...await dev.call<PropValue[]>('get_properties', props.slice(i, i + 15)));
  return out;
}

export async function setProperty(dev: MiioDevice, did: string, ref: PropRef, value: unknown): Promise<void> {
  const [r] = await dev.call<PropValue[]>('set_properties', [{ did, siid: ref.siid, piid: ref.piid, value }]);
  if (r && r.code !== 0) throw new MiioError(`устройство отказало (код ${r.code})`, r.code);
}

export async function runAction(dev: MiioDevice, did: string, siid: number, aiid: number, input: unknown[] = []): Promise<void> {
  const r = await dev.call<{ code?: number }>('action', { did, siid, aiid, in: input });
  if (r && typeof r.code === 'number' && r.code !== 0) throw new MiioError(`устройство отказало (код ${r.code})`, r.code);
}

// Broadcast hello: who speaks miIO on this network. Replies carry the device id only (no model, no token).
export function discover(broadcast: string, timeoutMs = 3_000, port = MIIO_PORT): Promise<{ host: string; deviceId: number }[]> {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    const seen = new Map<string, number>();
    sock.on('error', (e) => { sock.close(); reject(e); });
    sock.on('message', (msg, rinfo) => { try { seen.set(rinfo.address, parseHeader(msg).deviceId); } catch { /* not miIO */ } });
    sock.bind(() => {
      sock.setBroadcast(true);
      for (let i = 0; i < 3; i++) sock.send(HELLO, port, broadcast);
      setTimeout(() => { sock.close(); resolve([...seen].map(([host, deviceId]) => ({ host, deviceId }))); }, timeoutMs);
    });
  });
}
