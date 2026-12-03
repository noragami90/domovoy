import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildProfile, loadSpec, planWrite, toAttrs, type RawSpec } from '../src/xiaomi/spec.ts';

const fixture = (model: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', `${model}.json`), 'utf8')) as RawSpec;
const humidifier = buildProfile('zhimi.humidifier.ca4', fixture('zhimi.humidifier.ca4'));
const vacuum = buildProfile('dreame.vacuum.p2009', fixture('dreame.vacuum.p2009'));
const prop = (p: typeof humidifier, attr: string) => p.props.find((x) => x.attr === attr)!;

test('humidifier spec: friendly attributes, values on read', () => {
  const attrs = humidifier.props.map((p) => p.attr);
  for (const a of ['power', 'humidity', 'temperature', 'target_humidity', 'water_level']) assert.ok(attrs.includes(a), a);
  assert.ok(!attrs.some((a) => a.startsWith('manufacturer') || a.startsWith('other')), 'no identity or noise');
  const on = prop(humidifier, 'power');
  const hum = prop(humidifier, 'humidity');
  assert.deepEqual(toAttrs(humidifier, [
    { siid: on.siid, piid: on.piid, code: 0, value: true },
    { siid: hum.siid, piid: hum.piid, code: 0, value: 48 },
    { siid: 99, piid: 1, code: 0, value: 1 },          // unknown: ignored
    { siid: hum.siid, piid: hum.piid, code: -4001 },  // failed read: ignored
  ]), { power: 'on', humidity: 48 });
});

test('humidifier spec: writes are checked and encoded', () => {
  assert.deepEqual(planWrite(humidifier, 'power', 'off'), { kind: 'prop', prop: prop(humidifier, 'power'), value: false });
  assert.equal((planWrite(humidifier, 'target_humidity', 55) as { value: unknown }).value, 55);
  assert.throws(() => planWrite(humidifier, 'target_humidity', 95), /от 30 до 80/);
  assert.throws(() => planWrite(humidifier, 'humidity', 50), /только для чтения/);
  assert.throws(() => planWrite(humidifier, 'power', 'maybe'), /on\/off/);
  assert.throws(() => planWrite(humidifier, 'turbo', 1), /нет «turbo»/);
});

test('vacuum spec: status by name, commands with short aliases', () => {
  const status = prop(vacuum, 'status');
  const named = toAttrs(vacuum, [{ siid: status.siid, piid: status.piid, code: 0, value: status.values![0]!.value }]);
  assert.equal(typeof named.status, 'string');
  assert.ok(prop(vacuum, 'battery'));
  for (const c of ['start', 'stop', 'dock', 'start-sweep', 'start-charge']) assert.equal(planWrite(vacuum, 'command', c).kind, 'action', c);
  assert.deepEqual(planWrite(vacuum, 'command', 'dock'), { kind: 'action', action: vacuum.actions.get('start-charge') });
  assert.throws(() => planWrite(vacuum, 'command', 'fly'), /команды «fly» нет/);
  assert.ok(vacuum.props.some((p) => p.attr.endsWith('.10')), 'two brush services get distinct names');
});

test('spec is downloaded once and then read from the cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'miot-'));
  const calls: string[] = [];
  const fake = (async (url: string) => {
    calls.push(url);
    const body = url.includes('instances') ? { instances: [{ model: 'zhimi.humidifier.ca4', version: 1, type: 'urn:a:1' }, { model: 'zhimi.humidifier.ca4', version: 2, type: 'urn:a:2' }] } : fixture('zhimi.humidifier.ca4');
    return new Response(JSON.stringify(body));
  }) as typeof fetch;
  const first = await loadSpec('zhimi.humidifier.ca4', dir, fake);
  const again = await loadSpec('zhimi.humidifier.ca4', dir, fake);
  assert.deepEqual(first, again);
  assert.equal(calls.length, 2);
  assert.match(calls[1]!, /urn%3Aa%3A2/, 'the newest version');
  await assert.rejects(loadSpec('unknown.model.x', dir, fake), /нет спецификации/);
  await assert.rejects(loadSpec('../etc', dir, fake), /странное имя/);
});
