// Xiaomi devices next to CUBE: each configured device is polled over miIO (local network, no cloud),
// its MIoT spec turns values into attributes, and the engine sees it like any CUBE device
// (id "xiaomi:<id>", source "xiaomi"). Writes from rules and the panel come back through write().
// A Xiaomi TV (kind: tv) is not miIO: it takes remote keys over HTTP (see tv.ts) and needs no token.
import type { Device, Value } from '../cube/normalize.ts';
import { getProperties, MiioDevice, runAction, setProperty } from './miio.ts';
import { buildProfile, loadSpec, planWrite, toAttrs, type Profile, type RawSpec } from './spec.ts';
import { profileControls, tvControls, type DeviceControls } from './controls.ts';
import { MiTv } from './tv.ts';

export interface XiaomiDeviceConfig { name: string; host: string; model?: string; kind?: 'miio' | 'tv' }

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
  tv?: (host: string) => MiTv;                           // tests: a TV on localhost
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
}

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
    for (const [id, cfg] of Object.entries(o.devices)) {
      if (cfg.kind === 'tv') {
        const tv = (o.tv ?? ((host) => new MiTv(host, { fetchImpl: o.fetchImpl })))(cfg.host);
        this.entries.set(xiaomiId(id), { id, cfg, dev: null, tv, profile: null, model: cfg.model ?? 'mitv', online: false, attrs: {}, error: null, lastSeenAt: null });
        continue;
      }
      const token = o.tokens[id];
      const dev = token ? (o.connect ?? ((host, t) => new MiioDevice({ host, token: t })))(cfg.host, token) : null;
      this.entries.set(xiaomiId(id), { id, cfg, dev, tv: null, profile: null, model: cfg.model ?? null, online: false, attrs: {}, error: token ? null : 'нет токена — впиши его в панели: Система → Xiaomi', lastSeenAt: null });
    }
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
    return e.profile ? profileControls(e.profile, e.attrs) : null;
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
        e.attrs = toAttrs(e.profile!, values);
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
    const plan = planWrite(e.profile, attr, value);
    if (plan.kind === 'action') await runAction(e.dev, plan.action.name, plan.action.siid, plan.action.aiid);
    else await setProperty(e.dev, plan.prop.attr, plan.prop, plan.value);
    if (plan.kind === 'prop') e.attrs[attr] = value; // shown at once; the poll below confirms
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
        await tv.key('power').catch(() => { throw new Error('телевизор спит и по сети не включается — включи пультом'); });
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

