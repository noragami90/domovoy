// What the panel can offer for a Xiaomi device beyond on/off: commands (vacuum: start, dock…; TV: remote keys),
// settings it accepts (mode, target humidity…) and which readings matter most. Everything else a spec lists
// stays available to rules, but the panel tucks it away under "all parameters".
import type { Attrs } from '../cube/normalize.ts';
import { formatValue } from '../explain/explain.ts';
import type { VacuumMap, VacuumRoom } from './rooms.ts';
import type { Profile } from './spec.ts';
import { TV_KEYS } from './tv.ts';

export interface DeviceControls {
  main: string[];                                   // the readings worth a glance, in this order
  commands: { value: string; label: string }[];     // attr "command"
  settings: { key: string; kind: 'list' | 'range' | 'bool' | 'color'; values?: string[]; labels?: string[]; min?: number; max?: number; step?: number; extra: boolean }[];
  rooms?: { maps: VacuumMap[]; rooms: VacuumRoom[]; canSwitchMap: boolean }; // a vacuum that cleans by room
}

const MAIN = ['status', 'battery', 'map', 'humidity', 'temperature', 'target_humidity', 'mode', 'fan_level', 'fault', 'water_level', 'pm25'];
const QUIET_FAULTS = /^(no-?faults?|no-?error|none|normal)$/i;

const COMMAND_LABELS: Record<string, string> = {
  start: 'Старт', stop: 'Стоп', pause: 'Пауза', dock: 'На базу', 'start-mop': 'Только мыть', 'start-sweep-mop': 'Пылесос и мытьё',
  'start-only-sweep': 'Только пылесос', 'stop-charge': 'С базы', 'start-dry': 'Сушить швабру', 'stop-dry': 'Не сушить',
  'start-wash': 'Мыть швабру', 'stop-wash': 'Не мыть швабру', 'find-robot': 'Найти', 'start-room-sweep': 'Уборка комнат',
  volumeup: 'Громче', volumedown: 'Тише', home: 'Домой', back: 'Назад', menu: 'Меню', enter: 'OK',
  up: '▲', down: '▼', left: '◀', right: '▶',
};
const ORDER = ['start', 'pause', 'stop', 'dock'];
// Point, zone and room cleaning need coordinates or room ids from the Mi Home map — not a plain button.
const NEEDS_PLACE = /point|zone|room|segment/;

export function profileControls(profile: Profile, attrs: Attrs): DeviceControls {
  // Aliases (start, dock…) point at the same action as their spec name: keep one entry per action, alias first.
  const seen = new Set<string>();
  const names = [...profile.actions.keys()].sort((a, b) => rank(a) - rank(b));
  const commands = names.flatMap((name) => {
    const a = profile.actions.get(name)!;
    const id = `${a.siid}/${a.aiid}`;
    if (seen.has(id) || NEEDS_PLACE.test(name)) return [];
    seen.add(id);
    return [{ value: name, label: COMMAND_LABELS[name] ?? name }];
  });
  const settings = profile.props.filter((p) => p.writable && p.attr !== 'power' && p.attr in attrs).map((p) => ({
    key: p.attr,
    kind: p.format === 'bool' ? 'bool' as const : p.values ? 'list' as const : 'range' as const,
    ...(p.values ? { values: p.values.map((v) => v.name), labels: p.values.map((v) => formatValue(p.attr, v.name)) } : {}),
    ...(p.range ? { min: p.range[0], max: p.range[1], step: p.range[2] || 1 } : {}),
    extra: p.attr.includes('.') && !MAIN.includes(p.attr),
  }));
  const main = MAIN.filter((k) => k in attrs && !(k === 'fault' && (typeof attrs[k] !== 'string' || QUIET_FAULTS.test(String(attrs[k])))));
  return { main, commands, settings };
}

export function tvControls(): DeviceControls {
  return { main: ['power'], commands: TV_KEYS.filter((k) => k !== 'power').map((k) => ({ value: k, label: COMMAND_LABELS[k] ?? k })), settings: [] };
}

function rank(name: string): number {
  const i = ORDER.indexOf(name);
  return i >= 0 ? i : ORDER.length + (COMMAND_LABELS[name] ? 0 : 1);
}
