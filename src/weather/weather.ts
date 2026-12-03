// Outdoor weather from Open-Meteo (free, no key): fetched every 15 minutes for config.location, cached,
// shown on the panel's home screen and kept as a virtual device "Погода" that rules can read.
// When the service can't be reached the last value stays; after STALE_MS it is dropped quietly.
import type { Device } from '../cube/normalize.ts';
import type { Place } from '../engine/time.ts';

// What the sky looks like — drives the picture on the home screen and the device's "condition".
export type Sky = 'clear' | 'partly' | 'cloudy' | 'fog' | 'drizzle' | 'rain' | 'snow' | 'storm';

export interface Weather {
  temperature: number;           // °C, rounded to 0.1
  humidity: number | null;       // %
  code: number;                  // WMO weather code
  sky: Sky;
  text: string;                  // «небольшой дождь»
  day: boolean;                  // the sun is up
  min: number | null;            // today, °C
  max: number | null;
  updatedAt: number;             // when it was fetched
}

export const WEATHER_ID = 'weather';
export const SKY_RU: Record<Sky, string> = {
  clear: 'ясно', partly: 'переменная облачность', cloudy: 'облачно', fog: 'туман', drizzle: 'морось', rain: 'дождь', snow: 'снег', storm: 'гроза',
};

// WMO 4677 codes as Open-Meteo reports them (https://open-meteo.com/en/docs, "Weather variable documentation").
const CODES: Record<number, [Sky, string]> = {
  0: ['clear', 'ясно'], 1: ['clear', 'малооблачно'], 2: ['partly', 'переменная облачность'], 3: ['cloudy', 'облачно'],
  45: ['fog', 'туман'], 48: ['fog', 'туман с изморозью'],
  51: ['drizzle', 'слабая морось'], 53: ['drizzle', 'морось'], 55: ['drizzle', 'сильная морось'],
  56: ['drizzle', 'ледяная морось'], 57: ['drizzle', 'ледяная морось'],
  61: ['rain', 'небольшой дождь'], 63: ['rain', 'дождь'], 65: ['rain', 'сильный дождь'],
  66: ['rain', 'ледяной дождь'], 67: ['rain', 'ледяной дождь'],
  71: ['snow', 'небольшой снег'], 73: ['snow', 'снег'], 75: ['snow', 'сильный снег'], 77: ['snow', 'снежная крупа'],
  80: ['rain', 'небольшой ливень'], 81: ['rain', 'ливень'], 82: ['rain', 'сильный ливень'],
  85: ['snow', 'снегопад'], 86: ['snow', 'сильный снегопад'],
  95: ['storm', 'гроза'], 96: ['storm', 'гроза с градом'], 99: ['storm', 'гроза с сильным градом'],
};

// Unknown codes fall to the nearest group (the tens say what kind of weather it is).
export function condition(code: number): { sky: Sky; text: string } {
  const hit = CODES[code];
  if (hit) return { sky: hit[0], text: hit[1] };
  const sky: Sky = code >= 95 ? 'storm' : code >= 85 ? 'snow' : code >= 80 ? 'rain' : code >= 70 ? 'snow' : code >= 60 ? 'rain'
    : code >= 50 ? 'drizzle' : code >= 40 ? 'fog' : code >= 3 ? 'cloudy' : 'clear';
  return { sky, text: SKY_RU[sky] };
}

export function forecastUrl(place: Place): string {
  const q = new URLSearchParams({
    latitude: String(place.lat), longitude: String(place.lon),
    current: 'temperature_2m,relative_humidity_2m,weather_code,is_day',
    daily: 'temperature_2m_max,temperature_2m_min',
    timezone: 'auto', forecast_days: '1',
  });
  return `https://api.open-meteo.com/v1/forecast?${q}`;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const round = (v: number) => Math.round(v * 10) / 10;
const first = (v: unknown) => (Array.isArray(v) ? num(v[0]) : null);

// Open-Meteo's answer → Weather; throws on anything that is not a usable reading.
export function parseForecast(body: unknown, now: number): Weather {
  const b = (body ?? {}) as { current?: Record<string, unknown>; daily?: Record<string, unknown>; error?: boolean; reason?: string };
  if (b.error) throw new Error(`Open-Meteo: ${b.reason ?? 'ошибка'}`);
  const c = b.current;
  const temperature = num(c?.temperature_2m);
  const code = num(c?.weather_code);
  if (temperature === null || code === null) throw new Error('Open-Meteo: в ответе нет текущей погоды');
  const humidity = num(c?.relative_humidity_2m);
  const min = first(b.daily?.temperature_2m_min);
  const max = first(b.daily?.temperature_2m_max);
  return {
    temperature: round(temperature), humidity: humidity === null ? null : Math.round(humidity), code, ...condition(code),
    day: c?.is_day !== 0, min: min === null ? null : round(min), max: max === null ? null : round(max), updatedAt: now,
  };
}

// The virtual device: rules read it like a sensor — { device: Погода, attr: temperature, below: 0 },
// { device: Погода, attr: condition, is: rain }. It is never written to.
export function weatherDevice(w: Weather): Device {
  const attrs: Device['attrs'] = { temperature: w.temperature, condition: w.sky, daylight: w.day };
  if (w.humidity !== null) attrs.humidity = w.humidity;
  if (w.min !== null) attrs.temperature_min = w.min;
  if (w.max !== null) attrs.temperature_max = w.max;
  return { id: WEATHER_ID, name: 'Погода', cubeName: 'Погода', room: null, category: 'weather', model: 'Open-Meteo', online: true, attrs, source: 'weather' };
}

export const REFRESH_MS = 15 * 60_000;
const RETRY_MS = 5 * 60_000;
export const STALE_MS = 3 * 3_600_000; // older than this: not shown any more

export interface WeatherOptions {
  place: () => Place;
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
  onUpdate?: (w: Weather) => void;
}

export class WeatherService {
  private readonly o: WeatherOptions;
  private last: Weather | null = null;
  private timer: NodeJS.Timeout | undefined;
  private failing = false;

  constructor(o: WeatherOptions) { this.o = o; }

  private now(): number { return this.o.now?.() ?? Date.now(); }

  // The last reading, or null when there is none or it is too old to trust.
  current(): Weather | null {
    return this.last && this.now() - this.last.updatedAt < STALE_MS ? this.last : null;
  }

  async refresh(): Promise<Weather | null> {
    try {
      const res = await (this.o.fetchImpl ?? fetch)(forecastUrl(this.o.place()), { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`Open-Meteo: HTTP ${res.status}`);
      const w = parseForecast(await res.json(), this.now());
      this.last = w;
      if (this.failing) this.o.log?.('Погода: снова на связи');
      this.failing = false;
      this.o.onUpdate?.(w);
      return w;
    } catch (e) {
      // Logged once per outage; the panel just keeps the last value.
      if (!this.failing) this.o.log?.(`Погода: не получилось обновить — ${(e as Error).message}`);
      this.failing = true;
      return null;
    }
  }

  start(signal?: AbortSignal): void {
    const loop = async () => {
      const ok = await this.refresh();
      if (signal?.aborted) return;
      this.timer = setTimeout(() => void loop(), ok ? REFRESH_MS : RETRY_MS);
      this.timer.unref?.();
    };
    signal?.addEventListener('abort', () => this.stop(), { once: true });
    void loop();
  }

  stop(): void { clearTimeout(this.timer); this.timer = undefined; }
}
