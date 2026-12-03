// The map of an ijai vacuum (Xiaomi S10/S12, Mi Robot Vacuum-Mop 2…), as the vacuum uploads it to the
// Xiaomi cloud: AES-encrypted, zlib-packed protobuf "RobotMap". The key is derived from the vacuum's wifi
// serial number, the owner's Mi account id, the device id, its model and MAC — the same recipe as the
// open-source vacuum-map-parser-ijai (Apache-2.0). The result is a picture the panel draws on a canvas:
// one byte per cell (room id / floor / wall), plus the charger, the robot, its path and room names.
import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { inflateRawSync, inflateSync, unzipSync } from 'node:zlib';

export interface IjaiKeyParts { wifiSn: string; ownerId: string; deviceId: string; model: string; mac: string }

// Models whose map key is used as raw hex bytes (the rest use 16 characters of it as text).
const HEX_KEY = new Set(['v1', 'v2', 'v3', 'v13', 'v15', 'v17', 'v18', 'v19', 'sz02', 'c101', 'c103', 'c104', 'c101eu', 'b106eu', 'b106tr']);
const short = (model: string) => (model.split('.').at(-1) ?? '').toLowerCase();

export function ijaiKey(p: IjaiKeyParts): string {
  const mac = p.mac.toLowerCase().split(':').join('');
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(mac + model4(p.model), 'utf8'), null); // 12 + 4 characters
  const aes = Buffer.concat([cipher.update(`${p.wifiSn}+${p.ownerId}+${p.deviceId}`, 'utf8'), cipher.final()]).toString('base64');
  const md5 = createHash('md5').update(aes, 'utf8').digest('hex');
  return HEX_KEY.has(short(p.model)) ? md5 : md5.slice(8, -8).toUpperCase();
}

function model4(model: string): string {
  const m = model.split('.').at(-1) ?? '';
  if (m.length === 2) return `00${m}`;
  if (m.length === 3) return `0${m}`;
  return m.length > 4 ? m.slice(-4) : m;
}

// The key did not fit (as opposed to a map that decrypted but could not be read).
export class KeyMismatch extends Error {}

// Cloud file → protobuf bytes.
export function unpackIjai(raw: Buffer, p: IjaiKeyParts): Buffer {
  const text = raw.toString('latin1').trim();
  const data = /^[A-Za-z0-9+/=\s]+$/.test(text) ? Buffer.from(text, 'base64') : raw;
  if (!data.length || data.length % 16) throw new Error(`файл карты странной длины (${data.length} байт) — не похож на зашифрованную карту`);
  const key = ijaiKey(p);
  const keyBytes = HEX_KEY.has(short(p.model)) ? Buffer.from(key, 'hex') : Buffer.from(key, 'utf8');
  const d = createDecipheriv('aes-128-ecb', keyBytes, null);
  let plain: Buffer;
  try { plain = Buffer.concat([d.update(data), d.final()]); } catch { throw new KeyMismatch('ключ не подошёл'); }
  // Inside: the zlib stream as hex text (or, on some firmware, as bytes).
  const text2 = plain.toString('latin1').trim();
  const packed = /^[0-9a-fA-F]+$/.test(text2) && text2.length % 2 === 0 ? Buffer.from(text2, 'hex') : plain;
  if (packed === plain && plain[0] !== 0x78 && plain[0] !== 0x1f) throw new KeyMismatch('ключ не подошёл (внутри не карта)');
  for (const inflate of [inflateSync, unzipSync, inflateRawSync]) {
    try { return inflate(packed); } catch { /* next */ }
  }
  throw new Error(`карта расшифровалась, но не распаковалась (начало: ${packed.subarray(0, 4).toString('hex')})`);
}

// ── a minimal protobuf reader: enough for RobotMap ──

type Field = { no: number; wire: number; v: bigint | Buffer };

function readFields(buf: Buffer): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = (): bigint => {
    let r = 0n, shift = 0n;
    for (;;) {
      if (i >= buf.length) throw new Error('карта обрезана');
      const b = buf[i++]!;
      r |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return r;
      shift += 7n;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    const no = tag >>> 3, wire = tag & 7;
    if (wire === 0) out.push({ no, wire, v: varint() });
    else if (wire === 1) { out.push({ no, wire, v: buf.subarray(i, i + 8) }); i += 8; }
    else if (wire === 2) { const n = Number(varint()); out.push({ no, wire, v: buf.subarray(i, i + n) }); i += n; }
    else if (wire === 5) { out.push({ no, wire, v: buf.subarray(i, i + 4) }); i += 4; }
    else if (wire === 3 || wire === 4) continue; // old-style groups: their fields are read flat, harmless here
    else throw new Error(`карта: неизвестный тип поля ${wire}`);
    if (i > buf.length) throw new Error('карта обрезана');
  }
  return out;
}

class Msg {
  private readonly f: Field[];
  constructor(buf: Buffer) { this.f = readFields(buf); }
  private all(no: number) { return this.f.filter((x) => x.no === no); }
  uint(no: number): number { const x = this.all(no).at(-1); return x && typeof x.v === 'bigint' ? Number(x.v) : 0; }
  float(no: number): number { const x = this.all(no).at(-1); return x && Buffer.isBuffer(x.v) && x.wire === 5 ? x.v.readFloatLE(0) : 0; }
  str(no: number): string { const x = this.all(no).at(-1); return x && Buffer.isBuffer(x.v) ? x.v.toString('utf8') : ''; }
  bytes(no: number): Buffer | null { const x = this.all(no).at(-1); return x && Buffer.isBuffer(x.v) ? x.v : null; }
  // A part that does not read as a message is skipped: newer firmware adds fields we don't know.
  msg(no: number): Msg | null { const b = this.bytes(no); return b ? safeMsg(b) : null; }
  msgs(no: number): Msg[] { return this.all(no).filter((x) => Buffer.isBuffer(x.v)).map((x) => safeMsg(x.v as Buffer)).filter((m): m is Msg => !!m); }
}

function safeMsg(b: Buffer): Msg | null {
  try { return new Msg(b); } catch { return null; }
}

// ── the picture ──

export interface Pose { x: number; y: number; a: number } // image cells, y down; a = degrees
export interface MapPicture {
  width: number;
  height: number;
  cells: string;            // base64, one byte per cell, row 0 on top: 0 outside, 1 floor, 2 new, 255 wall, 10…59 room id, 60…109 room cleaned
  rooms: { id: number; name: string; x: number | null; y: number | null }[];
  charger: Pose | null;
  robot: Pose | null;
  path: [number, number][];
  walls: [number, number][][];   // virtual walls and no-go zones, as polylines
  mapName: string | null;
  takenAt?: number;              // when this picture was read from the cloud
  stale?: boolean;               // the newest upload could not be read: this is the last one that could
}

const ROOM_MIN = 10, CLEANED_MIN = 60, CLEANED_MAX = 109;

export function parseIjaiMap(pb: Buffer): MapPicture {
  const m = new Msg(pb);
  const head = m.msg(3);
  if (!head) throw new Error('в карте нет заголовка');
  const width = head.uint(2), height = head.uint(3);
  const minX = head.float(4), minY = head.float(5), maxX = head.float(6), maxY = head.float(7);
  if (!width || !height || width * height > 4_000_000) throw new Error(`странный размер карты ${width}×${height}`);
  const kx = width / (maxX - minX || 1), ky = height / (maxY - minY || 1);
  // map units → image cells; the stored rows go bottom-up, the picture top-down
  const pt = (x: number, y: number): [number, number] => [round1((x - minX) * kx), round1(height - (y - minY) * ky)];
  const pose = (p: Msg | null, xNo: number, yNo: number, phiNo: number): Pose | null => {
    if (!p) return null;
    const x = p.float(xNo), y = p.float(yNo);
    if (!x && !y) return null;
    const [ix, iy] = pt(x, y);
    return { x: ix, y: iy, a: round1(-p.float(phiNo) * 180 / Math.PI) };
  };

  const raw = m.msg(4)?.bytes(1) ?? Buffer.alloc(0);
  const cells = Buffer.alloc(width * height);
  const unpainted = [...new Set(raw)].every((v) => v === 0 || v === 127 || v === 128);
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      let v = raw[r * width + c] ?? 0;
      if (unpainted) v = v === 127 ? 1 : v === 128 ? 255 : 0;
      cells[(height - 1 - r) * width + c] = v;
    }
  }

  // Room label positions: from the map, else the middle of the room's cells.
  const named = new Map(m.msgs(12).map((r) => [r.uint(1), r]));
  const ids = new Set<number>();
  const sum = new Map<number, [number, number, number]>();
  cells.forEach((v, i) => {
    if (v < ROOM_MIN || v > CLEANED_MAX) return;
    const id = v >= CLEANED_MIN ? v - CLEANED_MIN + ROOM_MIN : v;
    ids.add(id);
    const s = sum.get(id) ?? [0, 0, 0];
    s[0] += i % width; s[1] += Math.floor(i / width); s[2]++;
    sum.set(id, s);
  });
  for (const id of named.keys()) ids.add(id);
  const rooms = [...ids].sort((a, b) => a - b).map((id) => {
    const info = named.get(id);
    const post = info?.msg(8);
    const s = sum.get(id);
    const at: [number, number] | null = post && (post.float(1) || post.float(2)) ? pt(post.float(1), post.float(2)) : s ? [Math.round(s[0] / s[2]), Math.round(s[1] / s[2])] : null;
    return { id, name: info?.str(2).trim().replace(/^Комната(\d+)$/, 'Комната $1') || `Комната ${id - ROOM_MIN + 1}`, x: at?.[0] ?? null, y: at?.[1] ?? null };
  });

  const path = (m.msg(6)?.msgs(2) ?? []).map((p) => pt(p.float(2), p.float(3)));
  const walls = m.msgs(9).filter((a) => [2, 3, 6].includes(a.uint(2)))
    .map((a) => a.msgs(4).map((p) => pt(p.float(1), p.float(2))))
    .filter((line) => line.length >= 2)
    .map((line) => (line.length > 2 ? [...line, line[0]!] : line));
  const current = m.msg(8);
  const mapHeadId = head.uint(1);
  const mapName = m.msgs(5).find((x) => x.uint(1) === mapHeadId)?.str(2) || null;
  return {
    width, height, cells: cells.toString('base64'), rooms,
    charger: pose(m.msg(7), 1, 2, 3), robot: pose(current, 3, 4, 5), path, walls, mapName,
  };
}

const round1 = (n: number) => Math.round(n * 10) / 10 || 0; // no -0
