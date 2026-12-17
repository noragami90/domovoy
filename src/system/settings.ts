// Settings that used to live in container variables, now set from the panel ("Система"):
// Telegram bot token, Claude key, Xiaomi and Tuya devices and their keys, the panel password, the place (sun and weather). Secrets go to
// .env next to config.yaml, the rest to config.yaml; every change applies at once (no restart).
// A variable still set in the container's own environment wins at every start, so the panel shows it
// as "from the container" and refuses to change it; "adopt" copies such values into the files, after
// which the variables can be removed from the CUBE Docker menu.
import { writeFileSync } from 'node:fs';
import { parseXiaomiDevices, type Config } from '../config.ts';
import type { CloudStatus, XiaomiCloud } from '../xiaomi/cloud.ts';
import type { XiaomiStatus } from '../xiaomi/link.ts';
import type { TuyaStatus } from '../tuya/link.ts';
import type { TuyaVersion } from '../tuya/protocol.ts';
import { editConfigFile, setList, setValue } from './config-file.ts';
import { saveEnvValue } from './envfile.ts';
import type { Weather } from '../weather/weather.ts';

export interface SettingsDeps {
  config: Config;
  envPath: string;
  passwordFile: string;
  fromContainer: Set<string>;                 // variable names set by the container itself
  containerEnv: NodeJS.ProcessEnv;            // their values (for "adopt")
  apply: {
    telegram(token: string | null): void;
    ai(key: string | null, workspace: string | null): void;
    xiaomi(): void;
    tuya?(): void;
    password(password: string): void;
    place?(): void;                            // the place changed: fetch the weather for it
  };
  telegramBot: () => string | null;           // @username once the bot answered
  aiEnabled: () => boolean;
  xiaomiStatus: () => XiaomiStatus[];
  tuyaStatus?: () => TuyaStatus[];
  cloud?: () => XiaomiCloud;                  // the vacuum map's cloud sign-in
  weather?: () => Weather | null;
  event: (text: string) => void;
}

export interface SettingsOverview {
  container: string[];                        // variables still set in the container (remove them in CUBE)
  adopted: string[];                          // of those, already copied into the files (safe to remove)
  telegram: { hasToken: boolean; fromContainer: boolean; bot: string | null };
  ai: { hasKey: boolean; fromContainer: boolean; enabled: boolean; model: string; workspace: string | null };
  password: { fromContainer: boolean };
  place: { lat: number; lon: number; weather: Weather | null };
  xiaomi: {
    fromContainer: boolean;                   // XIAOMI_DEVICES is set: the list comes from the container
    devices: { id: string; name: string; host: string; kind: 'miio' | 'tv'; mac: string | null; hasToken: boolean; tokenFromContainer: boolean; online: boolean; model: string | null; error: string | null }[];
    cloud: CloudStatus | null;                // null: no cloud in this build (tests)
  };
  tuya: {
    devices: { id: string; name: string; host: string; deviceId: string; version: TuyaVersion; hasKey: boolean; keyFromContainer: boolean; online: boolean; kind: string | null; error: string | null }[];
    groups: { id: string; name: string; devices: string[]; online: number }[];
  };
}

const KNOWN = /^(CUBE_URL|CUBE_TOKEN|TELEGRAM_BOT_TOKEN|TELEGRAM_CHATS|ANTHROPIC_API_KEY|ANTHROPIC_WORKSPACE_ID|PANEL_PASSWORD|PRESENCE_TOKEN|XIAOMI_DEVICES|XIAOMI_TOKEN_[A-Z0-9_]+|TUYA_KEY_[A-Z0-9_]+)$/;
const tokenVar = (id: string) => `XIAOMI_TOKEN_${id.toUpperCase()}`;
const keyVar = (id: string) => `TUYA_KEY_${id.toUpperCase()}`;
// A local_key may hold any printable character, quotes and # included: kept in single quotes in .env.
const quoted = (v: string) => `'${v}'`;

export class Settings {
  private readonly d: SettingsDeps;
  private readonly adopted = new Set<string>();

  constructor(d: SettingsDeps) { this.d = d; }

  private container(key: string): boolean { return this.d.fromContainer.has(key); }
  private guard(key: string, what: string): void {
    if (this.container(key)) throw new Error(`${what} задан в настройках контейнера (${key}) — нажми «Перенести в настройки», затем убери ${key} в CUBE и перезапусти`);
  }

  overview(): SettingsOverview {
    const { config } = this.d;
    const status = new Map(this.d.xiaomiStatus().map((s) => [s.id, s]));
    const tuya = new Map((this.d.tuyaStatus?.() ?? []).map((s) => [s.id, s]));
    return {
      container: [...this.d.fromContainer].filter((k) => KNOWN.test(k)).sort(),
      adopted: [...this.adopted].sort(),
      telegram: { hasToken: !!config.telegramToken, fromContainer: this.container('TELEGRAM_BOT_TOKEN'), bot: this.d.telegramBot() },
      ai: { hasKey: !!config.anthropicKey, fromContainer: this.container('ANTHROPIC_API_KEY'), enabled: this.d.aiEnabled(), model: config.ai.model, workspace: config.anthropicWorkspace ?? null },
      password: { fromContainer: this.container('PANEL_PASSWORD') },
      place: { lat: config.location.lat, lon: config.location.lon, weather: this.d.weather?.() ?? null },
      xiaomi: {
        fromContainer: this.container('XIAOMI_DEVICES'),
        devices: Object.entries(config.xiaomi.devices).map(([id, x]) => {
          const s = status.get(id);
          return {
            id, name: x.name, host: x.host, kind: x.kind ?? 'miio', mac: x.mac ?? null, hasToken: x.kind === 'tv' || !!config.xiaomiTokens[id],
            tokenFromContainer: this.container(tokenVar(id)), online: s?.online ?? false, model: s?.model ?? null, error: s?.error ?? null,
          };
        }),
        cloud: this.d.cloud?.().status() ?? null,
      },
      tuya: {
        devices: Object.entries(config.tuya.devices).map(([id, x]) => {
          const s = tuya.get(id);
          return {
            id, name: x.name, host: x.host, deviceId: x.device_id, version: x.version, hasKey: !!config.tuyaKeys[id],
            keyFromContainer: this.container(keyVar(id)), online: s?.online ?? false, kind: s?.kind ?? null, error: s?.error ?? null,
          };
        }),
        groups: Object.entries(config.tuya.groups).map(([id, g]) => ({ id, name: g.name, devices: [...g.devices], online: g.devices.filter((m) => tuya.get(m)?.online).length })),
      },
    };
  }

  // ── Xiaomi cloud (vacuum map) ──

  async cloudQr(): Promise<CloudStatus> {
    const cloud = this.d.cloud?.();
    if (!cloud) throw new Error('облако недоступно');
    const s = await cloud.startQr();
    this.d.event('Xiaomi-облако: ждём подтверждения QR-кода в Mi Home');
    return s;
  }

  cloudLogout(): void {
    this.d.cloud?.().logout();
    this.d.event('Xiaomi-облако: выход');
  }

  // ── Telegram and Claude ──

  setTelegramToken(token: string | null): void {
    this.guard('TELEGRAM_BOT_TOKEN', 'Токен бота');
    const clean = token?.trim() || null;
    if (clean && !/^\d{5,}:[\w-]{30,}$/.test(clean)) throw new Error('токен бота выглядит как 123456789:AA… — его выдаёт @BotFather');
    saveEnvValue(this.d.envPath, 'TELEGRAM_BOT_TOKEN', clean);
    this.d.config.telegramToken = clean ?? undefined;
    this.d.apply.telegram(clean);
    this.d.event(clean ? 'Telegram: новый токен бота' : 'Telegram: бот отключён');
  }

  setAnthropic(key: string | null | undefined, workspace: string | null | undefined): void {
    const { config } = this.d;
    if (key !== undefined) {
      this.guard('ANTHROPIC_API_KEY', 'Ключ Claude');
      const clean = key?.trim() || null;
      if (clean && !/^sk-ant-[\w-]{20,}$/.test(clean)) throw new Error('ключ Claude начинается с sk-ant-');
      saveEnvValue(this.d.envPath, 'ANTHROPIC_API_KEY', clean);
      config.anthropicKey = clean ?? undefined;
    }
    if (workspace !== undefined) {
      this.guard('ANTHROPIC_WORKSPACE_ID', 'Рабочее пространство Claude');
      const clean = workspace?.trim() || null;
      saveEnvValue(this.d.envPath, 'ANTHROPIC_WORKSPACE_ID', clean);
      config.anthropicWorkspace = clean ?? undefined;
    }
    this.d.apply.ai(config.anthropicKey ?? null, config.anthropicWorkspace ?? null);
    this.d.event(config.anthropicKey ? 'ИИ-черновики: ключ Claude сохранён' : 'ИИ-черновики выключены');
  }

  setPassword(password: string): void {
    this.guard('PANEL_PASSWORD', 'Пароль панели');
    const clean = password.trim();
    if (clean.length < 8) throw new Error('пароль — не короче 8 знаков');
    if (/[\r\n]/.test(clean)) throw new Error('пароль — одна строка');
    writeFileSync(this.d.passwordFile, `${clean}\n`, { mode: 0o600 });
    this.d.apply.password(clean);
    this.d.event('пароль панели изменён');
  }

  // ── place: sunrise and sunset for rules, the outdoor weather ──

  setPlace(lat: number, lon: number): void {
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('широта — от −90 до 90, например 41.7151');
    if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error('долгота — от −180 до 180, например 44.8271');
    const place = { lat: Math.round(lat * 10_000) / 10_000, lon: Math.round(lon * 10_000) / 10_000 };
    editConfigFile(this.d.config.configPath, setValue(['location'], place));
    Object.assign(this.d.config.location, place); // the engine and the weather hold this same object
    this.d.apply.place?.();
    this.d.event(`место: ${place.lat}, ${place.lon}`);
  }

  // ── Xiaomi ──

  // Adds or edits a device; token undefined keeps the saved one, null removes it.
  saveXiaomi(id: string, dev: { name: string; host: string; kind?: 'miio' | 'tv'; mac?: string | null }, token?: string | null): void {
    const { config } = this.d;
    this.guard('XIAOMI_DEVICES', 'Список устройств Xiaomi');
    if (!/^[a-z0-9_]{1,30}$/.test(id)) throw new Error('id устройства: латиница в нижнем регистре, цифры, _ (например vacuum)');
    const name = dev.name.trim();
    const host = dev.host.trim();
    const kind = dev.kind === 'tv' ? 'tv' : 'miio';
    if (!name || name.length > 60) throw new Error('имя — от 1 до 60 знаков');
    if (!/^[\w.-]+$/.test(host)) throw new Error('адрес — IP вида 192.168.1.50');
    if (token !== undefined) {
      this.guard(tokenVar(id), 'Токен этого устройства');
      const clean = token?.trim().toLowerCase() || null;
      if (clean && !/^[0-9a-f]{32}$/.test(clean)) throw new Error('токен Xiaomi — 32 шестнадцатеричных символа');
      saveEnvValue(this.d.envPath, tokenVar(id), clean);
      if (clean) config.xiaomiTokens[id] = clean; else delete config.xiaomiTokens[id];
    }
    const before = config.xiaomi.devices[id];
    const mac = kind === 'tv' ? (dev.mac === undefined ? before?.mac : dev.mac?.trim().toLowerCase().replace(/-/g, ':') || undefined) : undefined;
    if (mac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) throw new Error('MAC телевизора — вида aa:bb:cc:dd:ee:ff');
    const entry = { name, host, ...(kind === 'tv' ? { kind } : {}), ...(mac ? { mac } : {}) };
    editConfigFile(config.configPath, setValue(['xiaomi', 'devices', id], entry));
    config.xiaomi.devices[id] = { ...entry, kind, ...(before?.model && before.host === host ? { model: before.model } : {}) };
    this.d.apply.xiaomi();
    this.d.event(`Xiaomi: «${name}» (${host}) ${before ? 'изменено' : 'добавлено'}`);
  }

  removeXiaomi(id: string): void {
    const { config } = this.d;
    this.guard('XIAOMI_DEVICES', 'Список устройств Xiaomi');
    const dev = config.xiaomi.devices[id];
    if (!dev) throw new Error(`нет устройства Xiaomi «${id}»`);
    editConfigFile(config.configPath, setValue(['xiaomi', 'devices', id], null));
    if (!this.container(tokenVar(id))) { saveEnvValue(this.d.envPath, tokenVar(id), null); delete config.xiaomiTokens[id]; }
    delete config.xiaomi.devices[id];
    this.d.apply.xiaomi();
    this.d.event(`Xiaomi: «${dev.name}» убрано`);
  }

  // ── Tuya ──

  // Adds or edits a device; key undefined keeps the saved one, null removes it.
  saveTuya(id: string, dev: { name: string; host: string; deviceId: string; version: string }, key?: string | null): void {
    const { config } = this.d;
    if (!/^[a-z0-9_]{1,30}$/.test(id)) throw new Error('id устройства: латиница в нижнем регистре, цифры, _ (например lamp_kitchen)');
    if (config.tuya.groups[id]) throw new Error(`id «${id}» уже занят группой — выбери другой`);
    const name = dev.name.trim();
    const host = dev.host.trim();
    const deviceId = dev.deviceId.trim();
    if (!name || name.length > 60) throw new Error('имя — от 1 до 60 знаков');
    if (!/^[\w.-]+$/.test(host)) throw new Error('адрес — IP вида 192.168.1.60');
    if (!/^[A-Za-z0-9]{10,32}$/.test(deviceId)) throw new Error('device_id — латиница и цифры, как в приложении или в npm run tuya -- scan');
    if (!['3.1', '3.3', '3.4', '3.5'].includes(dev.version)) throw new Error('версия протокола — 3.1, 3.3, 3.4 или 3.5 (видна в npm run tuya -- scan)');
    const version = dev.version as TuyaVersion;
    if (key !== undefined) {
      this.guard(keyVar(id), 'Ключ этого устройства');
      const clean = key?.trim() || null;
      if (clean !== null && (clean.length !== 16 || !/^[\x20-\x7e]+$/.test(clean))) throw new Error('local_key — ровно 16 знаков (буквы, цифры, знаки)');
      saveEnvValue(this.d.envPath, keyVar(id), clean === null ? null : quoted(clean));
      if (clean) config.tuyaKeys[id] = clean; else delete config.tuyaKeys[id];
    }
    const before = config.tuya.devices[id];
    const entry = { name, host, device_id: deviceId, version };
    editConfigFile(config.configPath, setValue(['tuya', 'devices', id], entry));
    config.tuya.devices[id] = entry;
    this.d.apply.tuya?.();
    this.d.event(`Tuya: «${name}» (${host}) ${before ? 'изменено' : 'добавлено'}`);
  }

  removeTuya(id: string): void {
    const { config } = this.d;
    const dev = config.tuya.devices[id];
    if (!dev) throw new Error(`нет устройства Tuya «${id}»`);
    // Its groups lose it; a group left with one lamp is no group any more.
    for (const [gid, g] of Object.entries(config.tuya.groups)) {
      if (!g.devices.includes(id)) continue;
      const rest = g.devices.filter((m) => m !== id);
      editConfigFile(config.configPath, setValue(['tuya', 'groups', gid], rest.length >= 2 ? { name: g.name, devices: rest } : null));
      if (rest.length >= 2) g.devices = rest; else delete config.tuya.groups[gid];
    }
    editConfigFile(config.configPath, setValue(['tuya', 'devices', id], null));
    if (!this.container(keyVar(id))) { saveEnvValue(this.d.envPath, keyVar(id), null); delete config.tuyaKeys[id]; }
    delete config.tuya.devices[id];
    this.d.apply.tuya?.();
    this.d.event(`Tuya: «${dev.name}» убрано`);
  }

  // A group of lamps that work as one (a chandelier). A lamp sits in one group at most.
  saveTuyaGroup(id: string, group: { name: string; devices: string[] }): void {
    const { config } = this.d;
    if (!/^[a-z0-9_]{1,30}$/.test(id)) throw new Error('id группы: латиница в нижнем регистре, цифры, _ (например lustra_zal)');
    if (config.tuya.devices[id]) throw new Error(`id «${id}» уже занят устройством — выбери другой`);
    const name = group.name.trim();
    if (!name || name.length > 60) throw new Error('имя — от 1 до 60 знаков');
    const devices = [...new Set(group.devices)];
    for (const m of devices) if (!config.tuya.devices[m]) throw new Error(`нет устройства Tuya «${m}»`);
    if (devices.length < 2) throw new Error('в группе хотя бы 2 лампы');
    for (const [gid, g] of Object.entries(config.tuya.groups)) {
      const taken = gid === id ? [] : g.devices.filter((m) => devices.includes(m));
      if (taken.length) throw new Error(`«${config.tuya.devices[taken[0]!]!.name}» уже в группе «${g.name}»`);
    }
    const before = config.tuya.groups[id];
    const entry = { name, devices };
    editConfigFile(config.configPath, setValue(['tuya', 'groups', id], entry));
    config.tuya.groups[id] = entry;
    this.d.apply.tuya?.();
    this.d.event(`Tuya: группа «${name}» ${before ? 'изменена' : 'создана'}`);
  }

  removeTuyaGroup(id: string): void {
    const { config } = this.d;
    const g = config.tuya.groups[id];
    if (!g) throw new Error(`нет группы Tuya «${id}»`);
    editConfigFile(config.configPath, setValue(['tuya', 'groups', id], null));
    delete config.tuya.groups[id];
    this.d.apply.tuya?.();
    this.d.event(`Tuya: группа «${g.name}» убрана, лампы остались`);
  }

  // ── container variables → files ──

  // Copies every known variable the container sets into .env / config.yaml / the password file.
  // Values stay in effect; after this the variables can be deleted from the container settings.
  adopt(): string[] {
    const { config, containerEnv } = this.d;
    const moved: string[] = [];
    const edits = [];
    for (const key of [...this.d.fromContainer].filter((k) => KNOWN.test(k)).sort()) {
      const value = containerEnv[key]!;
      if (key === 'CUBE_URL') edits.push(setValue(['cube', 'url'], value));
      else if (key === 'TELEGRAM_CHATS') edits.push(setList(['telegram', 'chats'], config.telegram.chats));
      else if (key === 'XIAOMI_DEVICES') {
        for (const [id, dev] of Object.entries(parseXiaomiDevices(value))) edits.push(setValue(['xiaomi', 'devices', id], { name: dev.name, host: dev.host, ...(dev.kind === 'tv' ? { kind: 'tv' } : {}), ...(dev.mac ? { mac: dev.mac } : {}) }));
      } else if (key === 'PANEL_PASSWORD') writeFileSync(this.d.passwordFile, `${value}\n`, { mode: 0o600 });
      else if (key.startsWith('TUYA_KEY_')) saveEnvValue(this.d.envPath, key, quoted(value));
      else saveEnvValue(this.d.envPath, key, value);
      moved.push(key);
      this.adopted.add(key);
    }
    if (edits.length) editConfigFile(config.configPath, ...edits);
    if (moved.length) this.d.event(`перенесено в настройки: ${moved.join(', ')} — теперь эти переменные можно убрать из контейнера`);
    return moved;
  }
}
