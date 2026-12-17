// "Система" tab: CUBE address and token, Telegram bot and chats, the Claude key, the place (sun, weather), Xiaomi devices, rooms and own names, protected devices and door
// sensors, backups, the engine log, and how to reach the panel from outside and from the phone's home screen.
// One column of sections of the same width, like a settings screen; chips on top jump to a section.
import { ago, api, clock, fill, h } from './dom.js';
import { icon } from './icons.js';

const size = (n) => (n > 1_048_576 ? `${(n / 1_048_576).toFixed(1).replace('.', ',')} МБ` : `${Math.max(1, Math.round(n / 1024))} КБ`);
const SECTIONS = [['cube', 'CUBE'], ['telegram', 'Telegram'], ['ai', 'Claude'], ['place', 'Место'], ['xiaomi', 'Xiaomi'], ['tuya', 'Tuya'], ['rooms', 'Комнаты и имена'], ['devices', 'Устройства'], ['backups', 'Резервные копии'], ['access', 'Доступ'], ['log', 'Лог']];

// A section: an icon in a circle, the title and, on the right, how it is doing.
const section = (id, ic, title, status, ...body) => h('section', { class: 'card sys-card', id: `sys-${id}` },
  h('header', { class: 'sys-head' }, h('span', { class: 'sys-ic' }, icon(ic)), h('h3', { class: 'sys-title' }, title),
    status ? h('span', { class: `sys-pill ${status[0]}` }, status[1]) : null),
  ...body);
const sub = (text) => h('h4', { class: 'sys-sub' }, text);
const hint = (text) => h('p', { class: 'muted sys-hint' }, text);
const field = (label, ...rest) => h('div', { class: 'sys-field' }, h('span', { class: 'sys-label' }, label), ...rest);

export function createSystem(root, { onError, toast }) {
  let data = null;
  let armed = null;      // a two-step button waiting for the second press: 'restart', 'restore:<name>', 'chat:<id>'
  let restored = null;   // the result of the last restore (offers a restart)

  const run = (fn, ok) => async (...args) => {
    try { await fn(...args); if (ok) toast(ok, 'notice'); await load(); } catch (e) { onError(e); }
  };
  const twoStep = (key, label, confirm, fn, cls = 'btn') => h('button', {
    class: armed === key ? 'btn danger' : cls,
    onclick: () => {
      if (armed !== key) { armed = key; render(); setTimeout(() => { if (armed === key) { armed = null; render(); } }, 4000); return; }
      armed = null;
      void fn();
    },
  }, armed === key ? confirm : label);

  function cubeCard() {
    const c = data.cube;
    const url = h('input', { type: 'url', class: 'sys-input', value: c.url, disabled: c.urlFromEnv, 'aria-label': 'Адрес CUBE' });
    const t = c.token;
    return section('cube', 'cube', 'CUBE', c.connected ? ['ok', `на связи с ${clock(c.since)}`] : ['bad', 'нет связи'],
      !c.connected && c.detail ? h('p', { class: 'ed-issue sys-line' }, c.detail) : null,
      c.bridge ? hint([c.bridge.name, c.bridge.fw_version && `прошивка ${c.bridge.fw_version}`, c.bridge.ip].filter(Boolean).join(' · ')) : null,
      field('Адрес', url, c.urlFromEnv ? null : h('button', { class: 'btn', onclick: run(async () => { const r = await api('/api/system/cube', { url: url.value }); toast(`Подключаюсь: ${r.bridge.name ?? 'CUBE'}`, 'notice'); }) }, 'Подключить')),
      field('Токен', h('span', { class: 'sys-value' }, c.hasToken ? 'есть' : 'нет'),
        c.urlFromEnv ? null : h('button', { class: c.hasToken ? 'btn' : 'btn primary', disabled: t.state === 'waiting', onclick: run(() => api('/api/system/cube/token', {})) }, c.hasToken ? 'Получить новый' : 'Получить токен')),
      field('События', h('span', { class: 'sys-value' }, `${c.events}${c.lastEventAt ? `, последнее ${ago(c.lastEventAt)} назад` : ''} · переподключений: ${c.reconnects}`)),
      t.state === 'waiting' ? h('p', { class: 'sys-wait' }, `Открой веб-консоль CUBE (${c.url}) — там появится окно с запросом доступа для «domovoy». Нажми «Готово». Жду до ${clock(t.until)}.`) : null,
      t.state === 'done' ? h('p', { class: 'ed-ok' }, 'Токен получен и сохранён в .env — движок подключился.') : null,
      t.state === 'failed' ? h('p', { class: 'ed-issue' }, `Токен не получен: ${t.error}`) : null,
      c.urlFromEnv ? hint(`${c.simulator ? 'Сейчас это симулятор: адрес' : 'Адрес'} задан переменной контейнера CUBE_URL. Нажми «Перенести в настройки» вверху страницы и убери переменную — дальше адрес и токен задаются здесь.`) : null);
  }

  function telegramCard() {
    const t = data.telegram;
    const person = (chat) => h('select', {
      'aria-label': 'Чей чат', onchange: run(async (e) => {
        const before = t.people.find((p) => p.telegram === chat.id);
        if (before && before.id !== e.target.value) await api(`/api/system/people/${encodeURIComponent(before.id)}`, { chat: null });
        if (e.target.value) await api(`/api/system/people/${encodeURIComponent(e.target.value)}`, { chat: chat.id });
      }, 'Сохранено'),
    }, h('option', { value: '' }, 'чей — не указано'), t.people.map((p) => h('option', { value: p.id, selected: chat.person === p.id }, p.name)));
    const s = data.settings?.telegram ?? { hasToken: t.enabled, fromContainer: false };
    const tokenField = () => {
      if (s.fromContainer) return field('Токен бота', h('span', { class: 'sys-value' }, 'задан в контейнере'));
      const input = h('input', { type: 'password', class: 'sys-input', autocomplete: 'off', placeholder: s.hasToken ? 'сохранён — вставь новый, чтобы заменить' : '123456789:AA…', 'aria-label': 'Токен бота' });
      return field('Токен бота', input, h('span', { class: 'sys-actions' },
        h('button', { class: s.hasToken ? 'btn' : 'btn primary', onclick: run(async () => { if (input.value.trim()) await api('/api/system/telegram/token', { token: input.value }); }, 'Токен сохранён, бот перезапущен') }, 'Сохранить'),
        s.hasToken ? twoStep('tg:off', 'Отключить', 'Точно?', run(() => api('/api/system/telegram/token', { token: null }), 'Бот отключён')) : null));
    };
    return section('telegram', 'send', 'Telegram', t.enabled ? ['ok', t.bot ? `@${t.bot}` : 'бот на связи'] : ['bad', 'бот не подключён'],
      tokenField(),
      s.hasToken ? null : hint('Создай бота у @BotFather (/newbot), скопируй токен вида 123456789:AA… и вставь его сюда — бот запустится сразу.'),
      sub('Чаты, которые получают уведомления и могут командовать'),
      t.chats.length ? h('ul', { class: 'sys-list' }, t.chats.map((c) => h('li', { class: 'sys-item' },
        h('code', {}, String(c.id)), person(c),
        t.fromEnv ? null : twoStep(`chat:${c.id}`, 'Убрать', 'Точно убрать?', run(() => api('/api/system/telegram/chat', { id: c.id, add: false }), 'Чат убран'))))) : hint('Пока ни одного.'),
      t.pending.length ? sub('Написали боту, но их нет в списке') : null,
      t.pending.length ? h('ul', { class: 'sys-list' }, t.pending.map((p) => h('li', { class: 'sys-item' },
        h('span', { class: 'sys-grow' }, `${p.name}${p.username ? ` (@${p.username})` : ''} · ${clock(p.at)}`),
        t.fromEnv ? null : h('button', { class: 'btn primary', onclick: run(() => api('/api/system/telegram/chat', { id: p.id, add: true }), 'Чат добавлен') }, 'Добавить')))) : null,
      t.fromEnv ? hint('Чаты заданы переменной контейнера TELEGRAM_CHATS — нажми «Перенести в настройки» вверху страницы.') : t.enabled ? hint('Новый человек пишет боту /start — его чат появится здесь с кнопкой «Добавить».') : null);
  }

  // Variables still set in the container (CUBE Docker menu): they win over the panel until moved.
  function containerBanner() {
    const vars = data.settings?.container ?? [];
    if (!vars.length) return null;
    const left = vars.filter((v) => !data.settings.adopted.includes(v));
    if (!left.length) return h('section', { class: 'card sys-card sys-banner' },
      h('p', { class: 'ed-ok sys-line' }, 'Значения перенесены в настройки.'),
      hint(`Теперь удали переменные в настройках дополнения «Домовой» в CUBE (${vars.join(', ')}) и перезапусти контейнер — после этого всё правится здесь. Порт и папку /data не трогай.`));
    return h('section', { class: 'card sys-card sys-banner' },
      h('p', { class: 'sys-line' }, h('b', {}, 'Часть настроек задана переменными контейнера: '), vars.join(', '), '. Пока они там, панель их не меняет.'),
      hint('«Перенести в настройки» сохранит эти значения здесь (файлы в /data). Потом удали переменные в настройках дополнения в CUBE и перезапусти контейнер — дальше всё правится в панели.'),
      h('div', { class: 'sys-actions' }, h('button', { class: 'btn primary', onclick: run(async () => {
        const r = await api('/api/system/adopt', {});
        toast(`Перенесено: ${r.moved.length}. Теперь удали эти переменные в CUBE.`, 'notice');
      }) }, 'Перенести в настройки')));
  }

  function aiCard() {
    const a = data.settings?.ai;
    if (!a) return null;
    const key = h('input', { type: 'password', class: 'sys-input', autocomplete: 'off', disabled: a.fromContainer, placeholder: a.fromContainer ? 'задан в контейнере' : a.hasKey ? 'сохранён — вставь новый, чтобы заменить' : 'sk-ant-…', 'aria-label': 'Ключ Claude' });
    const ws = h('input', { type: 'text', class: 'sys-input', value: a.workspace ?? '', placeholder: 'не обязательно', 'aria-label': 'Рабочее пространство' });
    return section('ai', 'sparkle', 'Claude', a.enabled ? ['ok', a.model] : ['', 'выключено'],
      hint('Ключ нужен для черновиков правил и сцен из обычных слов. Его выдаёт console.anthropic.com → API Keys.'),
      field('Ключ', key, a.fromContainer ? null : h('span', { class: 'sys-actions' },
        h('button', { class: a.hasKey ? 'btn' : 'btn primary', onclick: run(async () => { if (key.value.trim()) await api('/api/system/ai', { key: key.value }); }, 'Ключ сохранён') }, 'Сохранить'),
        a.hasKey ? twoStep('ai:off', 'Убрать', 'Точно?', run(() => api('/api/system/ai', { key: null }), 'Черновики выключены')) : null)),
      field('Workspace', ws, h('button', { class: 'btn', onclick: run(() => api('/api/system/ai', { workspace: ws.value || null }), 'Сохранено') }, 'Сохранить')));
  }

  // Where the house is: sunrise and sunset in rules, the outdoor weather on the home screen (Open-Meteo).
  function placeCard() {
    const p = data.settings?.place;
    if (!p) return null;
    const w = p.weather;
    const coord = (v, label) => h('input', { type: 'text', inputmode: 'decimal', class: 'sys-input sys-coord', value: String(v), 'aria-label': label });
    const lat = coord(p.lat, 'Широта');
    const lon = coord(p.lon, 'Долгота');
    const read = (el) => Number(el.value.trim().replace(',', '.'));
    return section('place', 'globe', 'Место и погода', w ? ['ok', `${Math.round(w.temperature)}°, ${w.text}`] : ['', 'погоды пока нет'],
      hint('Координаты дома: по ним считаются закат и восход в правилах и берётся погода на улице (Open-Meteo, без ключа). Их видно в Яндекс/Google Картах — нажми на дом.'),
      field('Координаты', h('span', { class: 'sys-actions sys-coords' }, lat, lon),
        h('button', { class: 'btn', onclick: run(() => api('/api/system/place', { lat: read(lat), lon: read(lon) }), 'Место сохранено') }, 'Сохранить')),
      w ? field('Погода', h('span', { class: 'sys-value' }, `${String(w.temperature).replace('.', ',')}°, ${w.text}${w.humidity !== null ? `, влажность ${w.humidity}%` : ''} · обновлено ${clock(w.updatedAt)}`)) : null,
      hint('Для правил есть устройство «Погода»: temperature, humidity, condition (clear, partly, cloudy, fog, drizzle, rain, snow, storm), daylight, temperature_min, temperature_max.'));
  }

  let xiaomiEdit = null; // id being edited, '' for a new device
  function xiaomiCard() {
    const x = data.settings?.xiaomi;
    if (!x) return null;
    const online = x.devices.filter((d) => d.online).length;
    const form = (d) => {
      const isNew = !d;
      const id = h('input', { type: 'text', class: 'sys-input', value: d?.id ?? '', disabled: !isNew, placeholder: 'vacuum', 'aria-label': 'id (латиница)' });
      const name = h('input', { type: 'text', class: 'sys-input', value: d?.name ?? '', placeholder: 'Пылесос', 'aria-label': 'Имя' });
      const host = h('input', { type: 'text', class: 'sys-input', value: d?.host ?? '', placeholder: '192.168.1.50', 'aria-label': 'IP-адрес' });
      const kind = h('select', { 'aria-label': 'Тип' }, h('option', { value: 'miio', selected: d?.kind !== 'tv' }, 'Mi Home (miIO)'), h('option', { value: 'tv', selected: d?.kind === 'tv' }, 'Телевизор Xiaomi'));
      const token = h('input', { type: 'password', class: 'sys-input', autocomplete: 'off', disabled: d?.tokenFromContainer, placeholder: d?.tokenFromContainer ? 'задан в контейнере' : d?.hasToken ? 'сохранён — оставь пустым' : '32 символа 0-9a-f', 'aria-label': 'Токен' });
      const mac = h('input', { type: 'text', class: 'sys-input', value: d?.mac ?? '', placeholder: 'aa:bb:cc:dd:ee:ff', 'aria-label': 'MAC (телевизор)' });
      const save = run(async () => {
        await api('/api/system/xiaomi', { id: id.value.trim(), name: name.value, host: host.value, kind: kind.value, ...(kind.value === 'tv' ? { mac: mac.value.trim() || null } : {}), ...(token.value.trim() ? { token: token.value } : {}) });
        xiaomiEdit = null;
      }, 'Сохранено, опрашиваю устройство');
      return h('div', { class: 'sys-xform' },
        field('id', id), field('Имя', name), field('Адрес', host), field('Тип', kind), field('Токен', token), field('MAC', mac),
        hint('Токен — для пылесоса, увлажнителя и других устройств Mi Home (телевизору не нужен). Его можно достать из аккаунта Mi Home: npm run xiaomi -- help.'),
        hint('MAC — только телевизору: чтобы включать его по сети (Wake-on-LAN). На телевизоре включи «Включение по сети» или сетевой режим ожидания.'),
        h('div', { class: 'sys-actions' }, h('button', { class: 'btn primary', onclick: save }, 'Сохранить'),
          h('button', { class: 'btn', onclick: () => { xiaomiEdit = null; render(); } }, 'Отмена')));
    };
    const status = (d) => (d.online ? `в сети${d.model ? ` · ${d.model}` : ''}` : d.error ?? 'не отвечает');
    return section('xiaomi', 'plug', 'Xiaomi', x.devices.length ? [online === x.devices.length ? 'ok' : 'bad', `в сети ${online} из ${x.devices.length}`] : ['', 'нет устройств'],
      hint('Пылесос, увлажнитель, телевизор и другие устройства Xiaomi в той же сети: управление напрямую, без облака. Появляются в панели и в правилах рядом с устройствами CUBE.'),
      x.devices.length ? h('ul', { class: 'sys-list' }, x.devices.map((d) => h('li', { class: 'sys-xdev' },
        xiaomiEdit === d.id ? form(d) : h('div', { class: 'sys-item' },
          h('span', { class: 'sys-grow' }, h('b', {}, d.name), h('span', { class: 'muted' }, ` · ${d.host} · `), h('span', { class: d.online ? 'muted' : 'ed-issue' }, status(d))),
          x.fromContainer ? null : h('button', { class: 'btn', onclick: () => { xiaomiEdit = d.id; render(); } }, 'Изменить'),
          x.fromContainer ? null : twoStep(`xiaomi:${d.id}`, 'Убрать', 'Точно убрать?', run(() => api('/api/system/xiaomi/remove', { id: d.id }), 'Убрано')))))) : null,
      x.fromContainer ? hint('Список задан переменной контейнера XIAOMI_DEVICES — нажми «Перенести в настройки» вверху страницы.')
        : xiaomiEdit === '' ? form(null) : h('div', { class: 'sys-actions' }, h('button', { class: 'btn', onclick: () => { xiaomiEdit = ''; render(); } }, 'Добавить устройство')),
      cloudBlock(x.cloud));
  }

  // Tuya Wi-Fi bulbs and plugs: address, device id, protocol version and the local_key, all from npm run tuya.
  let tuyaEdit = null; // id being edited, '' for a new device
  let groupEdit = null; // the same for a group of lamps
  function tuyaCard() {
    const t = data.settings?.tuya;
    if (!t) return null;
    const online = t.devices.filter((d) => d.online).length;
    const form = (d) => {
      const isNew = !d;
      const id = h('input', { type: 'text', class: 'sys-input', value: d?.id ?? '', disabled: !isNew, placeholder: 'lamp_kitchen', 'aria-label': 'id (латиница)' });
      const name = h('input', { type: 'text', class: 'sys-input', value: d?.name ?? '', placeholder: 'Лампа на кухне', 'aria-label': 'Имя' });
      const host = h('input', { type: 'text', class: 'sys-input', value: d?.host ?? '', placeholder: '192.168.1.60', 'aria-label': 'IP-адрес' });
      const devId = h('input', { type: 'text', class: 'sys-input', value: d?.deviceId ?? '', placeholder: 'bf1234…', 'aria-label': 'device_id' });
      const version = h('select', { 'aria-label': 'Версия протокола' }, ['3.1', '3.3', '3.4', '3.5'].map((v) => h('option', { value: v, selected: (d?.version ?? '3.3') === v }, v)));
      const key = h('input', { type: 'password', class: 'sys-input', autocomplete: 'off', disabled: d?.keyFromContainer, placeholder: d?.keyFromContainer ? 'задан в контейнере' : d?.hasKey ? 'сохранён — оставь пустым' : '16 знаков', 'aria-label': 'local_key' });
      const save = run(async () => {
        await api('/api/system/tuya', { id: id.value.trim(), name: name.value, host: host.value, deviceId: devId.value, version: version.value, ...(key.value.trim() ? { key: key.value } : {}) });
        tuyaEdit = null;
      }, 'Сохранено, опрашиваю устройство');
      return h('div', { class: 'sys-xform' },
        field('id', id), field('Имя', name), field('Адрес', host), field('device_id', devId), field('Версия', version), field('local_key', key),
        hint('Адрес, device_id и версию показывает npm run tuya -- scan. local_key — из облака Tuya, один раз: npm run tuya -- help. Лучше закрепить за лампой постоянный IP в роутере.'),
        h('div', { class: 'sys-actions' }, h('button', { class: 'btn primary', onclick: save }, 'Сохранить'),
          h('button', { class: 'btn', onclick: () => { tuyaEdit = null; render(); } }, 'Отмена')));
    };
    const status = (d) => (d.online ? `в сети${d.kind ? ` · ${d.kind}` : ''}` : d.error ?? 'не отвечает');
    return section('tuya', 'light', 'Tuya', t.devices.length ? [online === t.devices.length ? 'ok' : 'bad', `в сети ${online} из ${t.devices.length}`] : ['', 'нет устройств'],
      hint('Лампы и розетки Tuya (Smart Life) в той же сети: управление напрямую, без облака. Появляются в панели и в правилах: power, brightness, color_temp, color.'),
      t.devices.length ? h('ul', { class: 'sys-list' }, t.devices.map((d) => h('li', { class: 'sys-xdev' },
        tuyaEdit === d.id ? form(d) : h('div', { class: 'sys-item' },
          h('span', { class: 'sys-grow' }, h('b', {}, d.name), h('span', { class: 'muted' }, ` · ${d.host} · ${d.version} · `), h('span', { class: d.online ? 'muted' : 'ed-issue' }, status(d))),
          h('button', { class: 'btn', onclick: () => { tuyaEdit = d.id; render(); } }, 'Изменить'),
          twoStep(`tuya:${d.id}`, 'Убрать', 'Точно убрать?', run(() => api('/api/system/tuya/remove', { id: d.id }), 'Убрано')))))) : null,
      tuyaEdit === '' ? form(null) : h('div', { class: 'sys-actions' }, h('button', { class: 'btn', onclick: () => { tuyaEdit = ''; render(); } }, 'Добавить устройство')),
      t.devices.length >= 2 ? tuyaGroups(t) : null);
  }

  // Lamps that work as one (a chandelier): one tile on the home screen, a command goes to all of them.
  function tuyaGroups(t) {
    const groups = t.groups ?? [];
    const nameOf = (id) => t.devices.find((d) => d.id === id)?.name ?? id;
    const form = (g) => {
      const isNew = !g;
      const id = h('input', { type: 'text', class: 'sys-input', value: g?.id ?? '', disabled: !isNew, placeholder: 'lustra_zal', 'aria-label': 'id группы (латиница)' });
      const name = h('input', { type: 'text', class: 'sys-input', value: g?.name ?? '', placeholder: 'Люстра в зале', 'aria-label': 'Имя группы' });
      const busy = new Map(groups.filter((x) => x.id !== g?.id).flatMap((x) => x.devices.map((m) => [m, x.name])));
      const boxes = t.devices.map((d) => ({ d, box: h('input', { type: 'checkbox', checked: g?.devices.includes(d.id) ?? false, disabled: busy.has(d.id) }) }));
      const save = run(async () => {
        await api('/api/system/tuya/group', { id: id.value.trim(), name: name.value, devices: boxes.filter((x) => x.box.checked).map((x) => x.d.id) });
        groupEdit = null;
      }, 'Группа сохранена');
      return h('div', { class: 'sys-xform' },
        field('id', id), field('Имя', name),
        h('ul', { class: 'sys-list' }, boxes.map(({ d, box }) => h('li', { class: 'sys-item' }, h('label', { class: 'sys-check' }, box, d.name,
          busy.has(d.id) ? h('span', { class: 'muted' }, ` · уже в «${busy.get(d.id)}»`) : null)))),
        hint('Группа — отдельное устройство с этим именем: в панели вместо её ламп одна плитка, в правилах — одно устройство. Лампы остаются и сами по себе.'),
        h('div', { class: 'sys-actions' }, h('button', { class: 'btn primary', onclick: save }, 'Сохранить'),
          h('button', { class: 'btn', onclick: () => { groupEdit = null; render(); } }, 'Отмена')));
    };
    return [
      sub('Группы — несколько ламп как одна'),
      groups.length ? h('ul', { class: 'sys-list' }, groups.map((g) => h('li', { class: 'sys-xdev' },
        groupEdit === g.id ? form(g) : h('div', { class: 'sys-item' },
          h('span', { class: 'sys-grow' }, h('b', {}, g.name), h('span', { class: 'muted' }, ` · ${g.devices.map(nameOf).join(', ')} · `),
            h('span', { class: g.online === g.devices.length ? 'muted' : 'ed-issue' }, `в сети ${g.online} из ${g.devices.length}`)),
          h('button', { class: 'btn', onclick: () => { groupEdit = g.id; render(); } }, 'Изменить'),
          twoStep(`tuyagroup:${g.id}`, 'Убрать', 'Точно убрать?', run(() => api('/api/system/tuya/group/remove', { id: g.id }), 'Группа убрана, лампы остались')))))) : null,
      groupEdit === '' ? form(null) : h('div', { class: 'sys-actions' }, h('button', { class: 'btn', onclick: () => { groupEdit = ''; render(); } }, 'Объединить лампы')),
    ];
  }

  // The Xiaomi cloud: only for the vacuum's map picture. Sign-in by QR in Mi Home, no password here.
  function cloudBlock(c) {
    if (!c) return null;
    const login = run(() => api('/api/system/xiaomi/cloud/qr', {}));
    const until = c.expires ? new Date(c.expires).toLocaleDateString('ru-RU') : null;
    return h('div', { class: 'sys-cloud' },
      h('h4', { class: 'sys-sub' }, 'Облако Xiaomi — для карты пылесоса'),
      c.state === 'on' ? [
        h('div', { class: 'sys-item' },
          h('span', { class: 'sys-grow' }, h('b', {}, 'Вход выполнен'), h('span', { class: 'muted' }, ` · аккаунт ${c.userId}${c.server ? ` · регион ${c.server}` : ''}${until ? ` · до ${until}` : ''}`)),
          twoStep('cloud:out', 'Выйти', 'Точно выйти?', run(() => api('/api/system/xiaomi/cloud/logout', {}), 'Вышли из облака'))),
        hint('Карта пылесоса появится на его странице. Управление по-прежнему идёт напрямую по сети, облако нужно только для картинки.'),
      ] : c.state === 'waiting' ? [
        h('div', { class: 'sys-qr' },
          h('img', { src: c.qr, alt: 'QR-код для входа в Mi Home', width: '200', height: '200' }),
          h('ol', { class: 'sys-steps' },
            h('li', {}, 'Открой Mi Home на телефоне → «Профиль» → значок сканера (или камерой телефона).'),
            h('li', {}, 'Наведи на QR-код и подтверди вход.'),
            h('li', {}, 'Страница обновится сама. Код живёт 3 минуты.'),
            c.loginUrl ? h('li', {}, 'Открываешь панель с телефона? ', h('a', { href: c.loginUrl, target: '_blank', rel: 'noopener' }, 'Ссылка для входа')) : null)),
        h('div', { class: 'sys-actions' }, h('button', { class: 'btn', onclick: login }, 'Новый код')),
      ] : [
        c.error ? h('p', { class: 'ed-issue' }, c.error) : null,
        hint('Пылесос выгружает карту квартиры в облако Xiaomi. Чтобы нарисовать её здесь, войди в свой аккаунт Mi Home по QR-коду — пароль Домовой не видит. Хранится только ключ сессии (около месяца), «Выйти» его стирает.'),
        h('div', { class: 'sys-actions' }, h('button', { class: 'btn primary', onclick: login }, 'Войти по QR-коду')),
      ]);
  }

  function roomsCard() {
    const d = data.devices;
    const rooms = d.rooms;
    const add = h('input', { type: 'text', class: 'sys-input', placeholder: 'Новая комната, например «Кухня»', 'aria-label': 'Новая комната' });
    const roomSelect = (dev) => h('select', { 'aria-label': `Комната: ${dev.name}`, onchange: run((e) => api('/api/system/device', { cubeName: dev.cubeName, room: e.target.value || null }), 'Сохранено') },
      h('option', { value: '' }, 'без комнаты'), rooms.map((r) => h('option', { value: r, selected: dev.room === r }, r)));
    const move = (r, step, ic, label, off) => h('button', { class: 'btn icon', disabled: off, 'aria-label': `${label}: ${r}`, onclick: run(() => api('/api/system/rooms', { move: [r, step] })) }, icon(ic));
    return section('rooms', 'home', 'Комнаты и имена', ['', rooms.length ? `комнат: ${rooms.length}` : 'комнат нет'],
      hint('Свои имена видны в панели, ленте, Telegram и «Почему?». Правила ссылаются на имена из CUBE, поэтому переименование здесь их не ломает, а в приложении eWeLink ничего не меняется.'),
      sub('Комнаты — в этом порядке на главном и на планшете'),
      rooms.length ? h('ul', { class: 'sys-list' }, rooms.map((r, i) => h('li', { class: 'sys-room' },
        h('input', { type: 'text', class: 'sys-input', value: r, 'aria-label': `Название комнаты ${r}`, onchange: run((e) => api('/api/system/rooms', { rename: [r, e.target.value] }), 'Переименовано') }),
        move(r, -1, 'up', 'Выше', i === 0), move(r, 1, 'down', 'Ниже', i === rooms.length - 1),
        twoStep(`room:${r}`, 'Удалить', 'Точно удалить?', run(() => api('/api/system/rooms', { remove: r }), 'Комната удалена'))))) : hint('Комнат пока нет.'),
      h('div', { class: 'sys-add' }, add, h('button', { class: 'btn', onclick: run(async () => { if (add.value.trim()) await api('/api/system/rooms', { add: add.value }); }, 'Комната добавлена') }, 'Добавить')),
      sub('Устройства'),
      d.all.length ? h('ul', { class: 'sys-list' }, d.all.map((dev) => h('li', { class: 'sys-dev' },
        h('span', { class: 'sys-dev-name' },
          h('input', { type: 'text', class: 'sys-input', value: dev.label ?? '', placeholder: dev.cubeName, maxlength: '60', 'aria-label': `Имя в панели для ${dev.cubeName}`,
            onchange: run((e) => api('/api/system/device', { cubeName: dev.cubeName, label: e.target.value || null }), 'Имя сохранено') }),
          h('span', { class: 'muted sys-cube' }, `в CUBE: ${dev.cubeName}`)),
        roomSelect(dev)))) : hint('CUBE пока не вернула устройств.'));
  }

  function devicesCard() {
    const d = data.devices;
    const protectedNow = () => d.switches.filter((s) => s.protected).map((s) => s.cubeName);
    const count = protectedNow().length;
    return section('devices', 'shield', 'Устройства', ['', count ? `не управлять: ${count}` : 'все под управлением'],
      sub('Не управлять: движок, сцены и панель их не включают и не выключают'),
      d.switches.length ? h('ul', { class: 'sys-list' }, d.switches.map((s) => h('li', { class: 'sys-item' }, h('label', { class: 'sys-check' },
        h('input', { type: 'checkbox', checked: s.protected, onchange: run((e) => api('/api/system/protected', { devices: e.target.checked ? [...protectedNow(), s.cubeName] : protectedNow().filter((n) => n !== s.cubeName) }), 'Сохранено') }),
        s.name)))) : hint('Нет устройств, которыми можно управлять.'),
      sub('Датчики дверей и окон'),
      d.doors.length ? h('ul', { class: 'sys-list' }, d.doors.map((x) => h('li', { class: 'sys-item' },
        h('span', { class: 'sys-grow' }, h('b', {}, x.name), h('span', { class: 'muted' }, ` — сейчас ${x.open === null ? 'нет данных' : x.open ? 'открыта' : 'закрыта'}`)),
        h('select', { 'aria-label': `Как читать датчик ${x.name}`, onchange: run((e) => api('/api/system/doors', { device: x.cubeName, mode: e.target.value }), 'Сохранено, датчик перечитан') },
          h('option', { value: 'closed', selected: x.mode === 'closed' }, 'магнит рядом = закрыто'),
          h('option', { value: 'open', selected: x.mode === 'open' }, 'магнит рядом = открыто'))))) : hint('Датчиков дверей нет.'),
      d.doors.length ? hint('Если панель пишет «открыта», когда дверь закрыта, — переключи этот датчик.') : null);
  }

  function backupsCard() {
    const file = h('input', { type: 'file', class: 'sys-file', accept: '.gz,application/gzip', 'aria-label': 'Файл резервной копии' });
    const restoreFile = async () => {
      const f = file.files?.[0];
      if (!f) { toast('Выбери файл копии'); return; }
      const res = await fetch('/api/system/restore', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      restored = body;
    };
    const local = async (name) => { restored = await api('/api/system/restore-local', { name }); };
    const copies = data.backups.local;
    return section('backups', 'archive', 'Резервные копии', ['', copies.length ? `последняя ${clock(copies[0].ts)}` : 'копий нет'],
      h('div', { class: 'sys-actions' },
        h('a', { class: 'btn primary', href: '/api/system/backup?history=1', download: '' }, 'Скачать копию'),
        h('a', { class: 'btn', href: '/api/system/backup?history=0', download: '' }, 'Без истории (меньше)'),
        h('button', { class: 'btn', onclick: run(async () => { const r = await api('/api/system/backup', {}); toast(`Сделана копия: ${r.name}`, 'notice'); }) }, 'Сделать сейчас')),
      hint('В копии: config.yaml, правила, сцены и история. Ключи и токены из .env не входят — сохрани их отдельно. Копии ниже делаются сами раз в сутки и лежат на той же карте памяти; от её поломки спасёт только скачанная копия.'),
      restored ? h('div', { class: 'sys-restored' },
        h('p', { class: 'ed-ok' }, `Восстановлено: правил ${restored.rules}, сцен ${restored.scenes}${restored.configChanged ? ', настройки' : ''}. Прежние файлы отложены в .trash и *.before-restore-*.`),
        restored.history || restored.configChanged ? h('p', {}, 'История и часть настроек вернутся после перезапуска движка. ',
          twoStep('restart', 'Перезапустить сейчас', 'Точно перезапустить?', run(() => api('/api/system/restart', {}), 'Перезапускаюсь…'), 'btn primary')) : null) : null,
      sub('Копии на этом устройстве'),
      copies.length ? h('ul', { class: 'sys-list' }, copies.map((b) => h('li', { class: 'sys-item' },
        h('span', { class: 'sys-grow' }, `${clock(b.ts)} · ${size(b.size)}`),
        twoStep(`restore:${b.name}`, 'Восстановить', 'Точно вернуть?', run(() => local(b.name), 'Копия восстановлена'))))) : hint('Автоматических копий пока нет.'),
      sub('Из файла'),
      h('div', { class: 'sys-add' }, file, twoStep('restore:file', 'Восстановить', 'Точно? Текущие правила уйдут в .trash', run(restoreFile, 'Копия восстановлена'))));
  }

  function accessCard() {
    const p = data.settings?.password;
    const pw = h('input', { type: 'password', class: 'sys-input', autocomplete: 'new-password', placeholder: 'не короче 8 знаков', 'aria-label': 'Новый пароль панели' });
    return section('access', 'globe', 'Пароль, доступ снаружи, иконка и планшет', null,
      p ? sub('Пароль панели') : null,
      p?.fromContainer ? hint('Пароль задан переменной контейнера PANEL_PASSWORD — нажми «Перенести в настройки» вверху страницы.')
        : p ? h('div', { class: 'sys-add' }, pw, h('button', { class: 'btn', onclick: run(async () => { await api('/api/system/password', { password: pw.value }); }, 'Пароль изменён') }, 'Сменить')) : null,
      sub('Снаружи — через Tailscale'),
      hint('Это личная сеть между твоими устройствами, без открытия портов на роутере. Пароль панели остаётся.'),
      h('ol', { class: 'sys-steps' },
        h('li', {}, 'Заведи бесплатный аккаунт на tailscale.com.'),
        h('li', {}, 'В веб-консоли CUBE открой «Дополнения» (Docker), установи tailscale/TailScale и запусти. Нужна версия CUBE 1.8 или новее.'),
        h('li', {}, 'Нажми «Go to TailScale», затем «Connect» и войди своим аккаунтом.'),
        h('li', {}, 'Поставь приложение Tailscale на телефон, войди тем же аккаунтом и включи.'),
        h('li', {}, 'На странице TailScale в CUBE виден адрес вида 100.x.y.z. Открой на телефоне http://100.x.y.z:<порт панели> — порт тот, что задан при запуске контейнера «Домового».')),
      hint('Шаги — по инструкции eWeLink для дополнения TailScale; названия кнопок сверь с интерфейсом своей CUBE. Если по адресу Tailscale открывается CUBE, а панель нет — проверь, что порт контейнера «Домового» опубликован на хосте. На Маке панель открыта только для этого компьютера (127.0.0.1) — снаружи она будет доступна, когда переедет на Pi.'),
      sub('Иконка на экран телефона'),
      hint('iPhone: открой панель в Safari → «Поделиться» → «На экран «Домой»». Android: Chrome → меню ⋮ → «Добавить на главный экран». Добавляй с адреса Tailscale — тогда иконка работает и дома, и снаружи.'),
      sub('Планшет на стене'),
      hint('Открой на планшете адрес панели с #tablet в конце (например http://<адрес>:<порт>/#tablet): те же экраны, что на главном, во весь экран и крупнее — листаются вбок. Подойдёт любой планшет или старый телефон с браузером. NSPanel Pro сама веб-страницы не открывает — по опыту сообщества, их показывают через установленный вручную Fully Kiosk Browser (неофициально).'),
      h('div', { class: 'sys-actions' }, h('a', { class: 'btn', href: '#tablet' }, 'Открыть режим планшета')));
  }

  function logCard() {
    const pre = h('pre', { class: 'sys-log' }, 'Загружаю…');
    const loadLog = async () => {
      try { const r = await api('/api/system/log'); pre.textContent = r.lines.join('\n') || 'Пусто.'; pre.scrollTop = pre.scrollHeight; } catch (e) { onError(e); }
    };
    void loadLog();
    return section('log', 'terminal', 'Лог движка', ['', `запущен ${clock(data.startedAt)}`],
      pre,
      h('div', { class: 'sys-actions' }, h('button', { class: 'btn', onclick: () => void loadLog() }, 'Обновить'),
        twoStep('restart', 'Перезапустить движок', 'Точно перезапустить?', run(() => api('/api/system/restart', {}), 'Перезапускаюсь…'))),
      hint('Перезапуск: движок останавливается, Docker запускает его снова (у контейнера должно быть restart: unless-stopped).'));
  }

  const jump = (id) => document.getElementById(`sys-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  function render() {
    if (!data) return;
    fill(root,
      h('div', { class: 'sys-page' },
        h('h2', { class: 'ed-title sys-page-title' }, 'Система'),
        h('nav', { class: 'sys-nav', 'aria-label': 'Разделы системы' }, SECTIONS.map(([id, label]) => h('button', { class: 'chip-btn', onclick: () => jump(id) }, label))),
        containerBanner(), cubeCard(), telegramCard(), aiCard(), placeCard(), xiaomiCard(), tuyaCard(), roomsCard(), devicesCard(), backupsCard(), accessCard(), logCard()));
  }

  async function load() {
    try { data = await api('/api/system'); render(); } catch (e) { onError(e); }
  }

  return {
    show: () => { restored = null; return load(); },
    refresh: () => {
      const typing = ['INPUT', 'SELECT'].includes(document.activeElement?.tagName) && root.contains(document.activeElement);
      return data && !typing && !armed ? load() : undefined;
    },
  };
}
