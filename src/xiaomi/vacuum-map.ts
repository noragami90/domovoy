// The vacuum's map picture: found in the Xiaomi cloud by the vacuum's miIO id, decrypted with the
// key parts the vacuum and the cloud give (wifi serial number from the vacuum itself, MAC and owner
// from the cloud), parsed for the panel. Pictures are kept for a minute: the vacuum uploads a new one
// every few seconds while cleaning, and rarely otherwise.
import type { MiioDevice } from './miio.ts';
import { getProperties } from './miio.ts';
import type { XiaomiCloud } from './cloud.ts';
import { parseIjaiMap, unpackIjai, type MapPicture } from './ijai-map.ts';

const FRESH_MS = 60_000;
const SN_LENGTHS = [18, 20];

const looksLikeSn = (v: unknown): v is string =>
  typeof v === 'string' && SN_LENGTHS.includes(v.length) && v === v.toUpperCase() && /[A-Z]/.test(v);

// The wifi serial number: device information 1/3 or 1/5, else inside the "multi-prop" string 7/45.
export async function wifiSerial(dev: MiioDevice, ownerId: string): Promise<string> {
  const [a, b] = await getProperties(dev, [{ did: 'sn', siid: 1, piid: 3 }, { did: 'sn2', siid: 1, piid: 5 }]);
  for (const r of [a, b]) if (r?.code === 0 && looksLikeSn(r.value)) return r.value;
  const [multi] = await getProperties(dev, [{ did: 'multi', siid: 7, piid: 45 }]);
  if (multi?.code === 0 && typeof multi.value === 'string') {
    for (const part of multi.value.split(',')) {
      let p = part.replace(/"/g, '');
      if (p.includes(ownerId)) p = p.split(';')[0]!;
      if (looksLikeSn(p) && /^[A-Z0-9]+$/.test(p)) return p;
    }
  }
  throw new Error('пылесос не назвал серийный номер Wi-Fi — без него карту не расшифровать');
}

export class VacuumMaps {
  private readonly cache = new Map<string, { at: number; map: MapPicture }>();
  private readonly sn = new Map<string, string>();
  private readonly cloud: () => XiaomiCloud;
  private readonly now: () => number;

  constructor(cloud: () => XiaomiCloud, now: () => number = Date.now) { this.cloud = cloud; this.now = now; }

  async picture(deviceId: string, dev: MiioDevice | null, model: string | null, fresh = false): Promise<MapPicture> {
    const hit = this.cache.get(deviceId);
    if (hit && !fresh && this.now() - hit.at < FRESH_MS) return hit.map;
    if (!dev || !model) throw new Error('пылесос ещё не на связи');
    if (!model.startsWith('ijai.')) throw new Error(`карту из облака умеем рисовать для пылесосов ijai (Xiaomi S10/S12, Mi Robot Vacuum-Mop 2…), а это ${model}`);
    const cloud = this.cloud();
    if (!cloud.signedIn) throw new Error('для карты войди в Xiaomi-облако: Система → Xiaomi → Облако');
    if (dev.id === null) await dev.call('miIO.info'); // the handshake tells the device id
    const did = String(dev.id);
    const info = await cloud.findDevice(did);
    if (!info.mac) throw new Error('облако не назвало MAC пылесоса');
    let sn = this.sn.get(did);
    if (!sn) { sn = await wifiSerial(dev, info.owner); this.sn.set(did, sn); }
    const raw = await cloud.mapFile(info);
    const map = parseIjaiMap(unpackIjai(raw, { wifiSn: sn, ownerId: info.owner, deviceId: did, model, mac: info.mac }));
    this.cache.set(deviceId, { at: this.now(), map });
    return map;
  }
}
