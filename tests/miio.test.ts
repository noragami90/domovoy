import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { test } from 'node:test';
import { getProperties, MiioCodec, MiioDevice, MiioError, parseHeader, setProperty } from '../src/xiaomi/miio.ts';

const TOKEN = '00112233445566778899aabbccddeeff';
const DID = 1064381065;

// A pretend miIO device on localhost: answers hello, decrypts requests, replies through `handle`.
async function fakeDevice(handle: (req: { id: number; method: string; params: unknown }) => unknown) {
  const codec = new MiioCodec(TOKEN);
  const sock = dgram.createSocket('udp4');
  const seen: { method: string; params: unknown }[] = [];
  sock.on('message', (msg, r) => {
    const head = parseHeader(msg);
    if (head.deviceId === 0xffffffff) {
      const hello = Buffer.alloc(32, 0);
      hello.writeUInt16BE(0x2131, 0); hello.writeUInt16BE(32, 2); hello.writeUInt32BE(DID, 8); hello.writeUInt32BE(5000, 12);
      sock.send(hello, r.port, r.address);
      return;
    }
    const req = codec.unpack(msg).data as { id: number; method: string; params: unknown };
    seen.push({ method: req.method, params: req.params });
    const result = handle(req);
    const body = result instanceof MiioError ? { id: req.id, error: { code: result.code, message: result.message } } : { id: req.id, result };
    sock.send(codec.pack(DID, head.stamp, body), r.port, r.address);
  });
  await new Promise<void>((ok) => sock.bind(0, '127.0.0.1', ok));
  return { port: sock.address().port, seen, close: () => sock.close() };
}

test('miIO codec: a packet round-trips and a wrong token is caught by the checksum', () => {
  const codec = new MiioCodec(TOKEN);
  const packet = codec.pack(DID, 42, { id: 1, method: 'miIO.info', params: [] });
  assert.equal(packet.readUInt16BE(0), 0x2131);
  assert.equal(packet.readUInt16BE(2), packet.length);
  assert.deepEqual(codec.unpack(packet), { deviceId: DID, stamp: 42, data: { id: 1, method: 'miIO.info', params: [] } });
  assert.throws(() => new MiioCodec('ff'.repeat(16)).unpack(packet), /контрольная сумма/);
  assert.throws(() => new MiioCodec('nope'), /32 шестнадцатеричных/);
});

test('miIO device: handshake, calls, MIoT properties, device errors', async (t) => {
  const dev = await fakeDevice((req) => {
    if (req.method === 'miIO.info') return { model: 'zhimi.humidifier.ca4', fw_ver: '2.1.3' };
    if (req.method === 'get_properties') return (req.params as { did: string; siid: number; piid: number }[]).map((p) => ({ ...p, code: 0, value: p.piid === 1 ? true : 45 }));
    if (req.method === 'set_properties') return [{ code: 0 }];
    return new MiioError('method not found', -32601);
  });
  t.after(dev.close);
  const d = new MiioDevice({ host: '127.0.0.1', port: dev.port, token: TOKEN, timeoutMs: 500, retries: 0 });

  assert.deepEqual(await d.call('miIO.info'), { model: 'zhimi.humidifier.ca4', fw_ver: '2.1.3' });
  assert.equal(d.id, DID);

  const props = await getProperties(d, [{ did: 'on', siid: 2, piid: 1 }, { did: 'humidity', siid: 3, piid: 9 }]);
  assert.deepEqual(props.map((p) => p.value), [true, 45]);

  await setProperty(d, 'on', { siid: 2, piid: 1 }, false);
  assert.deepEqual(dev.seen.at(-1), { method: 'set_properties', params: [{ did: 'on', siid: 2, piid: 1, value: false }] });

  await assert.rejects(d.call('nope'), (e: Error) => e instanceof MiioError && /method not found/.test(e.message));
});

test('miIO device: silence becomes a clear error', async () => {
  const silent = dgram.createSocket('udp4');
  await new Promise<void>((ok) => silent.bind(0, '127.0.0.1', ok));
  const d = new MiioDevice({ host: '127.0.0.1', port: silent.address().port, token: TOKEN, timeoutMs: 100, retries: 1 });
  await assert.rejects(d.call('miIO.info'), /нет ответа/);
  silent.close();
});
