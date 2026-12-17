// Tuya Wi-Fi devices (bulbs first of all) next to CUBE and Xiaomi: each configured device is polled over the
// local network, its data points become attributes (bulb.ts), and the engine sees it like any other device
// (id "tuya:<id>", source "tuya"). Writes from rules and the panel come back through write().
// A device's requests never overlap: a Tuya device takes only one or two connections at a time.
import type { Device, Value } from '../cube/normalize.ts';
import type { DeviceControls } from '../xiaomi/controls.ts';
import { bulbControls, category, detect, planSet, toAttrs, type Profile } from './bulb.ts';
import { TuyaDevice, type Dps, type TuyaVersion } from './protocol.ts';

export interface TuyaDeviceConfig { name: string; host: string; device_id: string; version: TuyaVersion }

export interface TuyaStatus { id: string; name: string; host: string; version: TuyaVersion; online: boolean; hasKey: boolean; kind: string | null; error: string | null; lastSeenAt: number | null }

export interface TuyaClient { status(): Promise<Dps>; set(dps: Dps): Promise<Dps> }

export interface TuyaLinkOptions {
  devices: Record<string, TuyaDeviceConfig>;   // key: short latin id from config.yaml
  keys: Record<string, string>;                // same keys; local_key from TUYA_KEY_<ID> in .env
  sink: { upsertDevice(d: Device): Promise<void> };
  pollMs?: number;
  log?: (msg: string) => void;
  now?: () => number;
  connect?: (cfg: TuyaDeviceConfig, key: string) => TuyaClient; // tests: a device on localhost
  missesOffline?: number;                      // unanswered polls in a row before "не в сети" (Wi-Fi bulbs skip one now and then)
}

interface Entry {
  id: string;
  cfg: TuyaDeviceConfig;
  client: TuyaClient | null;
  profile: Profile | null;
  dps: Dps;
  attrs: Record<string, Value>;
  online: boolean;
  misses: number;
  error: string | null;
  lastSeenAt: number | null;
  queue: Promise<unknown>;
}

export const tuyaId = (id: string) => `tuya:${id}`;

export class TuyaLink {
  private readonly o: TuyaLinkOptions;
  private readonly entries = new Map<string, Entry>(); // by engine device id
  private readonly pollMs: number;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | null = null;

  constructor(o: TuyaLinkOptions) {
    this.o = o;
    this.pollMs = o.pollMs ?? 30_000;
    this.now = o.now ?? Date.now;
    for (const [id, cfg] of Object.entries(o.devices)) {
      const key = o.keys[id];
      const client = key ? (o.connect ?? ((c, k) => new TuyaDevice({ host: c.host, id: c.device_id, key: k, version: c.version })))(cfg, key) : null;
      this.entries.set(tuyaId(id), {
        id, cfg, client, profile: null, dps: {}, attrs: {}, online: false, misses: 0, lastSeenAt: null, queue: Promise.resolve(),
        error: key ? null : 'нет ключа (local_key) — впиши его в панели: Система → Tuya',
      });
    }
  }

  get size(): number { return this.entries.size; }

  status(): TuyaStatus[] {
    return [...this.entries.values()].map((e) => ({
      id: e.id, name: e.cfg.name, host: e.cfg.host, version: e.cfg.version, online: e.online, hasKey: !!e.client,
      kind: e.profile ? (e.profile.kind === 'bulb' ? `лампа ${e.profile.type}` : 'выключатель') : null, error: e.error, lastSeenAt: e.lastSeenAt,
    }));
  }

  controls(deviceId: string): DeviceControls | null {
    const e = this.entries.get(deviceId);
    return e?.profile ? bulbControls(e.profile, e.attrs) : null;
  }

  // Raw data points, for `npm run tuya -- check`.
  dps(deviceId: string): Dps | null { return this.entries.get(deviceId)?.dps ?? null; }

  async refresh(deviceId: string): Promise<Device | null> {
    const e = this.entries.get(deviceId);
    if (!e) return null;
    await this.poll(e);
    return this.toDevice(e);
  }

  async start(signal?: AbortSignal): Promise<void> {
    for (const e of this.entries.values()) if (!e.client) this.o.log?.(`Tuya «${e.cfg.name}»: ${e.error}`);
    await this.pollAll();
    const tick = () => {
      if (signal?.aborted) return;
      this.timer = setTimeout(() => { void this.pollAll().finally(tick); }, this.pollMs);
    };
    tick();
    signal?.addEventListener('abort', () => { if (this.timer) clearTimeout(this.timer); });
  }

  // All devices at once: each has its own connection, and a bulb switched off at the wall only delays itself.
  async pollAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((e) => this.poll(e)));
  }

  private serial<T>(e: Entry, fn: () => Promise<T>): Promise<T> {
    const run = e.queue.then(fn, fn);
    e.queue = run.catch(() => {});
    return run;
  }

  private async poll(e: Entry, wait = true): Promise<void> {
    if (!e.client) { await this.publish(e, wait); return; }
    const client = e.client;
    await this.serial(e, async () => {
      try {
        const dps = await client.status();
        this.absorb(e, dps, true);
        if (!e.online) this.o.log?.(`Tuya «${e.cfg.name}»: на связи (${this.status().find((s) => s.id === e.id)?.kind ?? 'устройство'})`);
        e.online = true;
        e.misses = 0;
        e.error = null;
        e.lastSeenAt = this.now();
      } catch (err) {
        const msg = (err as Error).message;
        e.misses++;
        if (e.error !== msg) this.o.log?.(`Tuya «${e.cfg.name}»: ${msg}`);
        e.error = msg;
        if (e.misses >= (this.o.missesOffline ?? 2)) e.online = false;
      }
    });
    await this.publish(e, wait);
  }

  // A full status replaces what we knew; a report after a write only adds to it.
  private absorb(e: Entry, dps: Dps, full: boolean): void {
    e.dps = full ? { ...dps } : { ...e.dps, ...dps };
    if (full || !e.profile) e.profile = detect(e.dps);
    e.attrs = toAttrs(e.profile, e.dps);
  }

  // wait=false inside a write: the write may run in the engine's queue, which then evaluates the new values.
  private async publish(e: Entry, wait: boolean): Promise<void> {
    const done = this.o.sink.upsertDevice(this.toDevice(e));
    if (wait) await done;
    else done.catch((err) => this.o.log?.(`Tuya «${e.cfg.name}»: ${(err as Error).message}`));
  }

  private toDevice(e: Entry): Device {
    return {
      id: tuyaId(e.id), name: e.cfg.name, cubeName: e.cfg.name, room: null, category: category(e.profile),
      model: `Tuya ${e.cfg.version}`, online: e.online,
      attrs: { ...e.attrs }, source: 'tuya',
    };
  }

  // A rule, a scene or the panel sets an attribute. The device reports the new values itself after a command.
  async write(deviceId: string, attr: string, value: Value): Promise<void> {
    const e = this.entries.get(deviceId);
    if (!e) throw new Error(`нет устройства Tuya ${deviceId}`);
    const client = e.client;
    if (!client) throw new Error(e.error ?? 'нет ключа');
    if (!e.profile) throw new Error(`«${e.cfg.name}» ещё не на связи: ${e.error ?? 'жду ответа'}`);
    const profile = e.profile;
    await this.serial(e, async () => {
      const plan = planSet(profile, attr, value, e.attrs);
      const reported = await client.set(plan);
      this.absorb(e, { ...plan, ...reported }, false);
      e.online = true;
      e.misses = 0;
      e.error = null;
      e.lastSeenAt = this.now();
    });
    await this.publish(e, false);
  }
}
