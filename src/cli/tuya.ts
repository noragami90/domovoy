// Tuya devices from the command line:
//   npm run tuya -- scan [seconds]        who announces itself on the network: ip, device id, protocol version
//   npm run tuya -- check                 every device from config.yaml (tuya.devices): values as rules see them
//   npm run tuya -- set <id> <attr> <value>   e.g. set lamp brightness 40, set lamp color "#ff8800"
//   npm run tuya -- help                  where the local_key comes from
// Keys: TUYA_KEY_<ID> in .env next to config.yaml (or in the panel: Система → Tuya).
import { loadConfig } from '../config.ts';
import type { Device } from '../cube/normalize.ts';
import { TuyaLink, tuyaId } from '../tuya/link.ts';
import { scan } from '../tuya/protocol.ts';

const [cmd = 'help', ...args] = process.argv.slice(2);

const HELP = `npm run tuya -- scan [секунд]          кто из Tuya есть в сети: адрес, device_id, версия протокола
npm run tuya -- check                  устройства из config.yaml: что видят правила и сырые данные
npm run tuya -- set <id> <attr> <знач> например: set lamp power on · set lamp brightness 40 · set lamp color "#ff8800"

Ключ (local_key) у каждой лампы свой, устройство само его не отдаёт — он есть только в облаке Tuya.
Достать один раз:
  1. iot.tuya.com → зарегистрируйся (бесплатно) → Cloud → Development → Create Cloud Project
     (Industry: Smart Home, Development Method: Smart Home, Data Center — тот же регион, что у приложения;
     для России и Грузии обычно Central Europe).
  2. В проекте: Devices → Link App Account → Add App Account → отсканируй QR-код в Smart Life
     (Я → значок сканера вверху). Лампы появятся в списке.
  3. Ключи проще всего выгрузить tinytuya (Python):
       pip install tinytuya
       python -m tinytuya wizard
     Он спросит Access ID и Access Secret (Overview проекта) и регион, затем покажет у каждой лампы
     id, key (это local_key) и version.
  4. Впиши в панели: Система → Tuya → Добавить устройство (адрес и device_id — из scan).
Ключ меняется, если лампу удалить из приложения и добавить заново: тогда повтори шаг 3.`;

async function main(): Promise<void> {
  if (cmd === 'scan') {
    const seconds = Number(args[0] ?? 8) || 8;
    console.log(`Слушаю сеть ${seconds} с (лампы объявляют себя раз в несколько секунд)…`);
    const found = await scan(seconds);
    if (!found.length) { console.log('Никого. Лампы выключены, в другой сети, или порты 6666/6667 заняты другой программой.'); return; }
    let known: Record<string, { device_id: string }> = {};
    try { known = loadConfig(process.env.DOMOVOY_CONFIG ?? './config.yaml').tuya.devices; } catch { /* no config here */ }
    const byDevice = new Map(Object.entries(known).map(([id, d]) => [d.device_id, id]));
    for (const f of found.sort((a, b) => a.ip.localeCompare(b.ip, undefined, { numeric: true }))) {
      const mine = byDevice.get(f.id);
      console.log(`${f.ip.padEnd(16)} device_id ${f.id.padEnd(24)} версия ${f.version}${mine ? `   (в config.yaml: ${mine})` : ''}`);
    }
    return;
  }
  if (cmd === 'check' || cmd === 'set') {
    const config = loadConfig(process.env.DOMOVOY_CONFIG ?? './config.yaml');
    const ids = Object.keys(config.tuya.devices);
    if (!ids.length) { console.log('В config.yaml нет tuya.devices. Добавь в панели: Система → Tuya.'); return; }
    const seen = new Map<string, Device>();
    const link = new TuyaLink({ devices: config.tuya.devices, groups: config.tuya.groups, keys: config.tuyaKeys, missesOffline: 1, sink: { upsertDevice: async (d) => { seen.set(d.id, d); } } });
    if (cmd === 'set') {
      const [id, attr, raw] = args;
      if (!id || !attr || raw === undefined) throw new Error('нужно: set <id> <attr> <значение>');
      if (!config.tuya.devices[id] && !config.tuya.groups[id]) throw new Error(`нет «${id}» в tuya.devices и tuya.groups; есть: ${[...ids, ...Object.keys(config.tuya.groups)].join(', ')}`);
      await link.refresh(tuyaId(id));
      const value = /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : raw === 'true' ? true : raw === 'false' ? false : raw;
      await link.write(tuyaId(id), attr, value);
      const d = seen.get(tuyaId(id));
      console.log(`Готово: ${Object.entries(d?.attrs ?? {}).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}`);
      return;
    }
    await link.pollAll();
    for (const s of link.status()) {
      const d = seen.get(tuyaId(s.id));
      console.log(`\n${s.name} (${s.id}, ${s.host}, версия ${s.version})  ${s.online ? 'на связи' : 'НЕТ СВЯЗИ'}  ${s.kind ?? ''}`);
      if (s.error) console.log(`    ${s.error}`);
      if (!s.online) continue;
      for (const [k, v] of Object.entries(d?.attrs ?? {})) console.log(`    ${k} = ${JSON.stringify(v)}`);
      console.log(`    сырые данные: ${JSON.stringify(link.dps(tuyaId(s.id)))}`);
    }
    for (const g of link.groupStatus()) {
      console.log(`\nГруппа ${g.name} (${g.id}): ${g.devices.join(', ')} — на связи ${g.online} из ${g.devices.length}`);
      for (const [k, v] of Object.entries(seen.get(tuyaId(g.id))?.attrs ?? {})) console.log(`    ${k} = ${JSON.stringify(v)}`);
    }
    console.log('\nВ правилах: device — имя как выше, attr — имя слева от «=».');
    return;
  }
  console.log(HELP);
}

main().catch((e) => { console.error((e as Error).message); process.exitCode = 1; });
