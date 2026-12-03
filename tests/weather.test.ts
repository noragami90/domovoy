import assert from 'node:assert/strict';
import { test } from 'node:test';
import { condition, forecastUrl, parseForecast, STALE_MS, weatherDevice, WeatherService } from '../src/weather/weather.ts';

// Trimmed real answer from api.open-meteo.com/v1/forecast for Tbilisi.
const ANSWER = {
  latitude: 41.72, longitude: 44.82, timezone: 'Asia/Tbilisi',
  current_units: { temperature_2m: '°C', relative_humidity_2m: '%', weather_code: 'wmo code', is_day: '' },
  current: { time: '2026-12-03T13:15', interval: 900, temperature_2m: 6.84, relative_humidity_2m: 71, weather_code: 61, is_day: 1 },
  daily: { time: ['2026-12-03'], temperature_2m_max: [9.26], temperature_2m_min: [1.04] },
};

test('WMO codes map to a sky and Russian words', () => {
  assert.deepEqual(condition(0), { sky: 'clear', text: 'ясно' });
  assert.deepEqual(condition(2), { sky: 'partly', text: 'переменная облачность' });
  assert.deepEqual(condition(3), { sky: 'cloudy', text: 'облачно' });
  assert.deepEqual(condition(45), { sky: 'fog', text: 'туман' });
  assert.equal(condition(55).sky, 'drizzle');
  assert.deepEqual(condition(63), { sky: 'rain', text: 'дождь' });
  assert.deepEqual(condition(81), { sky: 'rain', text: 'ливень' });
  assert.deepEqual(condition(73), { sky: 'snow', text: 'снег' });
  assert.equal(condition(86).sky, 'snow');
  assert.deepEqual(condition(95), { sky: 'storm', text: 'гроза' });
  assert.equal(condition(99).text, 'гроза с сильным градом');
});

test('unknown codes fall into their group', () => {
  assert.deepEqual(condition(64), { sky: 'rain', text: 'дождь' });
  assert.deepEqual(condition(74), { sky: 'snow', text: 'снег' });
  assert.equal(condition(97).sky, 'storm');
});

test('the forecast URL asks for current weather and today’s range at the place', () => {
  const u = new URL(forecastUrl({ lat: 41.7151, lon: 44.8271 }));
  assert.equal(u.host, 'api.open-meteo.com');
  assert.equal(u.searchParams.get('latitude'), '41.7151');
  assert.equal(u.searchParams.get('longitude'), '44.8271');
  assert.match(u.searchParams.get('current')!, /weather_code/);
  assert.match(u.searchParams.get('current')!, /is_day/);
  assert.match(u.searchParams.get('daily')!, /temperature_2m_min/);
});

test('an Open-Meteo answer is read into a reading', () => {
  const w = parseForecast(ANSWER, 1000);
  assert.deepEqual(w, {
    temperature: 6.8, humidity: 71, code: 61, sky: 'rain', text: 'небольшой дождь', day: true, min: 1, max: 9.3, updatedAt: 1000,
  });
  assert.equal(parseForecast({ ...ANSWER, current: { ...ANSWER.current, is_day: 0 } }, 0).day, false);
  const bare = parseForecast({ current: { temperature_2m: -3, weather_code: 0 } }, 0);
  assert.equal(bare.humidity, null);
  assert.equal(bare.min, null);
  assert.equal(bare.day, true);
});

test('answers without a reading are refused', () => {
  assert.throws(() => parseForecast({ error: true, reason: 'Latitude must be in range' }, 0), /Latitude/);
  assert.throws(() => parseForecast({ current: { temperature_2m: 5 } }, 0), /нет текущей погоды/);
  assert.throws(() => parseForecast(null, 0), /нет текущей погоды/);
});

test('the virtual device carries what rules can read', () => {
  const d = weatherDevice(parseForecast(ANSWER, 0));
  assert.equal(d.id, 'weather');
  assert.equal(d.name, 'Погода');
  assert.equal(d.source, 'weather');
  assert.deepEqual(d.attrs, { temperature: 6.8, condition: 'rain', daylight: true, humidity: 71, temperature_min: 1, temperature_max: 9.3 });
});

test('the service keeps the last reading through an outage and drops it when stale', async () => {
  let now = 0;
  let up = true;
  const logs: string[] = [];
  const fetchImpl = (async () => {
    if (!up) throw new Error('getaddrinfo ENOTFOUND');
    return new Response(JSON.stringify(ANSWER), { status: 200 });
  }) as typeof fetch;
  const updates: number[] = [];
  const s = new WeatherService({ place: () => ({ lat: 1, lon: 2 }), fetchImpl, now: () => now, log: (m) => logs.push(m), onUpdate: (w) => updates.push(w.temperature) });
  assert.equal(s.current(), null);
  await s.refresh();
  assert.equal(s.current()?.temperature, 6.8);
  up = false;
  now = 60_000;
  assert.equal(await s.refresh(), null);
  assert.equal(await s.refresh(), null);
  assert.equal(s.current()?.temperature, 6.8, 'the last value stays');
  assert.equal(logs.length, 1, 'an outage is logged once');
  now = STALE_MS + 1;
  assert.equal(s.current(), null, 'too old to show');
  up = true;
  await s.refresh();
  assert.equal(s.current()?.updatedAt, STALE_MS + 1);
  assert.deepEqual(updates, [6.8, 6.8]);
  assert.match(logs[1]!, /снова на связи/);
});

test('HTTP errors count as an outage', async () => {
  const s = new WeatherService({ place: () => ({ lat: 1, lon: 2 }), fetchImpl: (async () => new Response('busy', { status: 503 })) as typeof fetch, log: () => {} });
  assert.equal(await s.refresh(), null);
  assert.equal(s.current(), null);
});
