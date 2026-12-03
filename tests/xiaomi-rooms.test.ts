import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { readRooms, resolveMap, resolveRooms, roomActions, sweepRooms, switchMap } from '../src/xiaomi/rooms.ts';
import { ijaiKey, parseIjaiMap, unpackIjai } from '../src/xiaomi/ijai-map.ts';
import { encryptParams, rc4, signedNonce } from '../src/xiaomi/cloud.ts';
import type { RawSpec } from '../src/xiaomi/spec.ts';

const spec = (model: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures/miot', `${model}.json`), 'utf8')) as RawSpec;

test('rooms: the ijai spec gives map list, room list, map switch and room sweep', () => {
  const a = roomActions(spec('ijai.vacuum.v17'))!;
  assert.deepEqual(a.mapList, { siid: 10, aiid: 1 });
  assert.deepEqual(a.roomList, { siid: 10, aiid: 13, inPiid: 2 });
  assert.deepEqual(a.setMap, { siid: 10, aiid: 3, inPiid: 6 });
  assert.deepEqual(a.sweep, { siid: 2, aiid: 7, inPiid: 10 });
  assert.deepEqual(a.roomClean, { siid: 7, aiid: 3, ids: 24, mode: 25, oper: 26 }, 'the action the vacuum really obeys');
  assert.equal(roomActions(spec('zhimi.humidifier.ca4')), null);
});

test('rooms: read over miIO, names by Mi Home, rules by name or number', async () => {
  const a = roomActions(spec('ijai.vacuum.v17'))!;
  const calls: unknown[] = [];
  const call = async (method: string, params: unknown) => {
    calls.push(params);
    const p = params as { siid: number; aiid: number; in: { value: unknown }[] };
    if (p.aiid === 1) return { code: 0, out: [{ piid: 4, value: JSON.stringify([{ name: 'Карта1', id: 111, cur: false }, { name: 'Дача', id: 222, cur: true }]) }] };
    if (p.aiid === 13) return { code: 0, out: [{ piid: 17, value: JSON.stringify([{ name: 'Кухня', id: 10 }, { name: 'room2', id: 11 }]) }] };
    return { code: 0, out: [] };
  };
  const st = await readRooms(call, a, 5);
  assert.deepEqual(st.maps.map((m) => [m.name, m.current]), [['Карта1', false], ['Дача', true]]);
  assert.deepEqual(st.rooms, [{ id: 10, name: 'Кухня' }, { id: 11, name: 'Комната 2' }]);
  assert.deepEqual((calls[1] as { in: unknown[] }).in, [{ piid: 2, value: 222 }], 'rooms of the current map');

  assert.deepEqual(resolveRooms('кухня, 11', st.rooms), [10, 11]);
  assert.deepEqual(resolveRooms([11, 11], st.rooms), [11]);
  assert.throws(() => resolveRooms('Ванная', st.rooms), /нет комнаты «Ванная»; есть: Кухня, Комната 2/);
  assert.throws(() => resolveRooms('42', st.rooms), /номером 42/);
  assert.throws(() => resolveRooms('', st.rooms), /какие комнаты/);
  assert.equal(resolveMap('карта1', st.maps).id, 111);
  assert.throws(() => resolveMap('Офис', st.maps), /есть: Карта1, Дача/);

  calls.length = 0;
  await sweepRooms(call, a, [10, 11]);
  await switchMap(call, a, 111);
  assert.deepEqual(calls, [
    { did: 'sweep', siid: 7, aiid: 3, in: [{ piid: 24, value: '10,11' }, { piid: 25, value: 0 }, { piid: 26, value: 1 }] },
    { did: 'map', siid: 10, aiid: 3, in: [{ piid: 6, value: 111 }] },
  ]);
  await assert.rejects(sweepRooms(async () => ({ code: -4004 }), a, [10]), /код -4004/);
  calls.length = 0;
  await sweepRooms(call, { ...a, roomClean: null }, [10]);
  assert.deepEqual(calls, [{ did: 'sweep', siid: 2, aiid: 7, in: [{ piid: 10, value: '10' }] }], 'vacuums without it: start-room-sweep');
});

// ── the cloud map ──

// protobuf writer for the test map
const varint = (n: number) => { const b: number[] = []; do { let x = n & 0x7f; n = Math.floor(n / 128); if (n) x |= 0x80; b.push(x); } while (n); return Buffer.from(b); };
const key = (no: number, wire: number) => varint(no * 8 + wire);
const u = (no: number, v: number) => Buffer.concat([key(no, 0), varint(v)]);
const f = (no: number, v: number) => { const b = Buffer.alloc(4); b.writeFloatLE(v); return Buffer.concat([key(no, 5), b]); };
const bytes = (no: number, v: Buffer) => Buffer.concat([key(no, 2), varint(v.length), v]);
const str = (no: number, s: string) => bytes(no, Buffer.from(s));
const msg = (no: number, ...parts: Buffer[]) => bytes(no, Buffer.concat(parts));

function testMap(): Buffer {
  // 4×3 cells over 0…4 × 0…3 map units; stored bottom row first
  const cells = Buffer.from([
    255, 255, 255, 255, // bottom row (y = 0)
    10, 10, 71, 255,    // room 10, then a cleaned cell of room 21 (71 = 60 + 11)
    0, 1, 1, 0,         // top row
  ]);
  return Buffer.concat([
    u(1, 0),
    msg(3, u(1, 7), u(2, 4), u(3, 3), f(4, 0), f(5, 0), f(6, 4), f(7, 3), f(8, 1)),
    msg(4, bytes(1, cells)),
    msg(5, u(1, 7), str(2, 'Квартира')),
    msg(6, u(1, 1), msg(2, u(1, 1), f(2, 0.5), f(3, 1.5)), msg(2, u(1, 1), f(2, 2.5), f(3, 1.5))),
    msg(7, f(1, 3.5), f(2, 0.5), f(3, 0)),
    msg(8, u(1, 1), u(2, 1), f(3, 1), f(4, 1), f(5, Math.PI / 2)),
    msg(9, u(1, 1), u(2, 3), msg(4, f(1, 0), f(2, 0)), msg(4, f(1, 1), f(2, 0)), msg(4, f(1, 1), f(2, 1))),
    msg(12, u(1, 10), str(2, 'Кухня'), msg(8, f(1, 1), f(2, 1.5))),
  ]);
}

test('cloud map: the key is derived as the open-source parser does', () => {
  const parts = { wifiSn: 'ABCDEFGHIJKLMNOPQR', ownerId: '123456', deviceId: '1064381065', mac: 'AA:BB:CC:DD:EE:FF' };
  // reference values: openssl + md5 over the same recipe
  assert.equal(ijaiKey({ ...parts, model: 'ijai.vacuum.v17' }), 'c98619da668a9b8b6e964952e2c43a39');
  assert.equal(ijaiKey({ ...parts, model: 'ijai.vacuum.v10' }), '788BD04B985D41E4');
});

test('cloud map: decrypt, unpack and parse into a picture', () => {
  const parts = { wifiSn: 'ABCDEFGHIJKLMNOPQR', ownerId: '123456', deviceId: '1064381065', model: 'ijai.vacuum.v17', mac: 'AA:BB:CC:DD:EE:FF' };
  const pb = testMap();
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(ijaiKey(parts), 'hex'), null);
  const file = Buffer.concat([cipher.update(deflateSync(pb).toString('hex'), 'utf8'), cipher.final()]).toString('base64');
  const m = parseIjaiMap(unpackIjai(Buffer.from(file), parts));
  assert.equal(m.width, 4);
  assert.equal(m.height, 3);
  assert.deepEqual([...Buffer.from(m.cells, 'base64')], [0, 1, 1, 0, 10, 10, 71, 255, 255, 255, 255, 255], 'rows flipped: top first');
  assert.deepEqual(m.rooms.map((r) => [r.id, r.name]), [[10, 'Кухня'], [21, 'Комната 12']]);
  assert.deepEqual([m.rooms[0]!.x, m.rooms[0]!.y], [1, 1.5]);
  assert.deepEqual(m.path, [[0.5, 1.5], [2.5, 1.5]]);
  assert.deepEqual(m.charger, { x: 3.5, y: 2.5, a: 0 });
  assert.deepEqual(m.robot, { x: 1, y: 2, a: -90 });
  assert.deepEqual(m.walls, [[[0, 3], [1, 3], [1, 2], [0, 3]]]);
  assert.equal(m.mapName, 'Квартира');
  assert.throws(() => unpackIjai(Buffer.from(file), { ...parts, ownerId: '999' }), /ключ не подошёл/);
});

test('cloud requests: RC4 and signatures match the reference client', () => {
  const ssecurity = Buffer.from(Array.from({ length: 16 }, (_, i) => i)).toString('base64');
  const nonce = Buffer.from(Array.from({ length: 12 }, (_, i) => 100 + i)).toString('base64');
  const signed = signedNonce(ssecurity, nonce);
  assert.equal(signed, '+JfC+ScjV+jXa9PgCRtBpAfTWAAwPFTV0LabBt47GcA=');
  const p = encryptParams('https://de.api.io.mi.com/app/v2/home/get_interim_file_url_pro', signed, nonce, { data: '{"obj_name":"1/2/0"}' }, ssecurity);
  assert.equal(p.data, 'cBCCtYz4myRaRHFsE+RVD/O+tPQ=');
  assert.equal(p.rc4_hash__, 'ch2v/M3vngZVeRtlS50NVb7c1904ZjW8BRmBeg==');
  assert.equal(p.signature, 'Ni2pTKEALYS0yYRdyBlCTTZPPWs=');
  assert.deepEqual([p.ssecurity, p._nonce], [ssecurity, nonce]);
  const k = Buffer.from(signed, 'base64');
  assert.equal(rc4(k, rc4(k, Buffer.from('привет'))).toString(), 'привет');
});

test('cloud map: the key combination is searched for and remembered', async () => {
  const { VacuumMaps } = await import('../src/xiaomi/vacuum-map.ts');
  const good = { wifiSn: 'GOODSERIAL12345678', ownerId: '777', deviceId: '1064381065', model: 'ijai.vacuum.v17', mac: 'AA:BB:CC:DD:EE:FF' };
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(ijaiKey(good), 'hex'), null);
  const file = Buffer.from(Buffer.concat([cipher.update(deflateSync(testMap()).toString('hex'), 'utf8'), cipher.final()]).toString('base64'));
  let infoCalls = 0;
  const dev = {
    id: 1064381065,
    call: async (method: string, params: { siid: number; piid: number; did: string }[]) => {
      if (method === 'miIO.info') { infoCalls++; return { mac: 'aa:bb:cc:dd:ee:ff' }; }
      return params.map((p) => ({ ...p, code: 0, value: p.piid === 3 ? 'WRONGSERIAL1234567' : p.piid === 5 ? 'GOODSERIAL12345678' : '' }));
    },
  };
  const cloud = {
    signedIn: true, userId: '777',
    findDevice: async () => ({ did: '1064381065', name: 'v', model: good.model, mac: '11:22:33:44:55:66', owner: '555', server: 'ru', localIp: null }),
    mapFile: async () => file,
  };
  const logs: string[] = [];
  const dir = mkdtempSync(join(tmpdir(), 'domovoy-maps-'));
  const maps = new VacuumMaps(() => cloud as never, () => 1_000_000, (m) => logs.push(m), dir);
  const m = await maps.picture('xiaomi:vacuum', dev as never, good.model);
  assert.equal(m.mapName, 'Квартира');
  assert.equal(m.takenAt, 1_000_000);
  assert.match(logs[0]!, /ключ подошёл/);
  await maps.picture('xiaomi:vacuum', dev as never, good.model, true);
  assert.equal(infoCalls, 1, 'the working key is remembered, not searched again');

  // The cloud now holds an upload no key reads: the last good map is shown, marked stale — even after a restart.
  cloud.mapFile = async () => Buffer.from(Buffer.alloc(64, 7).toString('base64'));
  const again = new VacuumMaps(() => cloud as never, () => 2_000_000, (m) => logs.push(m), dir);
  const stale = await again.picture('xiaomi:vacuum', dev as never, good.model);
  assert.equal(stale.stale, true);
  assert.equal(stale.takenAt, 1_000_000);
  assert.equal(stale.mapName, 'Квартира');
  const empty = new VacuumMaps(() => cloud as never, Date.now, undefined, mkdtempSync(join(tmpdir(), 'domovoy-maps-')));
  await assert.rejects(empty.picture('xiaomi:vacuum', dev as never, good.model), /после следующей уборки/);
});
