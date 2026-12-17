// What a Tuya device's data points mean. Bulbs come in three layouts (as tinytuya names them):
//   B — DP 20 switch, 21 mode, 22 brightness 10–1000, 23 white temperature 0–1000, 24 colour "hhhhssssvvvv";
//   A — DP 1 switch, 2 mode, 3 brightness 25–255, 4 temperature 0–255, 5 colour "rrggbb0hhhssvv";
//   C — DP 1 switch, 2 brightness 25–255, 3 temperature (white only, no colour).
// Anything else is a plain switch (DP 1 → power, several switches → toggle.N) with its other points as dp.N.
// Rules see: power on/off, brightness 1–100 %, color_temp 0–100 % (0 — warm, 100 — cold), color "#rrggbb",
// mode white | colour | scene | music.
import type { Attrs, Value } from '../cube/normalize.ts';
import type { DeviceControls } from '../xiaomi/controls.ts';
import type { Dps } from './protocol.ts';

export type BulbType = 'A' | 'B' | 'C';
export type Profile =
  | { kind: 'bulb'; type: BulbType; dp: { power: string; mode?: string; brightness?: string; temp?: string; colour?: string }; min: number; max: number; hex: 'rgb8' | 'hsv16' }
  | { kind: 'switch'; switches: string[] };

const LAYOUT: Record<BulbType, { power: number; mode?: number; brightness?: number; temp?: number; colour?: number; min: number; max: number; hex: 'rgb8' | 'hsv16' }> = {
  A: { power: 1, mode: 2, brightness: 3, temp: 4, colour: 5, min: 25, max: 255, hex: 'rgb8' },
  B: { power: 20, mode: 21, brightness: 22, temp: 23, colour: 24, min: 10, max: 1000, hex: 'hsv16' },
  C: { power: 1, brightness: 2, temp: 3, min: 25, max: 255, hex: 'rgb8' },
};

export function detect(dps: Dps): Profile {
  const has = (n: number) => String(n) in dps;
  let type: BulbType | null = null;
  if (has(20) && has(21) && !has(1)) type = 'B';
  else if (has(1) && has(2) && typeof dps['1'] === 'boolean') {
    if (typeof dps['2'] === 'string' && /^(white|colou?r|scene|music)/.test(dps['2'])) type = 'A';
    // Only 1–3, all numbers: a dimmable white bulb (a dimmer switch adds a string "bulb type" point).
    else if (Object.keys(dps).every((k) => ['1', '2', '3'].includes(k)) && typeof dps['2'] === 'number') type = 'C';
  }
  if (type) {
    const l = LAYOUT[type];
    const pick = (n?: number) => (n !== undefined && has(n) ? String(n) : undefined);
    return { kind: 'bulb', type, dp: { power: String(l.power), mode: pick(l.mode), brightness: pick(l.brightness), temp: pick(l.temp), colour: pick(l.colour) }, min: l.min, max: l.max, hex: l.hex };
  }
  const switches = Object.keys(dps).filter((k) => Number(k) >= 1 && Number(k) <= 8 && typeof dps[k] === 'boolean').sort((a, b) => Number(a) - Number(b));
  return { kind: 'switch', switches };
}

export const category = (p: Profile | null) => (p?.kind === 'bulb' ? 'light' : 'switch');

const onOff = (v: unknown) => (v === true ? 'on' : v === false ? 'off' : null);
const pct = (raw: number, max: number) => Math.max(0, Math.min(100, Math.round((raw * 100) / max)));

export function toAttrs(p: Profile, dps: Dps): Attrs {
  const a: Attrs = {};
  if (p.kind === 'switch') {
    if (p.switches.length === 1) a.power = onOff(dps[p.switches[0]!]);
    else for (const k of p.switches) a[`toggle.${k}`] = onOff(dps[k]);
    for (const [k, v] of Object.entries(dps)) {
      if (p.switches.includes(k)) continue;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') a[`dp.${k}`] = v;
    }
    return a;
  }
  a.power = onOff(dps[p.dp.power]);
  const mode = p.dp.mode ? dps[p.dp.mode] : undefined;
  if (typeof mode === 'string') a.mode = mode.startsWith('scene') ? 'scene' : mode === 'color' ? 'colour' : mode;
  const hsv = p.dp.colour && typeof dps[p.dp.colour] === 'string' ? parseColour(dps[p.dp.colour] as string, p.hex) : null;
  const bright = p.dp.brightness ? dps[p.dp.brightness] : undefined;
  // In colour mode the lamp's brightness is the colour's own value (V), not the white brightness point.
  if (a.mode === 'colour' && hsv) a.brightness = Math.max(1, Math.round(hsv.v * 100));
  else if (typeof bright === 'number') a.brightness = Math.max(1, pct(bright, p.max));
  const temp = p.dp.temp ? dps[p.dp.temp] : undefined;
  if (typeof temp === 'number') a.color_temp = pct(temp, p.max);
  // The colour itself, at full brightness — only while the lamp shows it: in white mode the colour point
  // still holds the last colour used, which would read as "the lamp is red".
  if (hsv && (!a.mode || a.mode === 'colour')) a.color = rgbHex(hsvToRgb(hsv.h, hsv.s, hsv.v === 0 ? 0 : 1));
  return a;
}

// attr = value from a rule, a scene or the panel → the data points to send.
export function planSet(p: Profile, attr: string, value: Value, attrs: Attrs): Dps {
  if (p.kind === 'switch') {
    const sw = attr === 'power' && p.switches.length === 1 ? p.switches[0]! : /^toggle\.(\d+)$/.exec(attr)?.[1];
    if (sw && p.switches.includes(sw)) return { [sw]: needOnOff(attr, value) };
    const dp = /^dp\.(\d+)$/.exec(attr)?.[1];
    if (dp) return { [dp]: value };
    throw new Error(`у этого устройства нет «${attr}»: есть ${[...(p.switches.length === 1 ? ['power'] : p.switches.map((k) => `toggle.${k}`)), 'dp.N'].join(', ')}`);
  }
  const { dp } = p;
  switch (attr) {
    case 'power': return { [dp.power]: needOnOff(attr, value) };
    case 'brightness': {
      const n = percent(attr, value, 1);
      if (attrs.mode === 'colour' && dp.colour && typeof attrs.color === 'string') {
        const { h, s } = rgbToHsv(parseHex(attrs.color)!);
        return { [dp.colour]: formatColour(h, s, n / 100, p.hex) };
      }
      if (!dp.brightness) throw new Error('у этой лампы яркость не меняется');
      return { ...(dp.mode && attrs.mode !== 'white' ? { [dp.mode]: 'white' } : {}), [dp.brightness]: Math.max(p.min, Math.round((p.max * n) / 100)) };
    }
    case 'color_temp': {
      if (!dp.temp) throw new Error('у этой лампы нет тёплого и холодного белого');
      const n = percent(attr, value, 0);
      return { ...(dp.mode ? { [dp.mode]: 'white' } : {}), [dp.temp]: Math.round((p.max * n) / 100) };
    }
    case 'color': {
      if (!dp.colour) throw new Error('эта лампа не цветная');
      const rgb = parseColor(value);
      const hsv = rgbToHsv(rgb);
      // The colour keeps the lamp's current brightness unless the colour itself is dark.
      const v = typeof attrs.brightness === 'number' && hsv.v >= 0.99 ? attrs.brightness / 100 : hsv.v;
      return { ...(dp.mode ? { [dp.mode]: 'colour' } : {}), [dp.colour]: formatColour(hsv.h, hsv.s, Math.max(0.01, v), p.hex) };
    }
    case 'mode': {
      if (!dp.mode) throw new Error('у этой лампы нет режимов');
      const m = String(value).trim().toLowerCase();
      const known: Record<string, string> = { white: 'white', белый: 'white', colour: 'colour', color: 'colour', цвет: 'colour', цветной: 'colour', scene: 'scene', сцена: 'scene', music: 'music', музыка: 'music' };
      if (!known[m]) throw new Error('mode — white, colour, scene или music');
      return { [dp.mode]: known[m] };
    }
  }
  throw new Error(`у лампы есть power, brightness, color_temp${dp.colour ? ', color' : ''}${dp.mode ? ', mode' : ''} — нет «${attr}»`);
}

export function bulbControls(p: Profile, attrs: Attrs): DeviceControls | null {
  if (p.kind !== 'bulb') return null;
  const settings: DeviceControls['settings'] = [];
  if (p.dp.brightness || p.dp.colour) settings.push({ key: 'brightness', kind: 'range', min: 1, max: 100, step: 10, extra: false });
  if (p.dp.temp) settings.push({ key: 'color_temp', kind: 'range', min: 0, max: 100, step: 10, extra: false });
  if (p.dp.colour) settings.push({ key: 'color', kind: 'color', extra: false });
  if (p.dp.mode) settings.push({ key: 'mode', kind: 'list', values: ['white', 'colour', 'scene', 'music'], labels: ['белый', 'цвет', 'сцена', 'музыка'], extra: true });
  return { main: ['power', 'brightness', 'color_temp', 'color', 'mode'].filter((k) => k in attrs), commands: [], settings };
}

// ── values ──

function needOnOff(attr: string, value: Value): boolean {
  if (value === true || value === 'on') return true;
  if (value === false || value === 'off') return false;
  throw new Error(`${attr} принимает on/off, получено: ${String(value)}`);
}

function percent(attr: string, value: Value, min: number): number {
  const n = typeof value === 'number' ? value : Number(String(value).replace('%', '').replace(',', '.').trim());
  if (!Number.isFinite(n)) throw new Error(`${attr} — число от ${min} до 100, получено: ${String(value)}`);
  return Math.max(min, Math.min(100, Math.round(n)));
}

const NAMED: Record<string, string> = {
  красный: '#ff0000', оранжевый: '#ff8000', жёлтый: '#ffff00', желтый: '#ffff00', зелёный: '#00ff00', зеленый: '#00ff00',
  голубой: '#00ffff', синий: '#0000ff', фиолетовый: '#8000ff', розовый: '#ff00c0', белый: '#ffffff',
  red: '#ff0000', orange: '#ff8000', yellow: '#ffff00', green: '#00ff00', cyan: '#00ffff', blue: '#0000ff', purple: '#8000ff', pink: '#ff00c0', white: '#ffffff',
};

function parseColor(value: Value): [number, number, number] {
  const s = String(value).trim().toLowerCase();
  const rgb = parseHex(NAMED[s] ?? s);
  if (!rgb) throw new Error(`color — вида #ff8800 или словом (красный, синий…), получено: ${String(value)}`);
  return rgb;
}

function parseHex(s: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(s.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const rgbHex = ([r, g, b]: [number, number, number]) => `#${[r, g, b].map((x) => Math.round(x).toString(16).padStart(2, '0')).join('')}`;

// h 0–360, s and v 0–1.
export function parseColour(raw: string, hex: 'rgb8' | 'hsv16'): { h: number; s: number; v: number } | null {
  if (hex === 'hsv16' && /^[0-9a-f]{12}$/i.test(raw)) {
    return { h: parseInt(raw.slice(0, 4), 16) % 361, s: Math.min(1, parseInt(raw.slice(4, 8), 16) / 1000), v: Math.min(1, parseInt(raw.slice(8, 12), 16) / 1000) };
  }
  const rgb = parseHex(raw.slice(0, 6));
  return /^[0-9a-f]{6}/i.test(raw) && rgb ? rgbToHsv(rgb) : null;
}

export function formatColour(h: number, s: number, v: number, hex: 'rgb8' | 'hsv16'): string {
  const x = (n: number, w: number) => Math.round(n).toString(16).padStart(w, '0');
  if (hex === 'hsv16') return `${x(h, 4)}${x(s * 1000, 4)}${x(v * 1000, 4)}`;
  const [r, g, b] = hsvToRgb(h, s, v);
  return `${x(r, 2)}${x(g, 2)}${x(b, 2)}${x(h, 4)}${x(s * 255, 2)}${x(v * 255, 2)}`;
}

function rgbToHsv([r, g, b]: [number, number, number]): { h: number; s: number; v: number } {
  const max = Math.max(r, g, b) / 255;
  const min = Math.min(r, g, b) / 255;
  const d = max - min;
  let h = 0;
  if (d > 0) {
    const [R, G, B] = [r / 255, g / 255, b / 255];
    h = max === R ? ((G - B) / d) % 6 : max === G ? (B - R) / d + 2 : (R - G) / d + 4;
    h = Math.round(h * 60);
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255].map((n) => Math.round(n)) as [number, number, number];
}
