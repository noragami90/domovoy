// The vacuum's map picture: found in the Xiaomi cloud by the vacuum's miIO id, decrypted with the
// key parts the vacuum and the cloud give (wifi serial number from the vacuum itself, MAC and owner
// from the cloud), parsed for the panel. Pictures are kept for a minute: the vacuum uploads a new one
// every few seconds while cleaning, and rarely otherwise.
import type { MiioDevice } from './miio.ts';
import { getProperties } from './miio.ts';
import type { CloudDevice, XiaomiCloud } from './cloud.ts';
import { parseIjaiMap, unpackIjai, type IjaiKeyParts, type MapPicture } from './ijai-map.ts';

const FRESH_MS = 60_000;
const SN_LENGTHS = [18, 20];

const looksLikeSn = (v: unknown): v is string =>
  typeof v === 'string' && SN_LENGTHS.includes(v.length) && v === v.toUpperCase() && /[A-Z]/.test(v);

// Wifi serial number candidates: device information 1/3 and 1/5, then the parts of the "multi-prop"
// string 7/45. Vacuums differ in which one the map key uses, so all plausible ones are tried.
export async function wifiSerials(dev: MiioDevice, ownerIds: string[]): Promise<{ from: string; sn: string }[]> {
  const out: { from: string; sn: string }[] = [];
  const add = (from: string, v: unknown) => { if (looksLikeSn(v) && !out.some((x) => x.sn === v)) out.push({ from, sn: v }); };
  const [a, b] = await getProperties(dev, [{ did: 'sn', siid: 1, piid: 3 }, { did: 'sn2', siid: 1, piid: 5 }]);
  if (a?.code === 0) add('1/3', a.value);
  if (b?.code === 0) add('1/5', b.value);
  const [multi] = await getProperties(dev, [{ did: 'multi', siid: 7, piid: 45 }]).catch(() => []);
  if (multi?.code === 0 && typeof multi.value === 'string') {
    for (const part of multi.value.split(',')) {
      let p = part.replace(/"/g, '');
      if (ownerIds.some((o) => p.includes(o))) p = p.split(';')[0]!;
      if (/^[A-Z0-9]+$/.test(p)) add('7/45', p);
    }
  }
  if (!out.length) throw new Error('пылесос не назвал серийный номер Wi-Fi — без него карту не расшифровать');
  return out;
}

type KeyParts = Omit<IjaiKeyParts, 'model' | 'deviceId'>;

export class VacuumMaps {
  private readonly cache = new Map<string, { at: number; map: MapPicture }>();
  private readonly keys = new Map<string, KeyParts>(); // the combination that worked, per device
  private readonly cloud: () => XiaomiCloud;
  private readonly now: () => number;
  private readonly log?: (msg: string) => void;

  constructor(cloud: () => XiaomiCloud, now: () => number = Date.now, log?: (msg: string) => void) { this.cloud = cloud; this.now = now; this.log = log; }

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
    const raw = await cloud.mapFile(info);
    const known = this.keys.get(did);
    const tryKey = (k: KeyParts) => parseIjaiMap(unpackIjai(raw, { ...k, deviceId: did, model }));
    let map: MapPicture | null = null;
    if (known) { try { map = tryKey(known); } catch { this.keys.delete(did); } }
    if (!map) {
      const found = await this.findKey(dev, info, cloud.userId, raw.length, tryKey);
      this.keys.set(did, found.key);
      map = found.map;
    }
    this.cache.set(deviceId, { at: this.now(), map });
    return map;
  }

  // Every plausible combination of serial number, owner and MAC; the first that decrypts wins.
  private async findKey(dev: MiioDevice, info: CloudDevice, userId: string | null, size: number, tryKey: (k: KeyParts) => MapPicture): Promise<{ key: KeyParts; map: MapPicture }> {
    const owners = [...new Set([info.owner, userId].filter((x): x is string => !!x))];
    const local = await dev.call<{ mac?: string }>('miIO.info').catch(() => null);
    const macs = [...new Set([info.mac, local?.mac].filter((x): x is string => !!x).map((m) => m.toUpperCase()))];
    if (!macs.length) throw new Error('ни облако, ни пылесос не назвали MAC — карту не расшифровать');
    const sns = await wifiSerials(dev, owners);
    for (const sn of sns) {
      for (const ownerId of owners) {
        for (const mac of macs) {
          try {
            const map = tryKey({ wifiSn: sn.sn, ownerId, mac });
            this.log?.(`Карта пылесоса: ключ подошёл (серийный номер ${sn.from}, владелец ${ownerId === info.owner ? 'дома' : 'аккаунта'}, MAC ${mac === info.mac.toUpperCase() ? 'из облака' : 'от пылесоса'})`);
            return { key: { wifiSn: sn.sn, ownerId, mac }, map };
          } catch { /* next combination */ }
        }
      }
    }
    this.log?.(`Карта пылесоса: ни один ключ не подошёл — серийных номеров ${sns.length} (${sns.map((s) => s.from).join(', ')}), владельцев ${owners.length}, MAC ${macs.length}, файл ${size} байт, регион ${info.server}`);
    throw new Error('карта не расшифровалась ни одним ключом — подробности в логе (Система → Лог)');
  }
}
