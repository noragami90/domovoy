// Engine settings from config.yaml; secrets come from the environment (.env), never from the file.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

z.config(z.locales.ru()); // validation messages in Russian here too (also used before the rule schema loads)

const scalar = z.union([z.string(), z.number(), z.boolean()]);

const configSchema = z.object({
  timezone: z.string().default('Asia/Tbilisi'),
  // For sunrise and sunset; default — Tbilisi.
  location: z.object({ lat: z.number().min(-90).max(90), lon: z.number().min(-180).max(180) }).strict().default({ lat: 41.7151, lon: 44.8271 }),
  cube: z.object({ url: z.string().url() }).strict(),
  telegram: z.object({ chats: z.array(z.number().int()).default([]) }).strict().default({ chats: [] }),
  panel: z.object({
    enabled: z.boolean().default(true),
    port: z.number().int().min(1).max(65535).default(8080),
    host: z.string().default('0.0.0.0'),
  }).strict().default({ enabled: true, port: 8080, host: '0.0.0.0' }),
  rules_dir: z.string().default('./rules'),
  scenes_dir: z.string().default('./scenes'),
  // People for "who is home": each gets a variable home_<id>; "telegram" links a chat to /home and /away.
  people: z.record(z.string().regex(/^[a-z0-9_]+$/, 'id человека: латиница, цифры, _'), z.object({
    name: z.string().min(1),
    telegram: z.number().int().optional(),
  }).strict()).default({}),
  db: z.string().default('./data/domovoy.db'),
  vars: z.record(z.string(), z.object({
    label: z.string(),
    initial: scalar,
    // Choice variables (e.g. the home mode): only these values, shown as buttons.
    options: z.array(z.object({ value: z.string(), label: z.string() }).strict()).min(2).optional(),
  }).strict()).default({}),
  // Devices the engine must never control (for example, an AC that must not lose power).
  protected: z.array(z.string()).default([]),
  // Drafts of cards from plain words (Claude API). The key is ANTHROPIC_API_KEY in .env.
  ai: z.object({
    model: z.string().default('claude-opus-5-5'),
    effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).default('medium'),
  }).strict().default({ model: 'claude-opus-5-5', effort: 'medium' }),
  // Keyed by the device name in CUBE (the eWeLink app).
  devices: z.record(z.string(), z.object({
    // CUBE reports contact=true when the magnet is detected; for most door sensors that means closed.
    contact_true_means: z.enum(['closed', 'open']).default('closed'),
    label: z.string().trim().min(1).max(60).optional(), // the panel's own name; CUBE is not touched
    room: z.string().trim().min(1).max(40).optional(),
  }).strict()).default({}),
  // Xiaomi Wi-Fi devices over the local miIO protocol. Key: a short latin id; the token is
  // XIAOMI_TOKEN_<ID> in .env (from the Mi Home account: npm run xiaomi -- help). Name and room as for CUBE devices.
  xiaomi: z.object({
    poll_seconds: z.number().int().min(5).max(3600).default(30),
    devices: z.record(z.string().regex(/^[a-z0-9_]+$/, 'id устройства Xiaomi: латиница, цифры, _'), z.object({
      name: z.string().trim().min(1).max(60),
      host: z.string().trim().min(1),
      model: z.string().optional(), // known model skips asking the device (miIO.info)
      kind: z.enum(['miio', 'tv']).default('miio'), // tv: a Xiaomi TV, remote keys over HTTP, no token
      mac: z.string().trim().toLowerCase().regex(/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/, 'MAC вида aa:bb:cc:dd:ee:ff').optional(), // tv: Wake-on-LAN
    }).strict()).default({}),
  }).strict().default({ poll_seconds: 30, devices: {} }),
  // Tuya Wi-Fi devices (bulbs, plugs) over the local network. Key: a short latin id; the local_key is
  // TUYA_KEY_<ID> in .env (from the Tuya cloud once: npm run tuya -- help).
  tuya: z.object({
    poll_seconds: z.number().int().min(5).max(3600).default(30),
    devices: z.record(z.string().regex(/^[a-z0-9_]+$/, 'id устройства Tuya: латиница, цифры, _'), z.object({
      name: z.string().trim().min(1).max(60),
      host: z.string().trim().min(1),
      device_id: z.string().trim().regex(/^[A-Za-z0-9]{10,32}$/, 'device_id Tuya — латиница и цифры, как в приложении (bf…)'),
      version: z.enum(['3.1', '3.3', '3.4', '3.5']).default('3.3'),
    }).strict()).default({}),
    // Lamps that work as one (a chandelier): one more device, its commands go to all of them.
    groups: z.record(z.string().regex(/^[a-z0-9_]+$/, 'id группы Tuya: латиница, цифры, _'), z.object({
      name: z.string().trim().min(1).max(60),
      devices: z.array(z.string()).min(2, 'в группе хотя бы 2 устройства'),
    }).strict()).default({}),
  }).strict().superRefine((t, ctx) => {
    for (const [id, g] of Object.entries(t.groups)) {
      if (t.devices[id]) ctx.addIssue({ code: 'custom', path: ['groups', id], message: `id группы «${id}» уже занят устройством` });
      for (const m of g.devices) if (!t.devices[m]) ctx.addIssue({ code: 'custom', path: ['groups', id, 'devices'], message: `нет устройства Tuya «${m}»` });
    }
  }).default({ poll_seconds: 30, devices: {}, groups: {} }),
  // Rooms in the order they are shown.
  rooms: z.array(z.string().trim().min(1).max(40)).default([]),
}).strict();

export type Config = z.output<typeof configSchema> & {
  cubeToken: string | undefined;
  telegramToken: string | undefined;
  presenceToken: string | undefined;
  anthropicKey: string | undefined;
  anthropicWorkspace: string | undefined;
  xiaomiTokens: Record<string, string>; // XIAOMI_TOKEN_<ID> by device id
  tuyaKeys: Record<string, string>;     // TUYA_KEY_<ID> by device id
  configPath: string;
  cubeUrlFromEnv: boolean;  // CUBE_URL is set: the address is managed outside (docker-compose), the panel only shows it
  chatsFromEnv: boolean;
};

// For edits made from the panel: the same validation as at start; null when fine.
export function checkConfig(raw: unknown): string | null {
  const r = configSchema.safeParse(raw);
  return r.success ? null : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
}

// A TV may carry its MAC for Wake-on-LAN after a space: tv=Телевизор@192.168.88.143:tv aa:bb:cc:dd:ee:ff
export function parseXiaomiDevices(text: string): Record<string, { name: string; host: string; kind: 'miio' | 'tv'; mac?: string }> {
  const out: Record<string, { name: string; host: string; kind: 'miio' | 'tv'; mac?: string }> = {};
  for (const part of text.split(/[;\n]/).map((s) => s.trim()).filter(Boolean)) {
    const m = /^([a-z0-9_]+)\s*=\s*(.+?)\s*@\s*([^\s:@]+)(?::(tv|miio))?(?:\s+((?:[0-9a-fA-F]{2}[:-]){5}[0-9a-fA-F]{2}))?$/.exec(part);
    if (!m) throw new Error(`XIAOMI_DEVICES: не понял «${part}»; пример: vacuum=Пылесос@192.168.88.97;tv=Телевизор@192.168.88.143:tv aa:bb:cc:dd:ee:ff`);
    out[m[1]!] = { name: m[2]!, host: m[3]!, kind: (m[4] as 'tv' | 'miio' | undefined) ?? 'miio', ...(m[5] ? { mac: m[5].toLowerCase().replace(/-/g, ':') } : {}) };
  }
  return out;
}

export function loadConfig(path: string, env: NodeJS.ProcessEnv = process.env): Config {
  const raw = YAML.parse(readFileSync(path, 'utf8'));
  const result = configSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`${path}: настройки не прошли проверку\n${issues}`);
  }
  const base = dirname(resolve(path));
  const cfg = result.data;
  // Environment overrides, handy in containers: CUBE_URL, PANEL_PORT, TELEGRAM_CHATS=123,456.
  if (env.CUBE_URL) cfg.cube.url = env.CUBE_URL;
  if (env.PANEL_PORT && Number.isInteger(Number(env.PANEL_PORT))) cfg.panel.port = Number(env.PANEL_PORT);
  // XIAOMI_DEVICES=vacuum=Пылесос@192.168.88.97;tv=Телевизор@192.168.88.143:tv — for containers whose
  // config.yaml is out of reach (the CUBE Docker menu); adds to or replaces xiaomi.devices from the file.
  if (env.XIAOMI_DEVICES) Object.assign(cfg.xiaomi.devices, parseXiaomiDevices(env.XIAOMI_DEVICES));
  if (env.TELEGRAM_CHATS) {
    const chats = env.TELEGRAM_CHATS.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n !== 0);
    if (chats.length) cfg.telegram.chats = chats;
  }
  return {
    ...cfg,
    rules_dir: resolve(base, cfg.rules_dir),
    scenes_dir: resolve(base, cfg.scenes_dir),
    db: cfg.db === ':memory:' ? cfg.db : resolve(base, cfg.db),
    cubeToken: env.CUBE_TOKEN || undefined,
    telegramToken: env.TELEGRAM_BOT_TOKEN || undefined,
    presenceToken: env.PRESENCE_TOKEN || undefined,
    anthropicKey: env.ANTHROPIC_API_KEY || undefined,
    anthropicWorkspace: env.ANTHROPIC_WORKSPACE_ID || undefined,
    xiaomiTokens: Object.fromEntries(Object.keys(cfg.xiaomi.devices).flatMap((id) => {
      const t = env[`XIAOMI_TOKEN_${id.toUpperCase()}`]?.trim();
      return t ? [[id, t]] : [];
    })),
    tuyaKeys: Object.fromEntries(Object.keys(cfg.tuya.devices).flatMap((id) => {
      const k = env[`TUYA_KEY_${id.toUpperCase()}`];
      return k ? [[id, k]] : [];
    })),
    configPath: resolve(path),
    cubeUrlFromEnv: !!env.CUBE_URL,
    chatsFromEnv: !!env.TELEGRAM_CHATS,
  };
}
