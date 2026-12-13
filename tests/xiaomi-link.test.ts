import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Device } from '../src/cube/normalize.ts';
import { FakeClock } from '../src/engine/clock.ts';
import { Engine } from '../src/engine/engine.ts';
import { Store } from '../src/store/db.ts';
import { MiioCodec, MiioDevice, parseHeader } from '../src/xiaomi/miio.ts';
import { MiTv } from '../src/xiaomi/tv.ts';
import { XiaomiLink } from '../src/xiaomi/link.ts';
import type { RawSpec } from '../src/xiaomi/spec.ts';
import { ruleYaml, scenarioDevices } from './helpers.ts';

const TOKEN = '00112233445566778899aabbccddeeff';
const MODEL = 'zhimi.humidifier.ca4';
const spec = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', `${MODEL}.json`), 'utf8')) as RawSpec;

// A pretend humidifier: power siid 2/piid 1, humidity siid 3/piid 9, target 2/6. Keeps its own state.
async function humidifier() {
  const codec = new MiioCodec(TOKEN);
  const state = new Map<string, unknown>([['2.1', false], ['3.9', 38], ['2.6', 50], ['3.7', 22.5]]);
  const sock = dgram.createSocket('udp4');
  let alive = true;
  sock.on('message', (msg, r) => {
    if (!alive) return;
    const head = parseHeader(msg);
    if (head.deviceId === 0xffffffff) {
      const h = Buffer.alloc(32); h.writeUInt16BE(0x2131, 0); h.writeUInt16BE(32, 2); h.writeUInt32BE(77, 8); h.writeUInt32BE(100, 12);
      return void sock.send(h, r.port, r.address);
    }
    const req = codec.unpack(msg).data as { id: number; method: string; params: { did: string; siid: number; piid: number; value?: unknown }[] };
    let result: unknown;
    if (req.method === 'miIO.info') result = { model: MODEL };
    else if (req.method === 'get_properties') result = req.params.map((p) => ({ ...p, code: state.has(`${p.siid}.${p.piid}`) ? 0 : -4003, value: state.get(`${p.siid}.${p.piid}`) }));
    else if (req.method === 'set_properties') { for (const p of req.params) state.set(`${p.siid}.${p.piid}`, p.value); result = req.params.map(() => ({ code: 0 })); }
    sock.send(codec.pack(77, head.stamp, { id: req.id, result }), r.port, r.address);
  });
  await new Promise<void>((ok) => sock.bind(0, '127.0.0.1', ok));
  const port = sock.address().port;
  return { port, state, close: () => sock.close(), setAlive: (v: boolean) => { alive = v; } };
}

function setup(port: number, rules = [] as ReturnType<typeof ruleYaml>[], tokens: Record<string, string> = { hum: TOKEN }, extra: Partial<ConstructorParameters<typeof XiaomiLink>[0]> = {}) {
  const store = new Store(':memory:');
  const clock = new FakeClock();
  const cubeWrites: unknown[] = [];
  let link: XiaomiLink;
  const engine = new Engine({
    rules, store, clock, notifier: async () => {},
    actuator: async (id, state) => { cubeWrites.push({ id, state }); },
    writer: async (d: Device, attr, value) => (d.source === 'xiaomi' ? link.write(d.id, attr, value) : void cubeWrites.push({ id: d.id, attr, value })),
  });
  engine.loadDevices(scenarioDevices());
  link = new XiaomiLink({
    devices: { hum: { name: 'Увлажнитель', host: '127.0.0.1' } }, tokens, sink: engine, cacheDir: '/nonexistent',
    connect: (host, token) => new MiioDevice({ host, port, token, timeoutMs: 300, retries: 0 }),
    spec: async () => spec,
    ...extra,
  });
  return { engine, link, store, cubeWrites };
}

test('Xiaomi device appears in the engine with friendly attributes and survives a CUBE reload', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const { engine, link } = setup(dev.port);
  await engine.start();
  await link.pollAll();
  const hum = engine.deviceList().find((d) => d.id === 'xiaomi:hum')!;
  assert.equal(hum.name, 'Увлажнитель');
  assert.equal(hum.category, 'humidifier');
  assert.equal(hum.model, MODEL);
  assert.equal(hum.online, true);
  assert.deepEqual({ power: hum.attrs.power, humidity: hum.attrs.humidity, target: hum.attrs.target_humidity }, { power: 'off', humidity: 38, target: 50 });

  engine.loadDevices(scenarioDevices()); // CUBE reconnect: the full CUBE list again
  assert.ok(engine.deviceList().some((d) => d.id === 'xiaomi:hum'), 'not wiped by CUBE');
  assert.equal(link.status()[0]!.online, true);
});

test('a rule turns the humidifier on when the air is dry; the panel writes too', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const rule = ruleYaml(`
id: dry-air
name: Сухой воздух
when:
  all:
    - { device: Увлажнитель, attr: humidity, below: 40 }
then:
  - set: { device: Увлажнитель, attr: power, to: "on" }
`);
  const { engine, link, cubeWrites } = setup(dev.port, [rule]);
  await engine.start();
  await link.pollAll();
  await engine.idle();
  assert.equal(dev.state.get('2.1'), true, 'the device was switched on');
  assert.equal(engine.deviceList().find((d) => d.id === 'xiaomi:hum')!.attrs.power, 'on');
  assert.equal(cubeWrites.length, 0, 'nothing went to CUBE');

  await engine.control('Увлажнитель', 'target_humidity', 60, 'панель');
  assert.equal(dev.state.get('2.6'), 60);
  await assert.rejects(engine.control('Увлажнитель', 'target_humidity', 99, 'панель'), /от 30 до 80/);
});

test('offline and token-less devices are shown, with the reason', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const { engine, link } = setup(dev.port);
  await link.pollAll();
  dev.setAlive(false);
  await link.pollAll();
  const hum = engine.deviceList().find((d) => d.id === 'xiaomi:hum')!;
  assert.equal(hum.online, false);
  assert.equal(hum.attrs.humidity, 38, 'last known values stay');
  assert.match(link.status()[0]!.error ?? '', /нет ответа/);

  const bare = setup(dev.port, [], {});
  await bare.link.pollAll();
  assert.equal(bare.engine.deviceList().find((d) => d.id === 'xiaomi:hum')!.online, false);
  assert.match(bare.link.status()[0]!.error ?? '', /нет токена/);
  await assert.rejects(bare.link.write('xiaomi:hum', 'power', 'on'), /нет токена/);
});

test('Xiaomi TV: power from "isalive", off by the power key, remote keys as commands', async () => {
  let on = true;
  const keys: string[] = [];
  const fakeFetch = (async (url: string) => {
    const u = new URL(url);
    if (!on) throw new Error('ECONNREFUSED');
    if (u.pathname === '/request') return new Response(JSON.stringify({ status: 0, msg: 'success' }));
    const k = u.searchParams.get('keycode')!;
    keys.push(k);
    if (k === 'power') on = false;
    return new Response(JSON.stringify({ status: 0 }));
  }) as typeof fetch;
  const store = new Store(':memory:');
  let link: XiaomiLink;
  const engine = new Engine({
    rules: [], store, clock: new FakeClock(), notifier: async () => {}, actuator: async () => {},
    writer: async (d, attr, value) => link.write(d.id, attr, value),
  });
  link = new XiaomiLink({ devices: { tv: { name: 'Телевизор', host: '127.0.0.1', kind: 'tv' } }, tokens: {}, sink: engine, cacheDir: '/nonexistent', fetchImpl: fakeFetch });
  await link.pollAll();
  const tv = () => engine.deviceList().find((d) => d.id === 'xiaomi:tv')!;
  assert.equal(tv().category, 'television');
  assert.equal(tv().attrs.power, 'on');

  await engine.control('Телевизор', 'command', 'volumeup', 'панель');
  await assert.rejects(engine.control('Телевизор', 'command', 'explode', 'панель'), /кнопки «explode» нет/);
  await engine.control('Телевизор', 'power', 'off', 'панель');
  assert.deepEqual(keys, ['volumeup', 'power']);
  await link.pollAll();
  assert.equal(tv().attrs.power, 'off');
  assert.equal(tv().online, true, 'a sleeping TV is still a known device');
  await engine.control('Телевизор', 'power', 'off', 'панель'); // already off: no key press
  assert.deepEqual(keys, ['volumeup', 'power']);
  await assert.rejects(engine.control('Телевизор', 'power', 'on', 'панель'), /MAC .*неизвестен/);
});

test('Xiaomi TV: asleep with a MAC — woken by Wake-on-LAN, then read again', async () => {
  let on = false;
  const fakeFetch = (async (url: string) => {
    if (!on) throw new Error('ECONNREFUSED');
    return new Response(JSON.stringify({ status: 0, msg: 'success' }));
  }) as typeof fetch;
  const sent: { packet: Buffer; targets: string[] }[] = [];
  const engine = new Engine({
    rules: [], store: new Store(':memory:'), clock: new FakeClock(), notifier: async () => {}, actuator: async () => {},
    writer: async (d, attr, value) => link.write(d.id, attr, value),
  });
  const link: XiaomiLink = new XiaomiLink({
    devices: { tv: { name: 'Телевизор', host: '192.168.88.143', kind: 'tv', mac: 'AA-BB-CC-DD-EE-01' } }, tokens: {}, sink: engine, cacheDir: '/nonexistent',
    wakeChecksMs: [20],
    tv: (host, mac) => new MiTv(host, { fetchImpl: fakeFetch, mac, arp: () => null, wol: async (packet, targets) => { sent.push({ packet, targets }); on = true; } }),
  });
  await link.pollAll();
  const tv = () => engine.deviceList().find((d) => d.id === 'xiaomi:tv')!;
  assert.equal(tv().attrs.power, 'off');
  on = true;
  assert.equal((await link.refresh('xiaomi:tv'))!.attrs.power, 'on', 'read now, not at the next poll');
  assert.equal(tv().attrs.power, 'on');
  on = false;
  await link.refresh('xiaomi:tv');
  assert.equal(await link.refresh('xiaomi:nope'), null);
  await engine.control('Телевизор', 'power', 'on', 'панель');
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.packet.length, 102);
  assert.equal(sent[0]!.packet.subarray(6, 12).toString('hex'), 'aabbccddee01');
  assert.deepEqual(sent[0]!.targets, ['255.255.255.255', '192.168.88.255', '192.168.88.143']);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(tv().attrs.power, 'on', 'read again after the wake-up');
});

test('the humidifier is not switched on with an empty tank; once refilled it is', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  dev.state.set('2.7', 0); // water_level: empty
  const notes: string[] = [];
  const rule = ruleYaml(`
id: dry-air
name: Сухой воздух
when:
  all:
    - { device: Увлажнитель, attr: humidity, below: 40 }
then:
  - set: { device: Увлажнитель, attr: power, to: "on" }
`);
  const { engine, link } = setup(dev.port, [rule]);
  (engine as unknown as { o: { notifier: (s: string) => Promise<void> } }).o.notifier = async (s) => { notes.push(s); };
  await engine.start();
  await link.pollAll();
  await engine.idle();
  assert.equal(dev.state.get('2.1'), false, 'stays off without water');
  assert.match(notes.join('\n'), /нет воды/);
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);

  dev.state.set('2.7', 127); // ca4: tank taken off
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /снят бак/);

  dev.state.set('2.7', 80); // refilled since the last poll: read again, then switch on
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  assert.equal(dev.state.get('2.1'), true);
  await engine.control('Увлажнитель', 'power', 'off', 'панель');
  assert.equal(dev.state.get('2.1'), false, 'switching off is never blocked');
});

test('Mi Home said "low water level": not switched on until the tank is refilled, even if the level is not 0', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  dev.state.set('2.7', 18); // low, but not 0: the local reading alone lets it through
  const asked: string[] = [];
  let lowWaterAt: number | null = Date.now() - 3600_000;
  const { engine, link } = setup(dev.port, [], { hum: TOKEN }, {
    cloudEvent: async (did, key) => { asked.push(`${did}:${key}`); return key === '2.1' ? lowWaterAt : null; },
  });
  await link.pollAll();
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
  assert.equal(dev.state.get('2.1'), false);
  assert.ok(asked.some((a) => a.endsWith(':2.1')), 'asked the cloud for event 2.1 (low-water-level)');

  dev.state.set('2.7', 120); // refilled
  await link.pollAll();
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  assert.equal(dev.state.get('2.1'), true, 'on after the refill, though the old event is still in the cloud');

  await engine.control('Увлажнитель', 'power', 'off', 'панель');
  lowWaterAt = Date.now() + 1000; // ran dry again later
  dev.state.set('2.7', 10);
  await link.pollAll();
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
});

test('no cloud answer: only the local reading decides', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  dev.state.set('2.7', 60);
  const { engine, link } = setup(dev.port, [], { hum: TOKEN }, { cloudEvent: async () => { throw new Error('нужен вход в Xiaomi-облако'); } });
  await link.pollAll();
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  assert.equal(dev.state.get('2.1'), true);
});

test('deerma jsq2w: "no water" shows only after a try and clears when off — remembered until the tank is handled', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const jsq2w = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', 'deerma.humidifier.jsq2w.json'), 'utf8')) as RawSpec;
  // power 2.1, fault 2.2 (0 none, 1 no water, 2 tank off), water-shortage-fault 7.2, the-tank-filed 7.1
  for (const [k, v] of [['2.1', false], ['2.2', 0], ['7.2', false], ['7.1', true]] as const) dev.state.set(k, v);
  const { engine, link } = setup(dev.port, [], { hum: TOKEN }, { spec: async () => jsq2w });
  await link.pollAll();

  await engine.control('Увлажнитель', 'power', 'on', 'панель'); // nothing known yet: it is tried once
  dev.state.set('2.1', false); dev.state.set('2.2', 1); dev.state.set('7.2', true); // it stops: no water
  await link.pollAll();
  dev.state.set('2.2', 0); dev.state.set('7.2', false); // off, the fault clears by itself
  await link.pollAll();
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
  assert.equal(dev.state.get('2.1'), false, 'not tried again');

  dev.state.set('2.2', 2); await link.pollAll();  // tank taken off…
  dev.state.set('2.2', 0); await link.pollAll();  // …and put back, filled
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  assert.equal(dev.state.get('2.1'), true);
});

test('deerma jsq2w: Mi Home\'s "lack of water" from the cloud counts until "tank put back"', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const jsq2w = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', 'deerma.humidifier.jsq2w.json'), 'utf8')) as RawSpec;
  for (const [k, v] of [['2.1', false], ['2.2', 0], ['7.2', false], ['7.1', true]] as const) dev.state.set(k, v);
  const events: Record<string, number | null> = { '7.2': Date.now() - 600_000, '7.1': null }; // lack-of-water, bring-water-tank
  const { engine, link } = setup(dev.port, [], { hum: TOKEN }, { spec: async () => jsq2w, cloudEvent: async (_did, key) => events[key] ?? null });
  await link.pollAll();
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
  events['7.1'] = Date.now() - 60_000; // the tank was put back after that
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  assert.equal(dev.state.get('2.1'), true);
});

test('deerma jsq2w: "no water" survives a restart of Domovoy', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const jsq2w = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', 'deerma.humidifier.jsq2w.json'), 'utf8')) as RawSpec;
  const tankFile = join(mkdtempSync(join(tmpdir(), 'domovoy-')), 'xiaomi-tanks.json');
  for (const [k, v] of [['2.1', false], ['2.2', 1], ['7.2', true], ['7.1', true]] as const) dev.state.set(k, v);
  const first = setup(dev.port, [], { hum: TOKEN }, { spec: async () => jsq2w, tankFile });
  await first.link.pollAll(); // sees "no water"
  dev.state.set('2.2', 0); dev.state.set('7.2', false); // fault clears; then Domovoy restarts
  const again = setup(dev.port, [], { hum: TOKEN }, { spec: async () => jsq2w, tankFile });
  await again.link.pollAll();
  await assert.rejects(again.engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
  assert.equal(dev.state.get('2.1'), false);
});

test('deerma jsq2w: switched on by Domovoy and off by itself within minutes — no water, even with no fault', async (t) => {
  const dev = await humidifier();
  t.after(dev.close);
  const jsq2w = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', 'deerma.humidifier.jsq2w.json'), 'utf8')) as RawSpec;
  for (const [k, v] of [['2.1', false], ['2.2', 0], ['7.2', false], ['7.1', true]] as const) dev.state.set(k, v);
  let now = Date.now();
  const { engine, link } = setup(dev.port, [], { hum: TOKEN }, { spec: async () => jsq2w, now: () => now });
  await link.pollAll();
  await engine.control('Увлажнитель', 'power', 'on', 'панель');
  now += 60_000;
  dev.state.set('2.1', false); // stops by itself, no fault raised
  await link.pollAll();
  await assert.rejects(engine.control('Увлажнитель', 'power', 'on', 'панель'), /нет воды/);
});
