import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { mergeEnv, parseEnvFile, saveEnvValue } from '../src/system/envfile.ts';
import { Settings } from '../src/system/settings.ts';

const BOT = `123456789:${'A'.repeat(35)}`;
const MI = '00112233445566778899aabbccddeeff';

function setup(fileEnv: Record<string, string> = {}, container: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'domovoy-set-'));
  const configPath = join(dir, 'config.yaml');
  const envPath = join(dir, '.env');
  writeFileSync(configPath, '# my house\ncube: { url: "http://192.168.1.5" }\n');
  for (const [k, v] of Object.entries(fileEnv)) saveEnvValue(envPath, k, v);
  const { env, fromContainer } = mergeEnv(parseEnvFile(envPath), container);
  const config = loadConfig(configPath, env);
  const applied: string[] = [];
  const events: string[] = [];
  const settings = new Settings({
    config, envPath, passwordFile: join(dir, 'panel-password.txt'), fromContainer, containerEnv: container,
    apply: {
      telegram: (t) => applied.push(`telegram:${t ? 'on' : 'off'}`),
      ai: (k) => applied.push(`ai:${k ? 'on' : 'off'}`),
      xiaomi: () => applied.push('xiaomi'),
      tuya: () => applied.push('tuya'),
      password: () => applied.push('password'),
      place: () => applied.push('place'),
    },
    telegramBot: () => null, aiEnabled: () => !!config.anthropicKey, xiaomiStatus: () => [], event: (t) => events.push(t),
  });
  return { dir, configPath, envPath, config, settings, applied, events, env: () => parseEnvFile(envPath), yaml: () => readFileSync(configPath, 'utf8') };
}

test('.env: values replaced, removed, kept private; the container wins', () => {
  const s = setup({ A_KEY: 'one', B_KEY: '"quoted"' });
  saveEnvValue(s.envPath, 'A_KEY', 'two');
  assert.deepEqual(s.env(), { B_KEY: 'quoted', A_KEY: 'two' });
  saveEnvValue(s.envPath, 'A_KEY', null);
  assert.deepEqual(s.env(), { B_KEY: 'quoted' });
  assert.equal(statSync(s.envPath).mode & 0o777, 0o600);
  assert.throws(() => saveEnvValue(s.envPath, 'bad key', 'x'), /странное имя/);
  assert.throws(() => saveEnvValue(s.envPath, 'A_KEY', 'a\nB=1'), /одна строка/);
  const { env, fromContainer } = mergeEnv({ X: 'file', Y: 'file' }, { X: 'container', Z: '' });
  assert.equal(env.X, 'container');
  assert.equal(env.Y, 'file');
  assert.deepEqual([...fromContainer], ['X']);
});

test('settings: Telegram token and Claude key go to .env and apply at once', () => {
  const s = setup();
  assert.throws(() => s.settings.setTelegramToken('nope'), /@BotFather/);
  s.settings.setTelegramToken(BOT);
  assert.equal(s.env().TELEGRAM_BOT_TOKEN, BOT);
  assert.equal(s.config.telegramToken, BOT);
  s.settings.setAnthropic(`sk-ant-${'x'.repeat(30)}`, undefined);
  assert.ok(s.settings.overview().ai.hasKey);
  s.settings.setTelegramToken(null);
  assert.equal(s.env().TELEGRAM_BOT_TOKEN, undefined);
  assert.deepEqual(s.applied, ['telegram:on', 'ai:on', 'telegram:off']);
  assert.ok(!s.yaml().includes(BOT), 'secrets never reach config.yaml');
});

test('settings: Xiaomi devices in config.yaml, their tokens in .env', () => {
  const s = setup();
  assert.throws(() => s.settings.saveXiaomi('Bad Id', { name: 'x', host: '1.2.3.4' }), /латиница/);
  assert.throws(() => s.settings.saveXiaomi('hum', { name: 'Увлажнитель', host: '1.2.3.4' }, 'short'), /32 шестнадцатеричных/);
  s.settings.saveXiaomi('hum', { name: 'Увлажнитель', host: '192.168.1.50' }, MI.toUpperCase());
  s.settings.saveXiaomi('tv', { name: 'Телевизор', host: '192.168.1.51', kind: 'tv' });
  assert.match(s.yaml(), /# my house/, 'comments survive');
  assert.match(s.yaml(), /hum:\s*\n\s*name: Увлажнитель\s*\n\s*host: 192\.168\.1\.50/);
  assert.equal(s.env().XIAOMI_TOKEN_HUM, MI);
  const again = loadConfig(s.configPath, s.env());
  assert.equal(again.xiaomi.devices.tv!.kind, 'tv');
  assert.equal(again.xiaomiTokens.hum, MI);
  const o = s.settings.overview().xiaomi.devices;
  assert.deepEqual(o.map((d) => [d.id, d.hasToken]), [['hum', true], ['tv', true]]);
  s.settings.saveXiaomi('hum', { name: 'Увлажнитель в спальне', host: '192.168.1.50' }); // token kept
  assert.equal(s.env().XIAOMI_TOKEN_HUM, MI);
  s.settings.removeXiaomi('hum');
  assert.equal(s.env().XIAOMI_TOKEN_HUM, undefined);
  assert.doesNotMatch(s.yaml(), /hum:/);
  assert.equal(s.applied.filter((a) => a === 'xiaomi').length, 4);
});

test('settings: Tuya devices in config.yaml, their local_key in .env (any characters survive)', () => {
  const s = setup();
  const key = `"a#b'c d|e$f{g}h"`.slice(0, 16);
  assert.equal(key.length, 16);
  assert.throws(() => s.settings.saveTuya('lamp', { name: 'Лампа', host: '192.168.1.60', deviceId: 'bf0123456789abcdef', version: '3.3' }, 'short'), /16 знаков/);
  assert.throws(() => s.settings.saveTuya('lamp', { name: 'Лампа', host: '192.168.1.60', deviceId: 'bf0123456789abcdef', version: '3.2' }), /3\.1, 3\.3/);
  s.settings.saveTuya('lamp', { name: 'Лампа', host: '192.168.1.60', deviceId: 'bf0123456789abcdef', version: '3.4' }, key);
  assert.equal(s.env().TUYA_KEY_LAMP, key);
  assert.equal(s.config.tuyaKeys.lamp, key);
  assert.equal(loadConfig(s.configPath, s.env()).tuyaKeys.lamp, key, 'read back after a restart');
  assert.deepEqual(loadConfig(s.configPath, s.env()).tuya.devices.lamp, { name: 'Лампа', host: '192.168.1.60', device_id: 'bf0123456789abcdef', version: '3.4' });
  assert.deepEqual(s.settings.overview().tuya.devices.map((d) => [d.id, d.hasKey, d.version]), [['lamp', true, '3.4']]);
  s.settings.saveTuya('lamp', { name: 'Лампа на кухне', host: '192.168.1.60', deviceId: 'bf0123456789abcdef', version: '3.4' }); // key kept
  assert.equal(s.env().TUYA_KEY_LAMP, key);
  s.settings.removeTuya('lamp');
  assert.equal(s.env().TUYA_KEY_LAMP, undefined);
  assert.equal(loadConfig(s.configPath, s.env()).tuya.devices.lamp, undefined);
  assert.deepEqual(s.applied, ['tuya', 'tuya', 'tuya']);
});

test('settings: Tuya groups — saved, checked, and a removed lamp leaves its group', () => {
  const s = setup();
  const lamp = (n: number) => s.settings.saveTuya(`zal_${n}`, { name: `Зал — лампа ${n}`, host: `192.168.1.6${n}`, deviceId: `bf0123456789abcde${n}`, version: '3.5' }, '0123456789abcdef');
  for (const n of [1, 2, 3]) lamp(n);
  assert.throws(() => s.settings.saveTuyaGroup('lustra', { name: 'Люстра', devices: ['zal_1'] }), /хотя бы 2/);
  assert.throws(() => s.settings.saveTuyaGroup('zal_1', { name: 'Люстра', devices: ['zal_1', 'zal_2'] }), /занят устройством/);
  assert.throws(() => s.settings.saveTuyaGroup('lustra', { name: 'Люстра', devices: ['zal_1', 'nope'] }), /нет устройства/);
  s.settings.saveTuyaGroup('lustra', { name: 'Люстра', devices: ['zal_1', 'zal_2', 'zal_3'] });
  assert.throws(() => s.settings.saveTuyaGroup('other', { name: 'Ещё', devices: ['zal_3', 'zal_2'] }), /уже в группе «Люстра»/);
  lamp(0);
  assert.throws(() => s.settings.saveTuya('lustra', { name: 'x', host: '1.2.3.4', deviceId: 'bf0123456789abcdef', version: '3.5' }), /занят группой/);
  assert.deepEqual(loadConfig(s.configPath, s.env()).tuya.groups, { lustra: { name: 'Люстра', devices: ['zal_1', 'zal_2', 'zal_3'] } });
  assert.deepEqual(s.settings.overview().tuya.groups, [{ id: 'lustra', name: 'Люстра', devices: ['zal_1', 'zal_2', 'zal_3'], online: 0 }]);
  s.settings.removeTuya('zal_3');
  assert.deepEqual(loadConfig(s.configPath, s.env()).tuya.groups.lustra?.devices, ['zal_1', 'zal_2']);
  s.settings.removeTuya('zal_2');
  assert.deepEqual(loadConfig(s.configPath, s.env()).tuya.groups, {}, 'one lamp left: no group');
  s.settings.saveTuyaGroup('g', { name: 'Г', devices: ['zal_1', 'zal_0'] });
  s.settings.removeTuyaGroup('g');
  assert.deepEqual(Object.keys(loadConfig(s.configPath, s.env()).tuya.devices).sort(), ['zal_0', 'zal_1'], 'the lamps stay');
});

test('config: a Tuya group of unknown lamps is caught', () => {
  const s = setup();
  writeFileSync(s.configPath, 'tuya:\n  devices: { a: { name: A, host: 1.2.3.4, device_id: bf0123456789abcdef } }\n  groups: { g: { name: Г, devices: [a, b] } }\n');
  assert.throws(() => loadConfig(s.configPath, {}), /нет устройства Tuya «b»/);
});

test('settings: container variables are shown, guarded, and adopted into the files', () => {
  const container = {
    PATH: '/usr/bin', CUBE_URL: 'http://192.168.1.9', TELEGRAM_BOT_TOKEN: BOT, TELEGRAM_CHATS: '42',
    PANEL_PASSWORD: 'correct-horse', XIAOMI_DEVICES: 'vacuum=Пылесос@192.168.1.60', XIAOMI_TOKEN_VACUUM: MI,
  };
  const s = setup({}, container);
  const o = s.settings.overview();
  assert.deepEqual(o.container, ['CUBE_URL', 'PANEL_PASSWORD', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHATS', 'XIAOMI_DEVICES', 'XIAOMI_TOKEN_VACUUM']);
  assert.ok(o.telegram.fromContainer && o.password.fromContainer && o.xiaomi.fromContainer);
  assert.throws(() => s.settings.setTelegramToken(BOT), /Перенести в настройки/);
  assert.throws(() => s.settings.setPassword('another-one'), /PANEL_PASSWORD/);
  assert.throws(() => s.settings.saveXiaomi('tv', { name: 'ТВ', host: '1.2.3.4' }), /XIAOMI_DEVICES/);

  const moved = s.settings.adopt();
  assert.equal(moved.length, 6);
  assert.deepEqual(s.settings.overview().adopted, o.container);
  assert.equal(s.env().TELEGRAM_BOT_TOKEN, BOT);
  assert.equal(s.env().XIAOMI_TOKEN_VACUUM, MI);
  assert.equal(readFileSync(join(s.dir, 'panel-password.txt'), 'utf8').trim(), 'correct-horse');
  // Without the container's variables the files alone give the same settings.
  const alone = loadConfig(s.configPath, s.env());
  assert.equal(alone.cube.url, 'http://192.168.1.9');
  assert.deepEqual(alone.telegram.chats, [42]);
  assert.equal(alone.xiaomi.devices.vacuum!.name, 'Пылесос');
  assert.equal(alone.xiaomiTokens.vacuum, MI);
  assert.equal(alone.telegramToken, BOT);
});

test('settings: the panel password is checked and saved', () => {
  const s = setup();
  assert.throws(() => s.settings.setPassword('short'), /8 знаков/);
  s.settings.setPassword('long enough pw');
  assert.equal(readFileSync(join(s.dir, 'panel-password.txt'), 'utf8'), 'long enough pw\n');
  assert.deepEqual(s.applied, ['password']);
});

test('settings: the place goes to config.yaml, the same object everyone reads changes', () => {
  const s = setup();
  const held = s.config.location; // the engine and the weather hold this object
  assert.throws(() => s.settings.setPlace(91, 0), /широта/);
  assert.throws(() => s.settings.setPlace(0, Number.NaN), /долгота/);
  s.settings.setPlace(55.755826, 37.6173);
  assert.deepEqual(held, { lat: 55.7558, lon: 37.6173 });
  assert.match(s.yaml(), /location:/);
  assert.deepEqual(loadConfig(s.configPath, {}).location, { lat: 55.7558, lon: 37.6173 });
  assert.deepEqual(s.applied, ['place']);
  assert.deepEqual(s.settings.overview().place, { lat: 55.7558, lon: 37.6173, weather: null });
});
