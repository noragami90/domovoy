// The vacuum's map picture: found in the Xiaomi cloud by the vacuum's miIO id, decrypted with the
// key parts the vacuum and the cloud give (wifi serial number from the vacuum itself, MAC and owner
// from the cloud), parsed for the panel. Pictures are kept for a minute: the vacuum uploads a new one
// every few seconds while cleaning, and rarely otherwise.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { MiioDevice } from './miio.ts';
import { getProperties } from './miio.ts';
import type { CloudDevice, XiaomiCloud } from './cloud.ts';
import { KeyMismatch, parseIjaiMap, unpackIjai, type IjaiKeyParts, type MapPicture } from './ijai-map.ts';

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

// Map files a vacuum keeps in the cloud: "0" and "1" (the newest upload may be either).
const FILES = ['0', '1'];

export class VacuumMaps {
  private readonly cache = new Map<string, { at: number; map: MapPicture }>();
  private readonly keys = new Map<string, KeyParts>();          // the combination that worked, per vacuum
  private readonly candidates = new Map<string, KeyParts[]>();  // all plausible combinations, per vacuum
  private readonly cloud: () => XiaomiCloud;
  private readonly now: () => number;
  private readonly log?: (msg: string) => void;
  private readonly dir?: string;                                // where the last good map is kept

  constructor(cloud: () => XiaomiCloud, now: () => number = Date.now, log?: (msg: string) => void, dir?: string) {
    this.cloud = cloud; this.now = now; this.log = log; this.dir = dir;
  }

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
    const tryKey = (raw: Buffer, k: KeyParts) => parseIjaiMap(unpackIjai(raw, { ...k, deviceId: did, model }));
    let map: MapPicture | null = null;
    const sizes: number[] = [];
    for (const name of FILES) {
      const raw = await cloud.mapFile(info, name).catch(() => null);
      if (!raw) continue;
      sizes.push(raw.length);
      const keys = [...new Set([this.keys.get(did), ...await this.keyCandidates(dev, did, info, cloud.userId)].filter((k): k is KeyParts => !!k))];
      for (const k of keys) {
        try { map = tryKey(raw, k); } catch (e) {
          if (e instanceof KeyMismatch) continue;
          this.log?.(`Карта пылесоса: ключ подошёл, но карта не прочиталась — ${(e as Error).message} (файл ${raw.length} байт)`);
          throw new Error(`карта не прочиталась: ${(e as Error).message}`);
        }
        if (this.keys.get(did) !== k) this.log?.(`Карта пылесоса: ключ подошёл (файл «${name}»)`);
        this.keys.set(did, k);
        break;
      }
      if (map) break;
    }
    if (!map) {
      // Uploads Mi Home asks for (opening the map in the app) are packed differently from the vacuum's own
      // uploads during and after cleaning: show the last map that could be read, and say so.
      this.log?.(`Карта пылесоса: свежие файлы карты (${sizes.join(', ') || 'нет'} байт) не расшифровались — показываю последнюю прочитанную`);
      const last = hit?.map.takenAt ? hit.map : this.load(did);
      if (last) {
        const stale = { ...last, stale: true };
        this.cache.set(deviceId, { at: this.now(), map: stale });
        return stale;
      }
      throw new Error('в облаке сейчас карта, которую Mi Home выгрузил для себя, — её не расшифровать. Карта появится после следующей уборки (пылесос сам выгружает её по ходу)');
    }
    map = { ...map, takenAt: this.now() };
    this.cache.set(deviceId, { at: this.now(), map });
    this.save(did, map);
    return map;
  }

  // Every plausible combination of serial number, owner and MAC (worked out once per vacuum).
  private async keyCandidates(dev: MiioDevice, did: string, info: CloudDevice, userId: string | null): Promise<KeyParts[]> {
    const known = this.candidates.get(did);
    if (known) return known;
    const owners = [...new Set([info.owner, userId].filter((x): x is string => !!x))];
    const local = await dev.call<{ mac?: string }>('miIO.info').catch(() => null);
    const macs = [...new Set([info.mac, local?.mac].filter((x): x is string => !!x).map((m) => m.toUpperCase()))];
    if (!macs.length) throw new Error('ни облако, ни пылесос не назвали MAC — карту не расшифровать');
    const sns = await wifiSerials(dev, owners);
    const list = sns.flatMap((sn) => owners.flatMap((ownerId) => macs.map((mac) => ({ wifiSn: sn.sn, ownerId, mac }))));
    this.candidates.set(did, list);
    return list;
  }

  private file(did: string): string | null { return this.dir && /^\d+$/.test(did) ? join(this.dir, `vacuum-map-${did}.json`) : null; }

  private save(did: string, map: MapPicture): void {
    const f = this.file(did);
    if (!f) return;
    try { mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, JSON.stringify(map)); } catch (e) { this.log?.(`Карта пылесоса: не сохранилась — ${(e as Error).message}`); }
  }

  private load(did: string): MapPicture | null {
    const f = this.file(did);
    if (!f || !existsSync(f)) return null;
    try { return JSON.parse(readFileSync(f, 'utf8')) as MapPicture; } catch { return null; }
  }
}
