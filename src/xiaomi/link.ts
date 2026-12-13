// Xiaomi devices next to CUBE: each configured device is polled over miIO (local network, no cloud),
// its MIoT spec turns values into attributes, and the engine sees it like any CUBE device
// (id "xiaomi:<id>", source "xiaomi"). Writes from rules and the panel come back through write().
// A Xiaomi TV (kind: tv) is not miIO: it takes remote keys over HTTP (see tv.ts) and needs no token.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Device, Value } from '../cube/normalize.ts';
import { getProperties, MiioDevice, runAction, setProperty } from './miio.ts';
import { buildProfile, loadSpec, planWrite, toAttrs, DRY_EVENTS, REFILL_EVENTS, tankSigns, waterProblem, type Profile, type RawSpec } from './spec.ts';
import { profileControls, tvControls, type DeviceControls } from './controls.ts';
import { MiTv } from './tv.ts';
import { readRooms, resolveMap, resolveRooms, roomActions, sweepRooms, switchMap, type RoomActions, type RoomsState } from './rooms.ts';

export interface XiaomiDeviceConfig { name: string; host: string; model?: string; kind?: 'miio' | 'tv'; mac?: string }

export interface XiaomiStatus { id: string; name: string; host: string; model: string | null; online: boolean; hasToken: boolean; error: string | null; lastSeenAt: number | null }

export interface XiaomiLinkOptions {
  devices: Record<string, XiaomiDeviceConfig>;   // key: short latin id from config.yaml
  tokens: Record<string, string>;                // same keys; from XIAOMI_TOKEN_<ID> in .env
  sink: { upsertDevice(d: Device): Promise<void> };
  cacheDir: string;                              // MIoT specs, one file per model
  pollMs?: number;
  log?: (msg: string) => void;
  now?: () => number;
  fetchImpl?: typeof fetch;
  connect?: (host: string, token: string) => MiioDevice; // tests: a device on localhost
  spec?: (model: string) => Promise<RawSpec>;            // tests: a spec from fixtures
  tv?: (host: string, mac?: string) => MiTv;             // tests: a TV on localhost
  wakeChecksMs?: number[];                               // after Wake-on-LAN: re-read the TV at these delays
  cloudEvent?: (did: string, key: string) => Promise<number | null>; // the Xiaomi cloud: when a device last reported an event
  tankFile?: string;                             // humidifiers' "no water" / refill times, kept across restarts
}

interface Entry {
  id: string;
  cfg: XiaomiDeviceConfig;
  dev: MiioDevice | null;
  tv: MiTv | null;
  profile: Profile | null;
  model: string | null;
  online: boolean;
  attrs: Record<string, Value>;
  error: string | null;
  lastSeenAt: number | null;
  roomActs?: RoomActions | null;   // a vacuum that cleans by room
  rooms?: RoomsState | null;       // its maps and the current map's rooms
  dryAt?: number;                  // a humidifier: last time it said "no water"
  refillAt?: number;               // … and last sign of a refill (tank handled, filled, or a long run)
  runSince?: number;               // on without "no water" since then
  wroteAt?: number;                // last time Domovoy itself switched it
  onByUsAt?: number;               // last time Domovoy switched it on
}

const ROOMS_EVERY_MS = 10 * 60_000;

export const xiaomiId = (id: string) => `xiaomi:${id}`;

export class XiaomiLink {
  private readonly o: XiaomiLinkOptions;
  private readonly entries = new Map<string, Entry>(); // by engine device id
  private readonly pollMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;
  private polling: Promise<void> = Promise.resolve();

  constructor(o: XiaomiLinkOptions) {
    this.o = o;
    this.pollMs = o.pollMs ?? 30_000;
    this.now = o.now ?? Date.now;
    const tanks = this.readTanks();
    for (const [id, cfg] of Object.entries(o.devices)) {
      if (cfg.kind === 'tv') {
        const tv = (o.tv ?? ((host, mac) => new MiTv(host, { fetchImpl: o.fetchImpl, mac })))(cfg.host, cfg.mac);
        this.entries.set(xiaomiId(id), { id, cfg, dev: null, tv, profile: null, model: cfg.model ?? 'mitv', online: false, attrs: {}, error: null, lastSeenAt: null });
        continue;
      }
      const token = o.tokens[id];
      const dev = token ? (o.connect ?? ((host, t) => new MiioDevice({ host, token: t })))(cfg.host, token) : null;
      this.entries.set(xiaomiId(id), { id, cfg, dev, tv: null, profile: null, model: cfg.model ?? null, online: false, attrs: {}, error: token ? null : 'нет токена — впиши его в панели: Система → Xiaomi', lastSeenAt: null });
    }
    for (const e of this.entries.values()) Object.assign(e, tanks[e.id] ?? {});
  }

  private readTanks(): Record<string, { dryAt?: number; refillAt?: number }> {
    if (!this.o.tankFile || !existsSync(this.o.tankFile)) return {};
    try { return JSON.parse(readFileSync(this.o.tankFile, 'utf8')); } catch { return {}; }
  }

  private saveTanks(): void {
    if (!this.o.tankFile) return;
    const out: Record<string, { dryAt?: number; refillAt?: number }> = {};
    for (const e of this.entries.values()) if (e.dryAt || e.refillAt) out[e.id] = { dryAt: e.dryAt, refillAt: e.refillAt };
    try { mkdirSync(dirname(this.o.tankFile), { recursive: true }); writeFileSync(this.o.tankFile, JSON.stringify(out)); }
    catch (err) { this.o.log?.(`Xiaomi: не сохранил состояние бака — ${(err as Error).message}`); }
  }

  get size(): number { return this.entries.size; }

  status(): XiaomiStatus[] {
    return [...this.entries.values()].map((e) => ({
      id: e.id, name: e.cfg.name, host: e.cfg.host, model: e.model, online: e.online, hasToken: !!e.dev || !!e.tv, error: e.error, lastSeenAt: e.lastSeenAt,
    }));
  }

  // Commands, settings and the main readings for the panel; null until the spec is known.
  controls(deviceId: string): DeviceControls | null {
    const e = this.entries.get(deviceId);
    if (!e) return null;
    if (e.tv) return tvControls();
    if (!e.profile) return null;
    const c = profileControls(e.profile, e.attrs);
    if (e.roomActs && e.rooms) c.rooms = { maps: e.rooms.maps, rooms: e.rooms.rooms, canSwitchMap: !!e.roomActs.setMap };
    return c;
  }

  // Read one device right now, between regular polls (Аид asks before saying "the TV is already on").
  async refresh(deviceId: string): Promise<Device | null> {
    const e = this.entries.get(deviceId);
    if (!e) return null;
    await this.poll(e);
    return this.toDevice(e);
  }

  // Maps and rooms of a vacuum (read again on demand: after renaming rooms in Mi Home).
  async refreshRooms(deviceId: string): Promise<RoomsState | null> {
    const e = this.entries.get(deviceId);
    if (!e?.dev || !e.roomActs) return null;
    e.rooms = await readRooms((m, p) => e.dev!.call(m, p), e.roomActs, this.now());
    return e.rooms;
  }

  // Rooms seen on the cloud map: the vacuum's own list may lag behind (it reported one room for a
  // map split into three). Names set in Mi Home win over generated ones.
  mergeMapRooms(deviceId: string, rooms: { id: number; name: string }[]): void {
    const st = this.entries.get(deviceId)?.rooms;
    if (!st) return;
    const generated = /^Комната\s*\d+$/;
    for (const r of rooms) {
      const name = r.name.trim();
      const have = st.rooms.find((x) => x.id === r.id);
      if (!have) st.rooms.push({ id: r.id, name });
      else if (generated.test(have.name) && name && !generated.test(name)) have.name = name;
    }
    st.rooms.sort((a, b) => a.id - b.id);
  }

  // What the cloud map needs to know about a device: its address, model and miIO handle.
  device(deviceId: string): { model: string | null; dev: MiioDevice | null; rooms: RoomsState | null } | null {
    const e = this.entries.get(deviceId);
    return e ? { model: e.model, dev: e.dev, rooms: e.rooms ?? null } : null;
  }

  // First round right away, then every pollMs until the signal aborts.
  async start(signal?: AbortSignal): Promise<void> {
    for (const e of this.entries.values()) if (!e.dev && !e.tv) this.o.log?.(`Xiaomi «${e.cfg.name}»: ${e.error}`);
    await this.pollAll();
    const tick = () => {
      if (signal?.aborted) return;
      this.timer = setTimeout(() => { void this.pollAll().finally(tick); }, this.pollMs);
    };
    tick();
    signal?.addEventListener('abort', () => { if (this.timer) clearTimeout(this.timer); });
  }

  pollAll(): Promise<void> {
    this.polling = this.polling.then(async () => {
      for (const e of this.entries.values()) await this.poll(e);
    });
    return this.polling;
  }

  // wait=false inside a write: the write itself may run in the engine's queue, and the engine evaluates
  // the new values in that same queue — waiting for it here would wait for ourselves.
  private async poll(e: Entry, wait = true): Promise<void> {
    if (e.tv) {
      // A TV that does not answer is off (or asleep): still "online" as a device, with power off.
      const on = await e.tv.alive();
      e.attrs = { power: on ? 'on' : 'off' };
      e.online = true;
      if (on) e.lastSeenAt = this.now();
    } else if (e.dev) {
      try {
        if (!e.profile) await this.identify(e);
        const props = e.profile!.props.filter((p) => p.readable).map((p) => ({ did: p.attr, siid: p.siid, piid: p.piid }));
        const values = await getProperties(e.dev, props);
        const prev = e.online ? e.attrs : null;
        e.attrs = toAttrs(e.profile!, values);
        if (e.roomActs && (!e.rooms || this.now() - e.rooms.at > ROOMS_EVERY_MS)) {
          const dev = e.dev;
          e.rooms = await readRooms((m, p) => dev.call(m, p), e.roomActs, this.now()).catch(() => e.rooms ?? null);
        }
        if (e.profile!.category === 'humidifier') this.watchTank(e, prev);
        const cur = e.rooms?.maps.find((m) => m.current);
        if (cur) e.attrs.map = cur.name;
        if (!e.online) this.o.log?.(`Xiaomi «${e.cfg.name}»: на связи (${e.model})`);
        e.online = true;
        e.error = null;
        e.lastSeenAt = this.now();
      } catch (err) {
        const msg = (err as Error).message;
        if (e.online || e.error !== msg) this.o.log?.(`Xiaomi «${e.cfg.name}»: ${msg}`);
        e.online = false;
        e.error = msg;
      }
    }
    const done = this.o.sink.upsertDevice(this.toDevice(e));
    if (wait) await done;
    else done.catch((err) => this.o.log?.(`Xiaomi «${e.cfg.name}»: ${(err as Error).message}`));
  }

  private async identify(e: Entry): Promise<void> {
    if (!e.model) {
      const info = await e.dev!.call<{ model?: string }>('miIO.info');
      if (!info?.model) throw new Error('устройство не назвало модель');
      e.model = info.model;
    }
    const spec = await (this.o.spec ?? ((m) => loadSpec(m, this.o.cacheDir, this.o.fetchImpl)))(e.model);
    e.profile = buildProfile(e.model, spec);
    e.roomActs = roomActions(spec);
  }

  private toDevice(e: Entry): Device {
    return {
      id: xiaomiId(e.id), name: e.cfg.name, cubeName: e.cfg.name, room: null,
      category: e.tv ? 'television' : e.profile ? e.profile.category : 'xiaomi', model: e.model ?? '', online: e.online,
      attrs: { ...e.attrs }, source: 'xiaomi',
    };
  }

  // A rule, a scene or the panel sets an attribute; the device is read again right after.
  async write(deviceId: string, attr: string, value: Value): Promise<void> {
    const e = this.entries.get(deviceId);
    if (!e) throw new Error(`нет устройства Xiaomi ${deviceId}`);
    if (e.tv) return this.writeTv(e, e.tv, attr, value);
    if (!e.dev) throw new Error(e.error ?? 'нет токена');
    if (!e.profile) throw new Error(`«${e.cfg.name}» ещё не на связи: ${e.error ?? 'жду ответа'}`);
    if ((attr === 'rooms' || attr === 'map') && e.roomActs) return this.writeRooms(e, e.dev, e.roomActs, attr, value);
    const plan = planWrite(e.profile, attr, value);
    if (attr === 'power' && plan.kind === 'prop' && plan.value === true && e.profile.category === 'humidifier') {
      // Without water it only beeps. The values may be up to a poll old (the tank refilled since): read again first.
      if (waterProblem(e.profile, e.attrs)) await this.poll(e, false);
      const why = waterProblem(e.profile, e.attrs) ?? await this.dryProblem(e, e.profile);
      if (why) throw new Error(`«${e.cfg.name}» не включаю: ${why}`);
    }
    e.wroteAt = this.now();
    if (attr === 'power' && plan.kind === 'prop' && plan.value === true) e.onByUsAt = e.wroteAt;
    if (plan.kind === 'action') await runAction(e.dev, plan.action.name, plan.action.siid, plan.action.aiid);
    else await setProperty(e.dev, plan.prop.attr, plan.prop, plan.value);
    if (plan.kind === 'prop') e.attrs[attr] = value; // shown at once; the poll below confirms
    await this.poll(e, false);
  }

  // Remembers "no water" from the polls; a run of 2 minutes without it also means there is water.
  private watchTank(e: Entry, prev: Record<string, Value> | null): void {
    const now = this.now();
    const signs = tankSigns(e.profile!, e.attrs, prev);
    // Switched on by Domovoy and off by itself within 3 minutes: that is how it says "no water",
    // even when it raises no fault this time.
    const stoppedItself = prev?.power === 'on' && e.attrs.power === 'off' && !!e.onByUsAt
      && now - e.onByUsAt < 3 * 60_000 && now - (e.wroteAt ?? 0) > 15_000;
    if (stoppedItself) this.o.log?.(`Xiaomi «${e.cfg.name}»: выключился сам через ${Math.round((now - e.onByUsAt!) / 1000)} с после включения — считаю, что нет воды`);
    const dry = signs.dry || stoppedItself;
    const { refill } = signs;
    const wasDry = (e.dryAt ?? 0) > (e.refillAt ?? 0);
    if (dry) { e.dryAt = now; e.runSince = undefined; }
    if (refill) e.refillAt = now;
    if (e.attrs.power === 'on' && !dry) {
      e.runSince ??= now;
      if (now - e.runSince >= 2 * 60_000) e.refillAt = now;
    } else if (!dry) e.runSince = undefined;
    const isDry = (e.dryAt ?? 0) > (e.refillAt ?? 0);
    if (isDry !== wasDry) {
      this.o.log?.(`Xiaomi «${e.cfg.name}»: ${isDry ? 'нет воды — не включаю, пока бак не снимут и не поставят' : 'вода есть — снова можно включать'}`);
      this.saveTanks(); // only the turns are saved: the order of the two times is what counts
    }
    // Switched on, but not by Domovoy: Mi Home, Алиса, a schedule or the button — named in the log.
    if (prev?.power === 'off' && e.attrs.power === 'on' && now - (e.wroteAt ?? 0) > 15_000) {
      this.o.log?.(`Xiaomi «${e.cfg.name}»: включили не через Домового (Mi Home, Алиса, расписание или кнопка)`);
    }
  }

  // "No water" said after the last refill, here or in Mi Home (cloud events, when signed in).
  // No sign-in or no answer: only what the polls saw decides (logged, so the reason is visible).
  private async dryProblem(e: Entry, profile: Profile): Promise<string | null> {
    let dryAt = e.dryAt ?? 0;
    let refillAt = e.refillAt ?? 0;
    const did = e.dev?.id;
    if (this.o.cloudEvent && did && profile.events) {
      try {
        for (const [names, isDry] of [[DRY_EVENTS, true], [REFILL_EVENTS, false]] as const) {
          for (const name of names) {
            const key = profile.events.get(name);
            const at = key ? await this.o.cloudEvent(String(did), key) : null;
            if (at && isDry) dryAt = Math.max(dryAt, at);
            if (at && !isDry) refillAt = Math.max(refillAt, at);
          }
        }
      } catch (err) {
        this.o.log?.(`Xiaomi «${e.cfg.name}»: события бака из облака не прочитаны — ${(err as Error).message}`);
      }
    }
    if (!dryAt || dryAt <= refillAt) return null;
    const at = new Date(dryAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    return `в баке нет воды (сообщил в ${at}); долей воду: запрет снимется, когда бак снимут и поставят обратно`;
  }

  // rooms = "Кухня, Спальня" cleans those rooms; map = "Карта2" makes that map current.
  private async writeRooms(e: Entry, dev: MiioDevice, acts: RoomActions, attr: 'rooms' | 'map', value: Value): Promise<void> {
    const call = (m: string, p: unknown) => dev.call(m, p);
    if (!e.rooms) e.rooms = await readRooms(call, acts, this.now());
    if (attr === 'rooms') await sweepRooms(call, acts, resolveRooms(value, e.rooms.rooms));
    else {
      await switchMap(call, acts, resolveMap(value, e.rooms.maps).id);
      e.rooms = await readRooms(call, acts, this.now());
    }
    await this.poll(e, false);
  }

  // power on/off presses the power key only when the TV is not already there; command = any remote key.
  private async writeTv(e: Entry, tv: MiTv, attr: string, value: Value): Promise<void> {
    if (attr === 'power') {
      const want = value === true || value === 'on' ? 'on' : value === false || value === 'off' ? 'off' : null;
      if (!want) throw new Error(`power принимает on/off, получено: ${String(value)}`);
      const on = await tv.alive();
      if ((want === 'on') === on) return;
      if (want === 'on') {
        const pressed = await tv.key('power').then(() => true, () => false);
        if (!pressed) {
          // Asleep with the network off: only Wake-on-LAN can reach it. It takes the TV several seconds,
          // so the write does not wait (it may run in the engine's queue); the TV is read again a few times.
          if (!(await tv.wake())) throw new Error('телевизор спит, а MAC для включения по сети неизвестен — впиши mac телевизора в настройках Xiaomi; пока включи пультом');
          this.o.log?.(`Xiaomi «${e.cfg.name}»: отправил Wake-on-LAN на ${tv.mac}`);
          for (const ms of this.o.wakeChecksMs ?? [3_000, 6_000, 10_000, 15_000, 20_000, 30_000]) {
            setTimeout(() => { this.poll(e, false).catch(() => {}); }, ms).unref?.();
          }
          return;
        }
      } else {
        await tv.key('power');
        e.attrs = { power: 'off' };
      }
    } else if (attr === 'command') {
      await tv.key(String(value).trim().toLowerCase());
    } else throw new Error(`у телевизора есть power и command, нет «${attr}»`);
    await this.poll(e, false);
  }
}

