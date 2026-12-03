// Xiaomi devices from the command line:
//   npm run xiaomi -- discover [192.168.88.255]   who answers miIO on the network (ip and device id)
//   npm run xiaomi -- check                       every device from config.yaml (xiaomi.devices): model,
//                                                 values as rules see them, writable attributes, commands
// Tokens: XIAOMI_TOKEN_<ID> in .env next to config.yaml. Get them from the Mi Home account with
// https://github.com/PiotrMachowski/Xiaomi-cloud-tokens-extractor (you enter your Xiaomi login there yourself).
import { dirname, join } from 'node:path';
import { loadConfig } from '../config.ts';
import type { Device } from '../cube/normalize.ts';
import { discover, MiioDevice } from '../xiaomi/miio.ts';
import { buildProfile, loadSpec } from '../xiaomi/spec.ts';
import { XiaomiLink } from '../xiaomi/link.ts';
import { TV_KEYS } from '../xiaomi/tv.ts';

const [cmd = 'help', arg] = process.argv.slice(2);

async function main(): Promise<void> {
  if (cmd === 'discover') {
    const found = await discover(arg ?? '255.255.255.255');
    if (!found.length) console.log('Никто не ответил. Устройства в другой сети или выключены.');
    for (const f of found) console.log(`${f.host}  device id ${f.deviceId}`);
    return;
  }
  if (cmd === 'check') {
    const config = loadConfig(process.env.DOMOVOY_CONFIG ?? './config.yaml');
    const ids = Object.keys(config.xiaomi.devices);
    if (!ids.length) { console.log('В config.yaml нет xiaomi.devices.'); return; }
    const cacheDir = join(dirname(config.configPath), 'miot-specs');
    const seen = new Map<string, Device>();
    const link = new XiaomiLink({
      devices: config.xiaomi.devices, tokens: config.xiaomiTokens, cacheDir,
      sink: { upsertDevice: async (d) => { seen.set(d.id, d); } },
    });
    await link.pollAll();
    for (const s of link.status()) {
      const d = seen.get(`xiaomi:${s.id}`);
      console.log(`\n${s.name} (${s.id}, ${s.host})  ${s.online ? 'на связи' : 'НЕТ СВЯЗИ'}  ${s.model ?? ''}`);
      if (s.error) console.log(`    ${s.error}`);
      if (!s.online || !s.model) continue;
      if (config.xiaomi.devices[s.id]?.kind === 'tv') { console.log(`    command: ${TV_KEYS.join(', ')}`); continue; }
      for (const [k, v] of Object.entries(d?.attrs ?? {})) console.log(`    ${k} = ${JSON.stringify(v)}`);
      const profile = buildProfile(s.model, await loadSpec(s.model, cacheDir));
      const writable = profile.props.filter((p) => p.writable).map((p) => p.attr);
      if (writable.length) console.log(`    менять можно: ${writable.join(', ')}`);
      if (profile.actions.size) console.log(`    command: ${[...profile.actions.keys()].join(', ')}`);
    }
    console.log('\nВ правилах: device — имя как выше, attr — имя слева от «=», для команд attr: command.');
    return;
  }
  if (cmd === 'info' && arg) {
    const [host, token] = arg.split('@').reverse() as [string, string | undefined];
    const t = token ?? process.env.XIAOMI_TOKEN;
    if (!t) throw new Error('нужен токен: XIAOMI_TOKEN=… npm run xiaomi -- info <ip>');
    console.log(await new MiioDevice({ host, token: t }).call('miIO.info'));
    return;
  }
  console.log(`npm run xiaomi -- discover [broadcast]   кто в сети отвечает по miIO
npm run xiaomi -- check                 устройства из config.yaml: модель, значения, команды
XIAOMI_TOKEN=… npm run xiaomi -- info <ip>   модель и прошивка одного устройства`);
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
