// Tuya Wi-Fi devices over the local network (TCP 6668), no cloud. Protocol versions:
//   3.1 — plain JSON, commands AES-ECB + base64 + md5 signature;
//   3.3 — AES-128-ECB with the device's local_key, CRC32 frames (prefix 55AA);
//   3.4 — a session key negotiated per connection, AES-ECB, HMAC-SHA256 frames (55AA);
//   3.5 — a session key, AES-GCM frames (prefix 6699).
// Every request opens its own connection: a Tuya device takes one or two at a time, and a connection
// held open would lock out the Smart Life app. Follows tinytuya (github.com/jasonacox/tinytuya).
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import net from 'node:net';
import { crc32 } from 'node:zlib';

export type TuyaVersion = '3.1' | '3.3' | '3.4' | '3.5';
export const TUYA_VERSIONS: TuyaVersion[] = ['3.1', '3.3', '3.4', '3.5'];
export type Dps = Record<string, unknown>;

export const CMD = {
  SESS_KEY_NEG_START: 3, SESS_KEY_NEG_RESP: 4, SESS_KEY_NEG_FINISH: 5, CONTROL: 7, STATUS: 8, HEART_BEAT: 9,
  DP_QUERY: 10, CONTROL_NEW: 13, DP_QUERY_NEW: 16, UPDATEDPS: 18, LAN_EXT_STREAM: 64,
} as const;
// Commands sent without the "3.x" + 12 zero bytes header.
const NO_HEADER = new Set<number>([CMD.DP_QUERY, CMD.DP_QUERY_NEW, CMD.UPDATEDPS, CMD.HEART_BEAT, CMD.SESS_KEY_NEG_START, CMD.SESS_KEY_NEG_RESP, CMD.SESS_KEY_NEG_FINISH, CMD.LAN_EXT_STREAM]);
const NEGOTIATION = new Set<number>([CMD.SESS_KEY_NEG_START, CMD.SESS_KEY_NEG_RESP, CMD.SESS_KEY_NEG_FINISH]);

const PREFIX_55AA = 0x000055aa;
const SUFFIX_55AA = 0x0000aa55;
const PREFIX_6699 = 0x00006699;
const SUFFIX_6699 = 0x00009966;
const HEAD_55AA = 16; // prefix, seqno, cmd, length
const HEAD_6699 = 18; // prefix, 2 reserved bytes, seqno, cmd, length
const MAX_FRAME = 64 * 1024;

const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

// ── AES ──

export function ecbEncrypt(key: Buffer, data: Buffer, pad = true): Buffer {
  const c = createCipheriv('aes-128-ecb', key, null);
  c.setAutoPadding(pad);
  return Buffer.concat([c.update(data), c.final()]);
}

// PKCS#7 padding is removed without checking it, as tinytuya does (some firmwares pad carelessly).
export function ecbDecrypt(key: Buffer, data: Buffer, unpad = true): Buffer {
  const d = createDecipheriv('aes-128-ecb', key, null);
  d.setAutoPadding(false);
  const raw = Buffer.concat([d.update(data), d.final()]);
  if (!unpad || !raw.length) return raw;
  const n = raw[raw.length - 1]!;
  return n >= 1 && n <= 16 ? raw.subarray(0, raw.length - n) : raw;
}

function gcmEncrypt(key: Buffer, iv: Buffer, plain: Buffer, aad?: Buffer): { ct: Buffer; tag: Buffer } {
  const c = createCipheriv('aes-128-gcm', key, iv);
  if (aad) c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return { ct, tag: c.getAuthTag() };
}

function gcmDecrypt(key: Buffer, iv: Buffer, ct: Buffer, tag: Buffer, aad: Buffer): Buffer {
  const d = createDecipheriv('aes-128-gcm', key, iv);
  d.setAAD(aad);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(ct), d.final()]);
}

// ── frames ──

export interface Frame { seq: number; cmd: number; retcode: number | null; payload: Buffer; ok: boolean }

// 55AA: header, [retcode], payload, CRC32 (3.1–3.3) or HMAC-SHA256 (3.4), suffix.
export function pack55aa(seq: number, cmd: number, payload: Buffer, hmacKey?: Buffer, retcode?: number): Buffer {
  const body = retcode === undefined ? payload : Buffer.concat([u32(retcode), payload]);
  const head = Buffer.alloc(HEAD_55AA);
  head.writeUInt32BE(PREFIX_55AA, 0);
  head.writeUInt32BE(seq >>> 0, 4);
  head.writeUInt32BE(cmd, 8);
  head.writeUInt32BE(body.length + (hmacKey ? 36 : 8), 12);
  const data = Buffer.concat([head, body]);
  const check = hmacKey ? createHmac('sha256', hmacKey).update(data).digest() : u32(crc32(data));
  return Buffer.concat([data, check, u32(SUFFIX_55AA)]);
}

// 6699: header, 12-byte IV, AES-GCM([retcode] + payload) with the header (after the prefix) as AAD, tag, suffix.
export function pack6699(seq: number, cmd: number, payload: Buffer, key: Buffer, retcode?: number, iv: Buffer = randomBytes(12)): Buffer {
  const raw = retcode === undefined ? payload : Buffer.concat([u32(retcode), payload]);
  const head = Buffer.alloc(HEAD_6699);
  head.writeUInt32BE(PREFIX_6699, 0);
  head.writeUInt16BE(0, 4);
  head.writeUInt32BE(seq >>> 0, 6);
  head.writeUInt32BE(cmd, 10);
  head.writeUInt32BE(12 + raw.length + 16, 14);
  const { ct, tag } = gcmEncrypt(key, iv, raw, head.subarray(4));
  return Buffer.concat([head, iv, ct, tag, u32(SUFFIX_6699)]);
}

// The first whole frame in a stream buffer: its bytes and what is left. Garbage before a prefix is dropped.
export function takeFrame(buf: Buffer): { frame: Buffer | null; rest: Buffer } {
  for (;;) {
    const i55 = buf.indexOf(Buffer.from([0, 0, 0x55, 0xaa]));
    const i66 = buf.indexOf(Buffer.from([0, 0, 0x66, 0x99]));
    const at = [i55, i66].filter((i) => i >= 0).sort((a, b) => a - b)[0];
    if (at === undefined) return { frame: null, rest: buf.subarray(Math.max(0, buf.length - 3)) };
    buf = buf.subarray(at);
    const is6699 = at === i66;
    const head = is6699 ? HEAD_6699 : HEAD_55AA;
    if (buf.length < head) return { frame: null, rest: buf };
    const len = buf.readUInt32BE(is6699 ? 14 : 12);
    if (len > MAX_FRAME) { buf = buf.subarray(4); continue; } // not a real frame: look further
    const total = head + len + (is6699 ? 4 : 0);
    if (buf.length < total) return { frame: null, rest: buf };
    return { frame: buf.subarray(0, total), rest: buf.subarray(total) };
  }
}

// Frames from a device carry a 4-byte return code before the payload; frames we send do not.
// retcode: 'yes' strips it, 'no' keeps everything, 'guess' strips it only when JSON follows (UDP broadcasts).
export function unpackFrame(data: Buffer, key: Buffer | null, retcode: 'yes' | 'no' | 'guess' = 'yes'): Frame {
  const prefix = data.readUInt32BE(0);
  if (prefix === PREFIX_55AA) {
    const seq = data.readUInt32BE(4);
    const cmd = data.readUInt32BE(8);
    const len = data.readUInt32BE(12);
    const endLen = key ? 36 : 8;
    if (len < endLen || data.length < HEAD_55AA + len) throw new Error('обрезанный пакет');
    const signed = data.subarray(0, HEAD_55AA + len - endLen);
    let body = data.subarray(HEAD_55AA, HEAD_55AA + len - endLen);
    const check = data.subarray(HEAD_55AA + len - endLen, HEAD_55AA + len - 4);
    const ok = key ? createHmac('sha256', key).update(signed).digest().equals(check) : check.readUInt32BE(0) === crc32(signed);
    let rc: number | null = null;
    if (retcode !== 'no' && body.length >= 4 && (retcode === 'yes' || (body[0] !== 0x7b && body[4] === 0x7b))) { rc = body.readUInt32BE(0); body = body.subarray(4); }
    return { seq, cmd, retcode: rc, payload: body, ok };
  }
  if (prefix === PREFIX_6699) {
    if (!key) throw new Error('пакет 6699 без ключа');
    const seq = data.readUInt32BE(6);
    const cmd = data.readUInt32BE(10);
    const len = data.readUInt32BE(14);
    if (len < 28 || data.length < HEAD_6699 + len) throw new Error('обрезанный пакет');
    const iv = data.subarray(HEAD_6699, HEAD_6699 + 12);
    const ct = data.subarray(HEAD_6699 + 12, HEAD_6699 + len - 16);
    const tag = data.subarray(HEAD_6699 + len - 16, HEAD_6699 + len);
    let body: Buffer;
    try { body = gcmDecrypt(key, iv, ct, tag, data.subarray(4, HEAD_6699)); } catch { return { seq, cmd, retcode: null, payload: Buffer.alloc(0), ok: false }; }
    let rc: number | null = null;
    if (retcode !== 'no' && body.length >= 4 && (retcode === 'yes' || (body[0] !== 0x7b && body[4] === 0x7b))) { rc = body.readUInt32BE(0); body = body.subarray(4); }
    return { seq, cmd, retcode: rc, payload: body, ok: true };
  }
  throw new Error('не пакет Tuya');
}

// ── one connection's encoding: version, key (the local_key, then the session key), sequence ──

export interface Message { cmd: number; retcode: number | null; data: Buffer; json: Record<string, unknown> | null; text: string }

export class TuyaCodec {
  readonly version: TuyaVersion;
  readonly localKey: Buffer;
  key: Buffer;         // the session key once negotiated (3.4, 3.5)
  seq = 1;
  private readonly header: Buffer;

  constructor(version: TuyaVersion, localKey: Buffer) {
    if (localKey.length !== 16) throw new Error('local_key — ровно 16 знаков');
    this.version = version;
    this.localKey = localKey;
    this.key = localKey;
    this.header = Buffer.concat([Buffer.from(version), Buffer.alloc(12)]);
  }

  encode(cmd: number, payload: Buffer): Buffer {
    const seq = this.seq++;
    const withHeader = NO_HEADER.has(cmd) ? payload : Buffer.concat([this.header, payload]);
    switch (this.version) {
      case '3.5': return pack6699(seq, cmd, withHeader, this.key);
      case '3.4': return pack55aa(seq, cmd, ecbEncrypt(this.key, withHeader), this.key);
      case '3.3': {
        const enc = ecbEncrypt(this.key, payload);
        return pack55aa(seq, cmd, NO_HEADER.has(cmd) ? enc : Buffer.concat([this.header, enc]));
      }
      case '3.1': {
        if (cmd !== CMD.CONTROL) return pack55aa(seq, cmd, payload);
        const b64 = ecbEncrypt(this.key, payload).toString('base64');
        const sign = createHash('md5').update(`data=${b64}||lpv=3.1||`).update(this.key).digest('hex').slice(8, 24);
        return pack55aa(seq, cmd, Buffer.from(`3.1${sign}${b64}`));
      }
    }
  }

  // A frame from the device → its payload in plain text (JSON when there is one).
  decode(frame: Buffer): Message {
    const v = this.version;
    const f = unpackFrame(frame, v === '3.4' || v === '3.5' ? this.key : null, 'yes');
    if (!f.ok && v !== '3.1' && v !== '3.3') throw new Error('ключ не подошёл (local_key или версия протокола)');
    let data = f.payload;
    const vb = Buffer.from(v);
    const stripHeader = () => { if (!NEGOTIATION.has(f.cmd) && data.length >= 15 && data.subarray(0, 3).equals(vb)) data = data.subarray(15); };
    if (data.length) {
      if (v === '3.5') stripHeader();
      else if (v === '3.4') { data = this.decrypt(data); stripHeader(); }
      else if (v === '3.3') {
        stripHeader();
        // Encrypted payloads come in whole AES blocks; anything else is plain text (an error message).
        if (data.length && data[0] !== 0x7b && data.length % 16 === 0) data = this.decrypt(data);
      } else if (data.subarray(0, 3).toString() === '3.1') {
        data = this.decrypt(Buffer.from(data.subarray(19).toString(), 'base64'));
      }
    }
    const text = data.toString('utf8').replace(/\0+$/, '');
    let json: Record<string, unknown> | null = null;
    if (text.startsWith('{')) { try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = null; } }
    return { cmd: f.cmd, retcode: f.retcode, data, json, text };
  }

  private decrypt(data: Buffer): Buffer {
    try { return ecbDecrypt(this.key, data); } catch { throw new Error('ключ не подошёл (local_key или версия протокола)'); }
  }

  // 3.4 / 3.5: three messages agree on a key for this connection only.
  startNegotiation(): { frame: Buffer; nonce: Buffer } {
    const nonce = randomBytes(16);
    this.key = this.localKey;
    return { frame: this.encode(CMD.SESS_KEY_NEG_START, nonce), nonce };
  }

  finishNegotiation(nonce: Buffer, answer: Message): Buffer {
    if (answer.cmd !== CMD.SESS_KEY_NEG_RESP) throw new Error(`устройство ответило командой ${answer.cmd} вместо согласования ключа`);
    const p = answer.data;
    if (p.length < 48) throw new Error('ключ не подошёл (local_key или версия протокола)');
    const remote = p.subarray(0, 16);
    const expect = createHmac('sha256', this.localKey).update(nonce).digest();
    if (!expect.equals(p.subarray(16, 48))) throw new Error('ключ не подошёл (local_key)');
    const finish = this.encode(CMD.SESS_KEY_NEG_FINISH, createHmac('sha256', this.localKey).update(remote).digest());
    const mix = Buffer.from(nonce.map((b, i) => b ^ remote[i]!));
    this.key = this.version === '3.4' ? ecbEncrypt(this.localKey, mix, false) : gcmEncrypt(this.localKey, nonce.subarray(0, 12), mix).ct;
    return finish;
  }
}

// ── a device ──

export interface TuyaDeviceOptions {
  host: string;
  id: string;            // the device id (gwId), 20–22 latin letters and digits
  key: string;           // local_key, 16 characters
  version: TuyaVersion;
  port?: number;         // 6668
  timeoutMs?: number;
}

// Data points some old 3.3 firmwares ("device22") have to be asked for by number.
const DEVICE22_DPS = [...Array.from({ length: 10 }, (_, i) => i + 1), ...Array.from({ length: 15 }, (_, i) => i + 20)];

const dpsOf = (json: Record<string, unknown> | null): Dps | null => {
  if (!json) return null;
  const d = (json.dps ?? (json.data as Record<string, unknown> | undefined)?.dps) as Dps | undefined;
  return d && typeof d === 'object' ? d : null;
};

export class TuyaDevice {
  readonly o: Required<TuyaDeviceOptions>;
  device22 = false; // learned: this firmware answers DP_QUERY with "data unvalid"

  constructor(o: TuyaDeviceOptions) {
    this.o = { port: 6668, timeoutMs: 5000, ...o };
  }

  // Every data point the device reports: {"20": true, "22": 500, …}.
  async status(): Promise<Dps> {
    return this.session(async (s) => {
      const v = this.o.version;
      if (v === '3.4' || v === '3.5') return this.ask(s, CMD.DP_QUERY_NEW, {});
      if (!this.device22) {
        const t = String(Math.floor(Date.now() / 1000));
        s.send(CMD.DP_QUERY, { gwId: this.o.id, devId: this.o.id, uid: this.o.id, t });
        for (;;) {
          const m = await s.next();
          if (/data unvalid/.test(m.text)) { this.device22 = true; break; }
          const dps = dpsOf(m.json);
          if (dps) return dps;
          if (m.retcode) throw new Error(`устройство ответило ошибкой ${m.retcode}${m.text ? `: ${m.text}` : ''}`);
        }
      }
      const t = String(Math.floor(Date.now() / 1000));
      return this.ask(s, CMD.CONTROL_NEW, { devId: this.o.id, uid: this.o.id, t, dps: Object.fromEntries(DEVICE22_DPS.map((n) => [String(n), null])) });
    });
  }

  // Sets data points; returns what the device reported back (often only the changed ones, sometimes nothing).
  async set(dps: Dps): Promise<Dps> {
    return this.session(async (s) => {
      const v = this.o.version;
      const t = Math.floor(Date.now() / 1000);
      if (v === '3.4' || v === '3.5') s.send(CMD.CONTROL_NEW, { protocol: 5, t, data: { dps } });
      else s.send(CMD.CONTROL, { devId: this.o.id, uid: this.o.id, t: String(t), dps });
      const got: Dps = {};
      // The answer is an empty acknowledgement, then (usually) a status report with the new values.
      let acked = false;
      for (;;) {
        const m = await s.next(acked ? 1500 : undefined).catch((e: Error) => { if (acked) return null; throw e; });
        if (!m) return got;
        if (m.retcode) throw new Error(`устройство не приняло команду (код ${m.retcode}${m.text ? `: ${m.text}` : ''})`);
        const d = dpsOf(m.json);
        if (d) { Object.assign(got, d); if (acked || Object.keys(d).length) return got; }
        acked = true;
      }
    });
  }

  private async ask(s: Session, cmd: number, body: Record<string, unknown>): Promise<Dps> {
    s.send(cmd, body);
    for (;;) {
      const m = await s.next();
      const dps = dpsOf(m.json);
      if (dps) return dps;
      if (m.retcode) throw new Error(`устройство ответило ошибкой ${m.retcode}${m.text ? `: ${m.text}` : ''}`);
    }
  }

  private async session<T>(fn: (s: Session) => Promise<T>): Promise<T> {
    const s = await Session.open(this.o);
    try {
      if (this.o.version === '3.4' || this.o.version === '3.5') await s.negotiate();
      return await fn(s);
    } finally { s.close(); }
  }
}

class Session {
  private buf: Buffer = Buffer.alloc(0);
  private readonly queue: Message[] = [];
  private waiter: { ok: (m: Message) => void; fail: (e: Error) => void } | null = null;
  private failure: Error | null = null;
  private readonly sock: net.Socket;
  private readonly codec: TuyaCodec;
  private readonly timeoutMs: number;

  private constructor(sock: net.Socket, codec: TuyaCodec, timeoutMs: number) {
    this.sock = sock;
    this.codec = codec;
    this.timeoutMs = timeoutMs;
    sock.on('data', (chunk: Buffer) => this.onData(chunk));
    sock.on('error', (e) => this.fail(new Error(netError(e))));
    sock.on('close', () => this.fail(new Error('устройство закрыло соединение (ключ не тот, или его держит приложение Smart Life)')));
  }

  static open(o: Required<TuyaDeviceOptions>): Promise<Session> {
    return new Promise((ok, fail) => {
      const sock = net.connect({ host: o.host, port: o.port });
      sock.setNoDelay(true);
      const timer = setTimeout(() => { sock.destroy(); fail(new Error(`${o.host}:${o.port} не отвечает`)); }, o.timeoutMs);
      sock.once('error', (e) => { clearTimeout(timer); fail(new Error(netError(e))); });
      sock.once('connect', () => { clearTimeout(timer); ok(new Session(sock, new TuyaCodec(o.version, Buffer.from(o.key, 'latin1')), o.timeoutMs)); });
    });
  }

  async negotiate(): Promise<void> {
    const { frame, nonce } = this.codec.startNegotiation();
    this.sock.write(frame);
    this.sock.write(this.codec.finishNegotiation(nonce, await this.next()));
  }

  send(cmd: number, body: Record<string, unknown>): void {
    this.sock.write(this.codec.encode(cmd, Buffer.from(JSON.stringify(body))));
  }

  next(timeoutMs = this.timeoutMs): Promise<Message> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((ok, fail) => {
      const timer = setTimeout(() => { this.waiter = null; fail(new Error('устройство не ответило')); }, timeoutMs);
      this.waiter = { ok: (m) => { clearTimeout(timer); ok(m); }, fail: (e) => { clearTimeout(timer); fail(e); } };
    });
  }

  close(): void { this.sock.destroy(); }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const { frame, rest } = takeFrame(this.buf);
      this.buf = rest;
      if (!frame) return;
      let m: Message;
      try { m = this.codec.decode(frame); } catch (e) { this.fail(e as Error); return; }
      if (m.cmd === CMD.HEART_BEAT) continue;
      if (this.waiter) { const w = this.waiter; this.waiter = null; w.ok(m); } else this.queue.push(m);
    }
  }

  private fail(e: Error): void {
    this.failure ??= e;
    if (this.waiter) { const w = this.waiter; this.waiter = null; w.fail(this.failure); }
  }
}

function netError(e: Error & { code?: string }): string {
  if (e.code === 'ECONNREFUSED') return 'соединение отклонено (порт 6668 закрыт — не Tuya или другой адрес)';
  if (e.code === 'ECONNRESET') return 'устройство оборвало соединение (ключ не тот, или его держит приложение Smart Life)';
  if (e.code === 'EHOSTUNREACH' || e.code === 'ENETUNREACH') return 'адрес недоступен';
  if (e.code === 'ETIMEDOUT') return 'не отвечает';
  return e.message;
}

// ── who is on the network: Tuya devices announce themselves by UDP broadcast every few seconds ──

export interface Announcement { ip: string; id: string; version: string; productKey: string | null }

const UDP_KEY = createHash('md5').update('yGAdlopoPVldABfn').digest();

export function decodeAnnouncement(msg: Buffer): Announcement | null {
  let text: string;
  try {
    const head = msg.readUInt32BE(0);
    if (head === PREFIX_55AA) {
      const p = unpackFrame(msg, null, 'yes').payload;
      text = p[0] === 0x7b ? p.toString() : ecbDecrypt(UDP_KEY, p).toString();
    } else if (head === PREFIX_6699) text = unpackFrame(msg, UDP_KEY, 'guess').payload.toString();
    else text = ecbDecrypt(UDP_KEY, msg).toString();
    const j = JSON.parse(text.replace(/\0+$/, '')) as Record<string, unknown>;
    if (typeof j.gwId !== 'string' || typeof j.ip !== 'string') return null;
    return { ip: j.ip, id: j.gwId, version: String(j.version ?? '?'), productKey: typeof j.productKey === 'string' ? j.productKey : null };
  } catch { return null; }
}

// Listens for announcements (ports 6666, 6667, 7000) for a few seconds; each device once.
export async function scan(seconds = 8, ports = [6666, 6667, 7000]): Promise<Announcement[]> {
  const found = new Map<string, Announcement>();
  const socks = await Promise.all(ports.map((port) => new Promise<dgram.Socket | null>((ok) => {
    const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    s.on('message', (msg) => { const a = decodeAnnouncement(msg); if (a) found.set(a.id, a); });
    s.once('error', () => { s.close(); ok(null); });
    s.bind(port, () => ok(s));
  })));
  await new Promise((r) => setTimeout(r, seconds * 1000));
  for (const s of socks) s?.close();
  return [...found.values()];
}
