// Maps and rooms of a robot vacuum, over the local network. Newer MIoT vacuums (ijai — Xiaomi S10/S12,
// Mi Robot Vacuum-Mop 2…) answer a "map" service: the list of saved maps, the rooms of each map, switching
// the current map; the vacuum service cleans given rooms. Room names are the ones set in Mi Home.
// Rules address rooms by name or id: set rooms = "Кухня, Спальня" or "10,11".
import type { RawSpec } from './spec.ts';

export interface RoomActions {
  mapList: Ref;                    // get-map-list → [{name, id, cur}]
  roomList: Ref & { inPiid: number }; // get-map-room-list(map id) → [{name, id}]
  setMap: (Ref & { inPiid: number }) | null;
  sweep: Ref & { inPiid: number };    // start-room-sweep("10,11")
  // set-room-clean("10,11", mode, start): what ijai vacuums actually obey — they accept start-room-sweep and do nothing
  roomClean: (Ref & { ids: number; mode: number; oper: number }) | null;
}
interface Ref { siid: number; aiid: number }

export interface VacuumMap { id: number; name: string; current: boolean }
export interface VacuumRoom { id: number; name: string }
export interface RoomsState { maps: VacuumMap[]; rooms: VacuumRoom[]; at: number }

const kind = (type: string) => type.split(':')[3] ?? type;

// Finds the actions in a spec; null when the vacuum has no room cleaning.
export function roomActions(spec: RawSpec): RoomActions | null {
  const found = new Map<string, { siid: number; aiid: number; in: number[]; service: string }>();
  const props = new Map<string, string>(); // "siid/piid" → property name
  for (const s of spec.services) {
    for (const p of s.properties ?? []) props.set(`${s.iid}/${p.iid}`, kind(p.type));
    for (const a of s.actions ?? []) {
      const name = kind(a.type);
      // the vacuum service's own start-room-sweep wins over a same-named one elsewhere
      if (!found.has(name) || kind(s.type) === 'vacuum') found.set(name, { siid: s.iid, aiid: a.iid, in: a.in ?? [], service: kind(s.type) });
    }
  }
  const one = (name: string, inputs: number) => {
    const a = found.get(name);
    return a && a.in.length === inputs ? { siid: a.siid, aiid: a.aiid, inPiid: a.in[0]! } : null;
  };
  const mapList = one('get-map-list', 0);
  const roomList = one('get-map-room-list', 1);
  const sweep = one('start-room-sweep', 1);
  if (!mapList || !roomList || !sweep) return null;
  return { mapList: { siid: mapList.siid, aiid: mapList.aiid }, roomList, setMap: one('set-cur-map', 1), sweep, roomClean: roomCleanAction(found.get('set-room-clean'), props) };
}

function roomCleanAction(a: { siid: number; aiid: number; in: number[] } | undefined, props: Map<string, unknown>): RoomActions['roomClean'] {
  if (!a || a.in.length !== 3) return null;
  const name = (piid: number) => String(props.get(`${a.siid}/${piid}`) ?? '');
  const ids = a.in.find((p) => /ids/.test(name(p)));
  const mode = a.in.find((p) => /mode/.test(name(p)));
  const oper = a.in.find((p) => /oper/.test(name(p)));
  return ids && mode && oper ? { siid: a.siid, aiid: a.aiid, ids, mode, oper } : null;
}

type Call = (method: string, params: unknown) => Promise<unknown>;

// The answer's out list carries one JSON string.
function outJson(r: unknown): unknown {
  const res = r as { code?: number; out?: { value?: unknown }[] } | undefined;
  if (res?.code !== undefined && res.code !== 0) throw new Error(`пылесос отказал (код ${res.code})`);
  const raw = res?.out?.[0]?.value;
  if (typeof raw !== 'string') return [];
  try { return JSON.parse(raw); } catch { return []; }
}

export async function readRooms(call: Call, a: RoomActions, now: number): Promise<RoomsState> {
  const rawMaps = outJson(await call('action', { did: 'maps', siid: a.mapList.siid, aiid: a.mapList.aiid, in: [] }));
  const maps: VacuumMap[] = (Array.isArray(rawMaps) ? rawMaps : [])
    .filter((m): m is { id: number; name?: string; cur?: boolean } => typeof m?.id === 'number')
    .map((m, i) => ({ id: m.id, name: String(m.name || `Карта ${i + 1}`), current: !!m.cur }));
  const current = maps.find((m) => m.current) ?? maps[0];
  let rooms: VacuumRoom[] = [];
  if (current) {
    const raw = outJson(await call('action', { did: 'rooms', siid: a.roomList.siid, aiid: a.roomList.aiid, in: [{ piid: a.roomList.inPiid, value: current.id }] }));
    rooms = (Array.isArray(raw) ? raw : [])
      .filter((r): r is { id: number; name?: string } => typeof r?.id === 'number')
      .map((r) => ({ id: r.id, name: niceRoomName(String(r.name ?? ''), r.id) }));
  }
  return { maps, rooms, at: now };
}

// Rooms never named in Mi Home come back as "room1", "room2"…
function niceRoomName(name: string, id: number): string {
  const m = /^room\s*(\d+)$/i.exec(name.trim());
  if (m) return `Комната ${m[1]}`;
  return name.trim() || `Комната ${id}`;
}

// "Кухня, спальня" / "10,11" / [10, 11] → room ids, checked against the known rooms.
export function resolveRooms(value: unknown, rooms: VacuumRoom[]): number[] {
  const parts = Array.isArray(value) ? value.map(String) : String(value ?? '').split(/[,;]/);
  const ids: number[] = [];
  for (const raw of parts.map((p) => p.trim()).filter(Boolean)) {
    const byName = rooms.find((r) => r.name.toLowerCase() === raw.toLowerCase());
    const id = byName?.id ?? (/^\d+$/.test(raw) ? Number(raw) : NaN);
    if (!Number.isFinite(id)) throw new Error(`нет комнаты «${raw}»; есть: ${rooms.map((r) => r.name).join(', ') || '— (разметь комнаты в Mi Home)'}`);
    if (rooms.length && !rooms.some((r) => r.id === id)) throw new Error(`нет комнаты с номером ${id} на текущей карте`);
    if (!ids.includes(id)) ids.push(id);
  }
  if (!ids.length) throw new Error('какие комнаты убрать? Например: rooms = "Кухня, Спальня"');
  return ids;
}

export function resolveMap(value: unknown, maps: VacuumMap[]): VacuumMap {
  const raw = String(value ?? '').trim();
  const hit = maps.find((m) => m.name.toLowerCase() === raw.toLowerCase() || String(m.id) === raw);
  if (!hit) throw new Error(`нет карты «${raw}»; есть: ${maps.map((m) => m.name).join(', ') || '—'}`);
  return hit;
}

export async function sweepRooms(call: Call, a: RoomActions, ids: number[]): Promise<void> {
  const rc = a.roomClean;
  if (rc) {
    // room ids as a string (a number is ignored), mode 0 = whole room, oper 1 = start
    outJson(await call('action', { did: 'sweep', siid: rc.siid, aiid: rc.aiid, in: [{ piid: rc.ids, value: ids.join(',') }, { piid: rc.mode, value: 0 }, { piid: rc.oper, value: 1 }] }));
    return;
  }
  outJson(await call('action', { did: 'sweep', siid: a.sweep.siid, aiid: a.sweep.aiid, in: [{ piid: a.sweep.inPiid, value: ids.join(',') }] }));
}

export async function switchMap(call: Call, a: RoomActions, id: number): Promise<void> {
  if (!a.setMap) throw new Error('этот пылесос не переключает карты');
  outJson(await call('action', { did: 'map', siid: a.setMap.siid, aiid: a.setMap.aiid, in: [{ piid: a.setMap.inPiid, value: id }] }));
}
