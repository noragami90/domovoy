// MIoT spec → rule attributes. Every newer Mi Home device publishes a spec (miot-spec.org): services
// with properties (siid/piid) and actions (siid/aiid). We turn it into flat attributes like CUBE's:
// "humidifier.on" → power = "on"/"off", "environment.relative-humidity" → humidity, value lists
// (vacuum status 1…6) → their names ("sweeping"), actions → attr "command" (start, stop, dock…).
// The spec is fetched once per model and cached next to the engine's data.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Attrs, Value } from '../cube/normalize.ts';
import type { PropRef, PropValue } from './miio.ts';

interface RawProp { iid: number; type: string; format: string; access: string[]; 'value-list'?: { value: number; description: string }[]; 'value-range'?: number[] }
interface RawService { iid: number; type: string; properties?: RawProp[]; actions?: { iid: number; type: string; in?: number[] }[]; events?: { iid: number; type: string }[] }
export interface RawSpec { type: string; services: RawService[] }

export interface SpecProp extends PropRef {
  attr: string;
  format: string;
  readable: boolean;
  writable: boolean;
  values?: { value: number; name: string }[]; // value list: numbers with names
  range?: [number, number, number];
  onOff?: boolean;                            // a bool shown as "on"/"off" (power)
}
export interface SpecAction { siid: number; aiid: number; name: string }
export interface Profile { model: string; category: string; props: SpecProp[]; actions: Map<string, SpecAction>; events?: Map<string, string> } // events: name → "siid.eiid"

const kind = (type: string) => type.split(':')[3] ?? type; // urn:miot-spec-v2:property:on:… → "on"
const slug = (s: string) => s.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Services that are noise for rules: identity, maps, timers, logs, raw protocol blobs.
const SKIP_SERVICES = new Set(['device-information', 'map', 'time', 'clean-logs', 'audio', 'do-not-disturb', 'other']);
// The main switch of each device kind becomes "power".
const POWER_SERVICES = new Set(['humidifier', 'dehumidifier', 'air-purifier', 'fan', 'light', 'heater', 'switch', 'television', 'speaker', 'air-conditioner']);
const ALIASES: Record<string, string> = {
  'environment.relative-humidity': 'humidity',
  'environment.temperature': 'temperature',
  'environment.pm2.5-density': 'pm25',
  'battery.battery-level': 'battery',
  'battery.charging-state': 'charging',
  'vacuum.status': 'status',
  'vacuum.fault': 'fault',
  'vacuum.mode': 'mode',
};
// Short words for common actions; the spec name always works too.
const ACTION_ALIASES: Record<string, string[]> = {
  start: ['start-sweep', 'start-clean'],
  stop: ['stop-sweeping', 'stop-clean'],
  pause: ['pause-sweeping', 'pause'],
  dock: ['start-charge'],
};

export function buildProfile(model: string, spec: RawSpec): Profile {
  const props: SpecProp[] = [];
  const actions = new Map<string, SpecAction>();
  const events = new Map<string, string>();
  const used = new Set<string>();
  const unique = (name: string, siid: number) => {
    const n = used.has(name) ? `${name}.${siid}` : name; // two services of one type (two brushes)
    used.add(n);
    return n;
  };
  const device = kind(spec.type); // urn:miot-spec-v2:device:humidifier:… → "humidifier": its main service
  for (const s of spec.services) {
    const service = kind(s.type);
    if (SKIP_SERVICES.has(service)) continue;
    for (const p of s.properties ?? []) {
      if (p.format === 'string' || !p.access.length) continue;
      const prop = kind(p.type);
      const full = `${service}.${prop}`;
      const isPower = prop === 'on' && p.format === 'bool' && POWER_SERVICES.has(service);
      // The main service's properties go without a prefix (target_humidity); others keep it (filter.filter_life_level).
      const plain = service === device || service === prop ? prop : full;
      const base = isPower ? 'power' : ALIASES[full] ?? plain.replace(/-/g, '_');
      props.push({
        attr: unique(base, s.iid), siid: s.iid, piid: p.iid, format: p.format,
        readable: p.access.includes('read'), writable: p.access.includes('write'),
        ...(p['value-list']?.length ? { values: p['value-list'].map((v) => ({ value: v.value, name: slug(v.description) || String(v.value) })) } : {}),
        ...(p['value-range']?.length === 3 ? { range: p['value-range'] as [number, number, number] } : {}),
        ...(isPower || (p.format === 'bool' && prop === 'on') ? { onOff: true } : {}),
      });
    }
    for (const ev of s.events ?? []) { const name = kind(ev.type); if (!events.has(name)) events.set(name, `${s.iid}.${ev.iid}`); }
    for (const a of s.actions ?? []) {
      if (a.in?.length) continue; // actions that need arguments (room ids, voice) are left out for now
      const name = kind(a.type);
      if (/^get(-|$)|calibration/.test(name)) continue; // the app's own requests, not commands for people
      const key = actions.has(name) ? `${name}.${s.iid}` : name;
      actions.set(key, { siid: s.iid, aiid: a.iid, name: key });
    }
  }
  for (const [alias, names] of Object.entries(ACTION_ALIASES)) {
    const hit = names.map((n) => actions.get(n)).find(Boolean);
    if (hit && !actions.has(alias)) actions.set(alias, hit);
  }
  return { model, category: device, props, actions, events };
}

// Values as rules see them: value lists by name, on/off for switches, numbers as numbers.
export function toAttrs(profile: Profile, results: PropValue[]): Attrs {
  const attrs: Attrs = {};
  for (const r of results) {
    if (r.code !== 0) continue;
    const p = profile.props.find((x) => x.siid === r.siid && x.piid === r.piid);
    if (!p) continue;
    attrs[p.attr] = present(p, r.value);
  }
  return attrs;
}

function present(p: SpecProp, v: unknown): Value {
  if (p.onOff && typeof v === 'boolean') return v ? 'on' : 'off';
  if (p.values && typeof v === 'number') return p.values.find((x) => x.value === v)?.name ?? v;
  return v === undefined ? null : (v as Value);
}

export type Write = { kind: 'prop'; prop: SpecProp; value: unknown } | { kind: 'action'; action: SpecAction };

// A rule's "set" → what to send. command = <action>; anything else must be a writable property.
export function planWrite(profile: Profile, attr: string, value: Value): Write {
  if (attr === 'command') {
    const action = profile.actions.get(String(value).trim().toLowerCase());
    if (!action) throw new Error(`команды «${value}» нет; есть: ${[...profile.actions.keys()].join(', ') || '—'}`);
    return { kind: 'action', action };
  }
  const prop = profile.props.find((p) => p.attr === attr);
  if (!prop) throw new Error(`у устройства нет «${attr}»`);
  if (!prop.writable) throw new Error(`«${attr}» только для чтения`);
  return { kind: 'prop', prop, value: encode(prop, value) };
}

function encode(p: SpecProp, v: Value): unknown {
  if (p.format === 'bool') {
    if (v === true || v === 'on' || v === 'true') return true;
    if (v === false || v === 'off' || v === 'false') return false;
    throw new Error(`«${p.attr}» принимает on/off, получено: ${String(v)}`);
  }
  if (p.values) {
    const hit = p.values.find((x) => x.name === String(v).toLowerCase() || x.value === Number(v));
    if (!hit) throw new Error(`«${p.attr}» принимает: ${p.values.map((x) => x.name).join(', ')}`);
    return hit.value;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`«${p.attr}» — число, получено: ${String(v)}`);
  if (p.range && (n < p.range[0] || n > p.range[1])) throw new Error(`«${p.attr}» от ${p.range[0]} до ${p.range[1]}`);
  return p.format.startsWith('float') ? n : Math.round(n);
}

// Why a humidifier must not be switched on, from its last read values; null when nothing is wrong.
// fault: named faults of newer models; water_level: 0 is an empty tank, and on models with a 0…128
// scale (zhimi ca4) 127 means the tank is taken off.
export function waterProblem(profile: Profile, attrs: Attrs): string | null {
  const fault = attrs.fault;
  if (fault === 'insufficient-water') return 'в баке нет воды';
  if (fault === 'water-separation') return 'снят бак';
  const level = attrs.water_level;
  if (typeof level !== 'number') return null;
  const max = profile.props.find((p) => p.attr === 'water_level')?.range?.[1];
  if (max !== undefined && max > 100 && level === 127) return 'снят бак';
  if (level <= 0) return 'в баке нет воды';
  return null;
}

// The tank over time. Many humidifiers (deerma jsq2w) learn the tank is empty only once switched on:
// they start, stop by themselves and raise "no water", and the fault clears again when they are off.
// So "dry" is remembered until there is a sign of a refill. Signs come from the local poll and from
// the events Mi Home gets through the cloud (the local protocol has no events).
export const DRY_EVENTS = ['low-water-level', 'lack-of-water'];          // zhimi ca4, deerma
export const REFILL_EVENTS = ['water-box-off', 'bring-water-tank'];      // the tank taken off / put back
const truthy = (v: Value | undefined) => v === true || v === 'on';

export function waterLevelHalf(profile: Profile): number | null {
  const max = profile.props.find((p) => p.attr === 'water_level')?.range?.[1];
  return max === undefined ? null : (max > 100 ? 125 : max) / 2;
}

// One poll: did it show an empty tank, or a sign the tank was handled (taken off, put back, filled)?
export function tankSigns(profile: Profile, attrs: Attrs, prev: Attrs | null): { dry: boolean; refill: boolean } {
  const level = attrs.water_level;
  const half = waterLevelHalf(profile);
  const dry = attrs.fault === 'insufficient-water' || truthy(attrs['custom.water_shortage_fault']) || (typeof level === 'number' && level <= 0);
  const tank = 'custom.the_tank_filed';
  const refill = attrs.fault === 'water-separation'
    || (typeof level === 'number' && half !== null && (level >= half || (half > 50 && level === 127)))
    || (!!prev && tank in attrs && tank in prev && attrs[tank] !== prev[tank]);
  return { dry, refill };
}

// Downloads the spec of a model (newest released version) once; later starts read the cache.
export async function loadSpec(model: string, cacheDir: string, fetchImpl: typeof fetch = fetch): Promise<RawSpec> {
  if (!/^[a-z0-9_.-]+$/i.test(model)) throw new Error(`странное имя модели: ${model}`);
  const file = join(cacheDir, `${model}.json`);
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as RawSpec;
  const get = async (url: string) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`miot-spec.org ответил ${res.status}`);
    return res.json();
  };
  const index = await get('https://miot-spec.org/miot-spec-v2/instances?status=released') as { instances: { model: string; version: number; type: string }[] };
  const newest = index.instances.filter((i) => i.model === model).sort((a, b) => b.version - a.version)[0];
  if (!newest) throw new Error(`для модели ${model} нет спецификации MIoT (старое устройство miIO?)`);
  const spec = await get(`https://miot-spec.org/miot-spec-v2/instance?type=${encodeURIComponent(newest.type)}`) as RawSpec;
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(file, JSON.stringify(spec));
  return spec;
}
