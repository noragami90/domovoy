import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import net from 'node:net';
import { test } from 'node:test';
import type { Device } from '../src/cube/normalize.ts';
import { FakeClock } from '../src/engine/clock.ts';
import { Engine } from '../src/engine/engine.ts';
import { Store } from '../src/store/db.ts';
import { bulbControls, detect, formatColour, parseColour, planSet, toAttrs } from '../src/tuya/bulb.ts';
import { TuyaLink, type TuyaClient } from '../src/tuya/link.ts';
import { CMD, decodeAnnouncement, ecbDecrypt, ecbEncrypt, pack55aa, pack6699, takeFrame, TuyaCodec, TuyaDevice, unpackFrame, type Dps, type TuyaVersion } from '../src/tuya/protocol.ts';
import { ruleYaml, scenarioDevices } from './helpers.ts';

const KEY = Buffer.from('0123456789abcdef');
const DEV_ID = 'bf0123456789abcdef';

// Frames made by tinytuya 1.22 (a device answering with local_key 0123456789abcdef): an independent check of the framing.
const TINYTUYA = {
  dpQuery33: '000055aa000000010000000a0000007c00000000cf86245f80a43fd581e9f874f8bade17282915ca947082c0fb00bcc62e1bbfa8b883f435ef99497ef326623ef662b1ef563fa24a8eb0a329f510c72ba7858916dc84575364a5b63512c9e83501a80550d6899076b1657ca6f3328208705ed51003000aeb4ff51d29188f82e4a162a1f6c0f1a41b0000aa55',
  status33: '000055aa00000002000000080000005b00000000332e33000000000000000000000000cf86245f80a43fd581e9f874f8bade17282915ca947082c0fb00bcc62e1bbfa87a58df05c3c35265f7c29889fca8383485747a6b77c8a87f0dc77fe63b885f45019f08260000aa55',
  udp33: '000055aa00000000000000130000008c000000002a9f8305368a6a303dfe78a9cb5fc152d7d7904ebd6b509db5bc19a9535fcdb43d4027049fd5182422ae34db593153519a718c4835260a49668cc554c3ac4a81c6b79ebe5bafc2cb2443be8be3a5fa410bc0bff4cc9d7ee9423688d230ed8593c4b52cfd49115126fd56f3d53e1e1e1ff1db278cd40d8434c61dbee42734dab8de1771170000aa55',
  udp35: '00006699000000000000000000130000009cbe51952563e42f8a37be226e6c548a97a21f2577d6e9b457869bbaa8e2e6edd9e16f410c2a83a6eb926ceddadc2acc883ca24bff8c9221aa515f595552ef93affa617a7565f034df656168a07cc8e4a37aa3a84785462dd36d71b8f7d7cffb6986b06a2b637d790829332dab6427eb136f3494af8d4bd364358c0633c5a83944f6e5c9aa71e0ccc810862ae50202bff408d8a52919b5e4ddd3b80e0400009966',
  udp31: '000055aa000000000000001300000088000000007b226970223a20223139322e3136382e312e3630222c202267774964223a2022626630313233343536373839616263646566222c2022616374697665223a20322c2022656e6372797074223a20747275652c202270726f647563744b6579223a20226b6579616263222c202276657273696f6e223a2022332e31227d8db3c3ba0000aa55',
};

test('3.3 frames from tinytuya decode: a status answer and a pushed report with the version header', () => {
  const codec = new TuyaCodec('3.3', KEY);
  const a = codec.decode(Buffer.from(TINYTUYA.dpQuery33, 'hex'));
  assert.equal(a.cmd, CMD.DP_QUERY);
  assert.deepEqual(a.json, { devId: DEV_ID, dps: { 1: true, 2: 'colour', 3: 128, 4: 0, 5: 'ff80000001e0ffff' } });
  const b = codec.decode(Buffer.from(TINYTUYA.status33, 'hex'));
  assert.equal(b.cmd, CMD.STATUS);
  assert.deepEqual(b.json, { devId: DEV_ID, dps: { 1: false }, t: 1 });
  assert.throws(() => new TuyaCodec('3.3', Buffer.from('fedcba9876543210')).decode(Buffer.from(TINYTUYA.dpQuery33, 'hex')).json ?? assert.fail('no json'), /ключ|no json/);
});

test('announcements on the network: 3.3 (encrypted), 3.5 (GCM) and 3.1 (plain)', () => {
  for (const [hex, version] of [[TINYTUYA.udp33, '3.3'], [TINYTUYA.udp35, '3.5'], [TINYTUYA.udp31, '3.1']] as const) {
    assert.deepEqual(decodeAnnouncement(Buffer.from(hex, 'hex')), { ip: '192.168.1.60', id: DEV_ID, version, productKey: 'keyabc' });
  }
  assert.equal(decodeAnnouncement(Buffer.from('hello')), null);
});

test('a stream splits into frames whatever the chunks', () => {
  const a = pack55aa(1, 10, Buffer.from('{"a":1}'));
  const b = pack6699(2, 16, Buffer.from('{}'), KEY);
  const all = Buffer.concat([Buffer.from('junk'), a, b]);
  let rest = all.subarray(0, 10);
  let r = takeFrame(rest);
  assert.equal(r.frame, null);
  rest = Buffer.concat([r.rest, all.subarray(10)]);
  r = takeFrame(rest);
  assert.deepEqual(r.frame, a);
  r = takeFrame(r.rest);
  assert.deepEqual(r.frame, b);
  assert.equal(unpackFrame(b, KEY, 'no').payload.toString(), '{}');
});

// ── a fake bulb on TCP: the device side of 3.3, 3.4 and 3.5, session key included ──

async function fakeBulb(version: TuyaVersion, opts: { device22?: boolean; key?: Buffer } = {}) {
  const state: Dps = { 20: false, 21: 'white', 22: 500, 23: 300, 24: '00f003e803e8', 26: 0 };
  const key = opts.key ?? KEY;
  const vh = Buffer.concat([Buffer.from(version), Buffer.alloc(12)]);
  const seen: number[] = [];
  const server = net.createServer((sock) => {
    let session = key;
    let nonce: Buffer | null = null;
    let remote: Buffer | null = null;
    let seq = 100;
    let buf: Buffer = Buffer.alloc(0);
    const send = (cmd: number, body: Buffer | object) => {
      const raw = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
      const head = cmd === CMD.STATUS ? Buffer.concat([vh, raw]) : raw;
      if (version === '3.5') sock.write(pack6699(seq++, cmd, head, session, 0));
      else if (version === '3.4') sock.write(pack55aa(seq++, cmd, ecbEncrypt(session, head), session, 0));
      else sock.write(pack55aa(seq++, cmd, raw.length ? (cmd === CMD.STATUS ? Buffer.concat([vh, ecbEncrypt(session, raw)]) : ecbEncrypt(session, raw)) : raw, undefined, 0));
    };
    sock.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const { frame, rest } = takeFrame(buf);
        buf = rest;
        if (!frame) return;
        const f = unpackFrame(frame, version === '3.3' ? null : session, 'no');
        if (!f.ok) { sock.destroy(); return; } // a real device drops a client with the wrong key
        let p = f.payload;
        if (version === '3.4') p = ecbDecrypt(session, p);
        if (p.subarray(0, 3).toString() === version) p = p.subarray(15);
        if (version === '3.3' && p.length) p = ecbDecrypt(session, p);
        seen.push(f.cmd);
        if (f.cmd === CMD.SESS_KEY_NEG_START) {
          nonce = p.subarray(0, 16);
          remote = Buffer.from('fedcba9876543210');
          send(CMD.SESS_KEY_NEG_RESP, Buffer.concat([remote, createHmac('sha256', key).update(nonce).digest()]));
          continue;
        }
        if (f.cmd === CMD.SESS_KEY_NEG_FINISH) {
          assert.deepEqual(p.subarray(0, 32), createHmac('sha256', key).update(remote!).digest());
          const mix = Buffer.from(nonce!.map((x, i) => x ^ remote![i]!));
          // The same session key the client derives (3.4: AES-ECB; 3.5: AES-GCM with the client nonce as IV).
          const codec = new TuyaCodec(version, key);
          codec.finishNegotiation(nonce!, { cmd: CMD.SESS_KEY_NEG_RESP, retcode: 0, data: Buffer.concat([remote!, createHmac('sha256', key).update(nonce!).digest()]), json: null, text: '' });
          session = codec.key;
          assert.notDeepEqual(session, mix);
          continue;
        }
        const req = JSON.parse(p.toString()) as { dps?: Dps; data?: { dps?: Dps } };
        if (f.cmd === CMD.DP_QUERY) {
          if (opts.device22) send(CMD.DP_QUERY, Buffer.from('json obj data unvalid'));
          else send(CMD.DP_QUERY, { devId: DEV_ID, dps: state });
        } else if (f.cmd === CMD.DP_QUERY_NEW) send(CMD.DP_QUERY_NEW, { protocol: 4, data: { dps: state } });
        else if (f.cmd === CMD.CONTROL_NEW && version === '3.3' && Object.values(req.dps ?? {}).every((v) => v === null)) {
          send(CMD.STATUS, { devId: DEV_ID, dps: Object.fromEntries(Object.entries(state).filter(([k]) => k in req.dps!)) });
        } else if (f.cmd === CMD.CONTROL || f.cmd === CMD.CONTROL_NEW) {
          const dps = req.dps ?? req.data?.dps ?? {};
          Object.assign(state, dps);
          send(f.cmd, Buffer.alloc(0));
          send(CMD.STATUS, version === '3.3' ? { devId: DEV_ID, dps } : { protocol: 4, data: { dps } });
        }
      }
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as net.AddressInfo).port;
  return { port, state, seen, close: () => server.close() };
}

for (const version of ['3.3', '3.4', '3.5'] as const) {
  test(`protocol ${version}: status and a command over TCP`, async (t) => {
    const bulb = await fakeBulb(version);
    t.after(bulb.close);
    const dev = new TuyaDevice({ host: '127.0.0.1', port: bulb.port, id: DEV_ID, key: KEY.toString(), version, timeoutMs: 1000 });
    assert.deepEqual(await dev.status(), bulb.state);
    assert.deepEqual(await dev.set({ 20: true, 22: 1000 }), { 20: true, 22: 1000 });
    assert.equal(bulb.state['20'], true);
    if (version !== '3.3') assert.deepEqual(bulb.seen.slice(0, 3), [CMD.SESS_KEY_NEG_START, CMD.SESS_KEY_NEG_FINISH, CMD.DP_QUERY_NEW]);
  });
}

test('an old 3.3 firmware ("data unvalid") is asked for its points by number', async (t) => {
  const bulb = await fakeBulb('3.3', { device22: true });
  t.after(bulb.close);
  const dev = new TuyaDevice({ host: '127.0.0.1', port: bulb.port, id: DEV_ID, key: KEY.toString(), version: '3.3', timeoutMs: 1000 });
  assert.deepEqual(await dev.status(), bulb.state);
  assert.equal(dev.device22, true);
  assert.deepEqual(await dev.status(), bulb.state);
  assert.deepEqual(bulb.seen, [CMD.DP_QUERY, CMD.CONTROL_NEW, CMD.CONTROL_NEW], 'remembered: straight to the numbered request');
});

test('a wrong key is reported as such (3.4: the session key does not check out)', async (t) => {
  const bulb = await fakeBulb('3.4', { key: Buffer.from('fedcba9876543210') });
  t.after(bulb.close);
  const dev = new TuyaDevice({ host: '127.0.0.1', port: bulb.port, id: DEV_ID, key: KEY.toString(), version: '3.4', timeoutMs: 500 });
  await assert.rejects(dev.status(), /ключ/);
});

// ── what the data points mean ──

test('bulb layouts: B (20–24), A (1–5), C (white dimmable), and a plain plug', () => {
  const b = detect({ 20: true, 21: 'colour', 22: 10, 23: 1000, 24: '0078 03e8 01f4'.replace(/ /g, ''), 26: 0 });
  assert.deepEqual(b.kind === 'bulb' && [b.type, b.dp], ['B', { power: '20', mode: '21', brightness: '22', temp: '23', colour: '24' }]);
  assert.deepEqual(toAttrs(b, { 20: true, 21: 'colour', 22: 10, 23: 1000, 24: '007803e801f4' }), { power: 'on', mode: 'colour', brightness: 50, color_temp: 100, color: '#00ff00' });
  assert.deepEqual(toAttrs(b, { 20: false, 21: 'white', 22: 1000, 23: 0, 24: '007803e801f4' }), { power: 'off', mode: 'white', brightness: 100, color_temp: 0 });

  const a = detect({ 1: true, 2: 'white', 3: 255, 4: 128, 5: 'ff00000000ffff' });
  assert.equal(a.kind === 'bulb' && a.type, 'A');
  assert.deepEqual(toAttrs(a, { 1: true, 2: 'scene_2', 3: 128, 4: 0, 5: 'ff00000000ffff' }), { power: 'on', mode: 'scene', brightness: 50, color_temp: 0 });

  const c = detect({ 1: true, 2: 25, 3: 0 });
  assert.equal(c.kind === 'bulb' && c.type, 'C');
  assert.deepEqual(toAttrs(c, { 1: true, 2: 255, 3: 255 }), { power: 'on', brightness: 100, color_temp: 100 });

  const plug = detect({ 1: true, 9: 0, 18: 120, 19: 254, 20: 2301 });
  assert.equal(plug.kind, 'switch');
  assert.deepEqual(toAttrs(plug, { 1: true, 9: 0, 19: 254 }), { power: 'on', 'dp.9': 0, 'dp.19': 254 });
  assert.deepEqual(planSet(plug, 'power', 'off', {}), { 1: false });
  const two = detect({ 1: true, 2: false, 7: 0 });
  assert.deepEqual(toAttrs(two, { 1: true, 2: false, 7: 0 }), { 'toggle.1': 'on', 'toggle.2': 'off', 'dp.7': 0 });
  assert.equal(detect({ 1: true, 2: 10, 3: 10, 4: 'incandescent' }).kind, 'switch', 'a dimmer switch is not a bulb');
});

test('writes: brightness, warm/cold white, colour (keeps the brightness), mode, and clear refusals', () => {
  const b = detect({ 20: true, 21: 'white', 22: 500, 23: 300, 24: '000003e803e8' });
  const white = toAttrs(b, { 20: true, 21: 'white', 22: 500, 23: 300, 24: '000003e803e8' });
  assert.equal('color' in white, false, 'white mode: the stored colour is not shown');
  assert.deepEqual(planSet(b, 'brightness', 40, white), { 22: 400 });
  assert.deepEqual(planSet(b, 'brightness', '1%', white), { 22: 10 }, 'never below the lamp minimum');
  assert.deepEqual(planSet(b, 'color_temp', 0, white), { 21: 'white', 23: 0 });
  assert.deepEqual(planSet(b, 'color', '#ff8000', white), { 21: 'colour', 24: formatColour(30, 1, 0.5, 'hsv16') });
  assert.deepEqual(planSet(b, 'color', 'синий', white), { 21: 'colour', 24: '00f003e801f4' });
  const colour = toAttrs(b, { 20: true, 21: 'colour', 22: 500, 23: 300, 24: '00f003e803e8' });
  assert.deepEqual(planSet(b, 'brightness', 20, colour), { 24: '00f003e800c8' }, 'in colour mode brightness is the colour value');
  assert.deepEqual(planSet(b, 'mode', 'белый', colour), { 21: 'white' });
  assert.deepEqual(planSet(b, 'power', 'off', colour), { 20: false });
  assert.throws(() => planSet(b, 'color', 'хаки', white), /#ff8800/);
  assert.throws(() => planSet(b, 'brightness', 'ярко', white), /число/);
  assert.throws(() => planSet(b, 'speed', 1, white), /нет «speed»/);
  const c = detect({ 1: true, 2: 25, 3: 0 });
  assert.throws(() => planSet(c, 'color', '#ff0000', {}), /не цветная/);

  assert.deepEqual(parseColour('ff80000001e0ffff', 'rgb8'), { h: 30, s: 1, v: 1 });
  assert.equal(formatColour(0, 1, 1, 'rgb8'), 'ff00000000ffff');
  assert.deepEqual(bulbControls(b, colour)?.settings.map((s) => `${s.key}:${s.kind}`), ['brightness:range', 'color_temp:range', 'color:color', 'mode:list']);
});

// ── the engine sees Tuya devices like any other ──

function fakeClient(state: Dps, alive = { on: true }): TuyaClient & { writes: Dps[] } {
  const writes: Dps[] = [];
  return {
    writes,
    status: async () => { if (!alive.on) throw new Error('не отвечает'); return { ...state }; },
    set: async (dps) => { if (!alive.on) throw new Error('не отвечает'); writes.push(dps); Object.assign(state, dps); return dps; },
  };
}

function setup(client: TuyaClient | null, rules = [] as ReturnType<typeof ruleYaml>[]) {
  const store = new Store(':memory:');
  let link: TuyaLink;
  const cubeWrites: unknown[] = [];
  const engine = new Engine({
    rules, store, clock: new FakeClock(), notifier: async () => {},
    vars: { mode: { label: 'Режим', initial: 'home', options: [{ value: 'home', label: 'Дома' }, { value: 'night', label: 'Ночь' }] } },
    actuator: async (id, state) => { cubeWrites.push({ id, state }); },
    writer: async (d: Device, attr, value) => (d.source === 'tuya' ? link.write(d.id, attr, value) : void cubeWrites.push({ id: d.id, attr, value })),
  });
  engine.loadDevices(scenarioDevices());
  link = new TuyaLink({
    devices: { lamp: { name: 'Лампа', host: '127.0.0.1', device_id: DEV_ID, version: '3.3' } },
    keys: client ? { lamp: KEY.toString() } : {}, sink: engine, connect: () => client!,
  });
  return { engine, link, cubeWrites };
}

test('a lamp shows up as a light; a rule and the panel control it; nothing goes to CUBE', async () => {
  const state: Dps = { 20: false, 21: 'white', 22: 500, 23: 300, 24: '00f003e803e8' };
  const client = fakeClient(state);
  const rule = ruleYaml(`
id: evening
name: Вечерний свет
when:
  all:
    - { var: mode, is: night }
then:
  - set: { device: Лампа, attr: power, to: "on" }
  - set: { device: Лампа, attr: brightness, to: 20 }
`);
  const { engine, link, cubeWrites } = setup(client, [rule]);
  await engine.start();
  await link.pollAll();
  const lamp = () => engine.deviceList().find((d) => d.id === 'tuya:lamp')!;
  assert.deepEqual([lamp().category, lamp().online, lamp().attrs.power, lamp().attrs.brightness], ['light', true, 'off', 50]);

  await engine.setVar('mode', 'night');
  await engine.idle();
  assert.deepEqual(client.writes, [{ 20: true }, { 22: 200 }]);
  assert.deepEqual([lamp().attrs.power, lamp().attrs.brightness], ['on', 20]);

  await engine.control('Лампа', 'color', '#00ff00', 'панель');
  assert.deepEqual([lamp().attrs.mode, lamp().attrs.color], ['colour', '#00ff00']);
  await assert.rejects(engine.control('Лампа', 'color_temp', 'тепло', 'панель'), /число/);
  assert.equal(cubeWrites.length, 0);
  assert.equal(link.controls('tuya:lamp')?.main[0], 'power');
});

test('a lamp switched off at the wall goes offline after two missed polls; no key — said plainly', async () => {
  const alive = { on: true };
  const { engine, link } = setup(fakeClient({ 20: true, 21: 'white', 22: 1000 }, alive));
  await link.pollAll();
  alive.on = false;
  await link.pollAll();
  assert.equal(engine.deviceList().find((d) => d.id === 'tuya:lamp')!.online, true, 'one miss is forgiven');
  await link.pollAll();
  const lamp = engine.deviceList().find((d) => d.id === 'tuya:lamp')!;
  assert.equal(lamp.online, false);
  assert.equal(lamp.attrs.power, 'on', 'last known values stay');
  assert.match(link.status()[0]!.error ?? '', /не отвечает/);

  const bare = setup(null);
  await bare.link.pollAll();
  assert.match(bare.link.status()[0]!.error ?? '', /нет ключа/);
  await assert.rejects(bare.link.write('tuya:lamp', 'power', 'on'), /нет ключа/);
});

test('a group (a chandelier): one device, a command goes to every lamp, a dead lamp is named', async () => {
  const store = new Store(':memory:');
  let link: TuyaLink;
  const engine = new Engine({
    rules: [], store, clock: new FakeClock(), notifier: async () => {}, actuator: async () => {},
    writer: async (d: Device, attr, value) => link.write(d.id, attr, value),
  });
  const alive = { on: true };
  const lamps = {
    z1: fakeClient({ 20: true, 21: 'white', 22: 500, 23: 300, 24: '000003e803e8' }),
    z2: fakeClient({ 20: true, 21: 'white', 22: 500, 23: 300, 24: '000003e803e8' }, alive),
    z3: fakeClient({ 20: false, 21: 'white', 22: 1000, 23: 0, 24: '000003e803e8' }),
  };
  const cfg = (n: number) => ({ name: `Зал — лампа ${n}`, host: '127.0.0.1', device_id: DEV_ID, version: '3.5' as const });
  link = new TuyaLink({
    devices: { z1: cfg(1), z2: cfg(2), z3: cfg(3) }, groups: { lustra: { name: 'Люстра', devices: ['z3', 'z1', 'z2'] } },
    keys: { z1: KEY.toString(), z2: KEY.toString(), z3: KEY.toString() }, sink: engine,
    connect: (c) => lamps[`z${c.name.at(-1)}` as keyof typeof lamps],
  });
  await link.pollAll();
  const dev = (id: string) => engine.deviceList().find((d) => d.id === id)!;
  assert.deepEqual([dev('tuya:lustra').category, dev('tuya:lustra').online, dev('tuya:lustra').model], ['light', true, 'Tuya · 3 лампы']);
  assert.equal(dev('tuya:lustra').attrs.brightness, 50, 'a lit lamp leads, not the first one that is off');
  assert.deepEqual(['z1', 'z2', 'z3'].map((m) => dev(`tuya:${m}`).partOf), ['tuya:lustra', 'tuya:lustra', 'tuya:lustra']);
  assert.deepEqual(link.ids().sort(), ['lustra', 'z1', 'z2', 'z3']);
  assert.equal(link.controls('tuya:lustra')?.main[0], 'power');

  await engine.control('Люстра', 'brightness', 80, 'панель');
  for (const l of Object.values(lamps)) assert.deepEqual(l.writes.at(-1), { 22: 800 });
  assert.deepEqual(['tuya:lustra', 'tuya:z1', 'tuya:z3'].map((id) => dev(id).attrs.brightness), [80, 80, 80]);
  await engine.control('Люстра', 'power', 'off', 'панель');
  assert.equal(dev('tuya:lustra').attrs.power, 'off');

  alive.on = false;
  await assert.rejects(link.write('tuya:lustra', 'power', 'on'), /«Зал — лампа 2»: не отвечает \(остальные 2 из 3 — готово\)/);
  assert.deepEqual([dev('tuya:z1').attrs.power, dev('tuya:z3').attrs.power], ['on', 'on']);
  assert.deepEqual(link.groupStatus(), [{ id: 'lustra', name: 'Люстра', devices: ['z3', 'z1', 'z2'], online: 3 }]);
});
