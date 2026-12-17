// Device page (#device/<id>): values and control, health (last seen, usual interval, battery),
// a chart, which rules and scenes use it, and its recent events.
import { renderChart } from './chart.js';
import { ago, api, attrLabel, clock, fill, h } from './dom.js';

const CHART_ATTRS = ['humidity', 'temperature', 'power_w', 'battery'];
const RANGES = [['1h', '1 ч', 3_600_000], ['24h', '24 ч', 86_400_000], ['7d', '7 д', 7 * 86_400_000]];

const every = (ms) => {
  const min = Math.round(ms / 60_000);
  return min < 1 ? 'чаще раза в минуту' : min < 60 ? `раз в ${min} мин` : `раз в ${Math.round(min / 60)} ч`;
};

function healthLines(d) {
  const hl = d.health;
  if (!hl) return [];
  const lines = [];
  if (!d.online) lines.push(h('li', { class: 'warn' }, 'CUBE сообщает: не в сети'));
  lines.push(h('li', {}, hl.lastSeen ? `Последний раз присылал данные ${ago(hl.lastSeen)} назад (${clock(hl.lastSeen)})` : 'С запуска движка ещё ничего не присылал'));
  lines.push(h('li', { class: 'muted' }, hl.usualGapMs ? `Обычно присылает ${every(hl.usualGapMs)}`
    : hl.measured ? 'Обычный ритм ещё считается — нужно хотя бы полдня его сообщений'
      : d.id.startsWith('xiaomi:') || d.id.startsWith('tuya:') ? 'Движок опрашивает его сам; если перестанет отвечать — станет «не в сети»'
        : 'Присылает данные только при изменениях — за ним следит «не в сети» от CUBE'));
  if (hl.silentForMs) lines.push(h('li', { class: 'warn' }, `Молчит дольше обычного: нет данных ${ago(Date.now() - hl.silentForMs)}`));
  const battery = d.attrs.find((a) => a.key === 'battery');
  if (battery) lines.push(h('li', { class: hl.lowBattery ? 'warn' : '' }, `Батарейка: ${battery.text}${hl.lowBattery ? ' — пора заменить' : ''}`));
  return lines;
}

// Simulator buttons change a sensor as if the real one did. The simulator knows a device by its id.
function simCard(d, run) {
  const choice = (text, on, fn) => h('button', { class: `btn${on ? ' on' : ''}`, onclick: fn }, text);
  const group = (label, ...items) => h('span', { class: 'ctl' }, label ? h('span', { class: 'ctl-label' }, label) : null, ...items);
  const set = (attr, value) => run('/api/sim/state', { device: d.id, attr, value });
  const rows = [];
  for (const { key: k, value: v, text } of d.attrs) {
    if (k === 'open') rows.push(group(null, choice('Открыть', v === true, () => set('open', true)), choice('Закрыть', v === false, () => set('open', false))));
    else if ((k === 'humidity' || k === 'temperature') && typeof v === 'number') {
      const step = k === 'humidity' ? 5 : 0.5;
      const round = (x) => Math.round(x * 10) / 10;
      rows.push(group(attrLabel(k),
        h('button', { class: 'btn step', 'aria-label': `${attrLabel(k)}: меньше`, onclick: () => set(k, round(v - step)) }, '−'),
        h('span', { class: 'value' }, text),
        h('button', { class: 'btn step', 'aria-label': `${attrLabel(k)}: больше`, onclick: () => set(k, round(v + step)) }, '+'),
        h('button', { class: 'btn', title: 'Записать сутки обычных показаний — для обычного уровня и графика', onclick: () => run('/api/sim/seed', { device: d.id, attr: k }, 'Записаны сутки истории') }, 'Сутки истории')));
    } else if (['leak', 'motion', 'detected'].includes(k)) {
      rows.push(group(attrLabel(k), choice('Да', v === true, () => set(k, true)), choice('Нет', v === false, () => set(k, false))));
    }
  }
  if (!rows.length) return null;
  return h('section', { class: 'card dp-card dp-sim' }, h('h3', { class: 'nt-h' }, 'Симулятор'),
    h('p', { class: 'muted sys-hint' }, 'Меняет показания так, будто это сделал настоящий датчик.'),
    h('div', { class: 'controls sim' }, rows));
}

export function createDevicePage(root, { onError, toast, simulator }) {
  let id = null;
  let chart = null; // { attr, range }
  const run = async (path, body, ok) => {
    try { await api(path, body); if (ok) toast?.(ok, 'notice'); await load(); } catch (e) { onError(e); }
  };

  const meta = async (patch, ok) => {
    try { await api('/api/system/device', { cubeName: current.cubeName, ...patch }); toast?.(ok, 'notice'); await load(); } catch (e) { onError(e); }
  };
  let current = null;

  function nameCard(d) {
    return h('section', { class: 'card dp-card' }, h('h3', { class: 'nt-h' }, 'Имя и комната'),
      h('div', { class: 'sys-row' },
        h('input', { type: 'text', class: 'sys-input', value: d.name !== d.cubeName ? d.name : '', placeholder: d.cubeName, maxlength: '60', 'aria-label': 'Имя в панели',
          onchange: (e) => void meta({ label: e.target.value || null }, 'Имя сохранено') }),
        h('select', { 'aria-label': 'Комната', onchange: (e) => void meta({ room: e.target.value || null }, 'Комната сохранена') },
          h('option', { value: '' }, 'без комнаты'), d.rooms.map((r) => h('option', { value: r, selected: d.room === r }, r)))),
      h('p', { class: 'muted sys-hint' }, `В CUBE: «${d.cubeName}» — правила ссылаются на это имя, поэтому своё имя можно менять смело.${d.rooms.length ? '' : ' Комнаты заводятся в «Система → Комнаты и имена».'}`));
  }

  const control = async (attr, value) => {
    try { await api(`/api/devices/${encodeURIComponent(id)}/set`, { attr, value }); if (attr === 'command') toast?.('Команда отправлена', 'notice'); await load(); } catch (e) { onError(e); }
  };

  function chartBlock(d) {
    const attrs = CHART_ATTRS.filter((k) => d.attrs.some((a) => a.key === k && a.numeric));
    if (!attrs.length) return null;
    chart ??= { attr: attrs[0], range: '24h' };
    const box = h('div', { class: 'chart-box' }, 'Загружаю…');
    const pick = (patch) => { chart = { ...chart, ...patch }; void load(); };
    const choice = (text, on, fn) => h('button', { class: `btn${on ? ' on' : ''}`, onclick: fn }, text);
    const range = RANGES.find(([k]) => k === chart.range);
    api(`/api/history?device=${encodeURIComponent(d.id)}&attr=${chart.attr}&range=${chart.range}`)
      .then((data) => renderChart(box, data, range[2])).catch(onError);
    return h('section', { class: 'card dp-card dp-wide' }, h('h3', { class: 'nt-h' }, 'График'),
      h('div', { class: 'chart-bar' },
        attrs.length > 1 ? h('span', { class: 'ctl' }, attrs.map((a) => choice(attrLabel(a), a === chart.attr, () => pick({ attr: a })))) : null,
        h('span', { class: 'ctl' }, RANGES.map(([k, t]) => choice(t, k === chart.range, () => pick({ range: k }))))),
      box);
  }

  // Xiaomi and Tuya: commands as buttons, settings as a list / −+ / on-off / a colour; rarely used ones fold under "Ещё настройки".
  function xiaomiControls(d) {
    const c = d.controls;
    if (!c || !d.online) return null;
    const value = (k) => d.attrs.find((a) => a.key === k);
    const setting = (s) => {
      const cur = value(s.key);
      const label = h('span', { class: 'ctl-label' }, attrLabel(s.key));
      if (s.kind === 'bool') {
        const on = cur?.value === true || cur?.value === 'on';
        return h('span', { class: 'ctl' }, label,
          h('button', { class: `btn${on ? ' on' : ''}`, onclick: () => void control(s.key, 'on') }, 'Вкл'),
          h('button', { class: `btn${on ? '' : ' on'}`, onclick: () => void control(s.key, 'off') }, 'Выкл'));
      }
      if (s.kind === 'color') {
        const hex = typeof cur?.value === 'string' && /^#[0-9a-f]{6}$/i.test(cur.value) ? cur.value : '#ffffff';
        return h('span', { class: 'ctl' }, label, h('input', { type: 'color', class: 'ctl-color', value: hex, 'aria-label': attrLabel(s.key), onchange: (e) => void control(s.key, e.target.value) }));
      }
      if (s.kind === 'list') {
        return h('span', { class: 'ctl' }, label, h('select', { 'aria-label': attrLabel(s.key), onchange: (e) => void control(s.key, e.target.value) },
          s.values.map((v, i) => h('option', { value: v, selected: cur?.value === v }, s.labels?.[i] ?? v))));
      }
      const n = typeof cur?.value === 'number' ? cur.value : s.min;
      const clamp = (x) => Math.min(s.max ?? x, Math.max(s.min ?? x, x));
      const step = Math.max(s.step ?? 1, (s.max - s.min) > 50 ? 5 : 1);
      return h('span', { class: 'ctl' }, label,
        h('button', { class: 'btn step', 'aria-label': `${attrLabel(s.key)}: меньше`, onclick: () => void control(s.key, clamp(n - step)) }, '−'),
        h('span', { class: 'value' }, cur?.text ?? String(n)),
        h('button', { class: 'btn step', 'aria-label': `${attrLabel(s.key)}: больше`, onclick: () => void control(s.key, clamp(n + step)) }, '+'));
    };
    const main = c.settings.filter((s) => !s.extra);
    const extra = c.settings.filter((s) => s.extra);
    return [
      c.commands.length ? h('div', { class: 'controls' }, h('span', { class: 'ctl-kind' }, 'Команды'),
        h('span', { class: 'ctl ctl-wrap' }, c.commands.map((x) => h('button', { class: 'btn', onclick: () => void control('command', x.value) }, x.label)))) : null,
      main.length ? h('div', { class: 'controls' }, h('span', { class: 'ctl-kind' }, 'Настройки'), main.map(setting)) : null,
      extra.length ? h('details', { class: 'dp-more' }, h('summary', {}, `Ещё настройки (${extra.length})`), h('div', { class: 'controls' }, extra.map(setting))) : null,
    ];
  }

  // A vacuum that cleans by room: the map from the cloud (tap a room to pick it), room buttons, map switch.
  let picked = new Set();          // room ids chosen for the next cleaning
  let vmap = null;                 // { id, at, data | error, loading }
  function loadMap(d, fresh = false) {
    if (vmap?.loading) return;
    vmap = { ...(vmap?.id === d.id ? vmap : {}), id: d.id, loading: true };
    api(`/api/devices/${encodeURIComponent(d.id)}/map${fresh ? '?fresh=1' : ''}`)
      .then((data) => { vmap = { id: d.id, at: Date.now(), data }; }, (e) => { vmap = { id: d.id, at: Date.now(), error: e.message }; })
      .finally(() => { if (current?.id === d.id) void load(); }); // the map may add rooms
  }

  function roomsCard(d) {
    const r = d.controls?.rooms;
    if (!r || !d.online) return null;
    if (vmap?.id !== d.id || (!vmap.loading && Date.now() - vmap.at > 60_000)) loadMap(d);
    const known = new Set(r.rooms.map((x) => x.id));
    picked = new Set([...picked].filter((x) => known.has(x)));
    const toggle = (id) => { if (picked.has(id)) picked.delete(id); else picked.add(id); render(d); };
    const names = r.rooms.map((x) => x.name);
    const unsplit = r.rooms.length <= 1;
    const clean = async () => {
      if (!picked.size) return;
      const list = r.rooms.filter((x) => picked.has(x.id)).map((x) => x.name).join(', ');
      try { await api(`/api/devices/${encodeURIComponent(id)}/set`, { attr: 'rooms', value: [...picked].join(',') }); toast?.(`Убираю: ${list}`, 'notice'); picked.clear(); await load(); } catch (e) { onError(e); }
    };
    const switchMap = async (value) => {
      const m = r.maps.find((x) => String(x.id) === value);
      if (!m || m.current) return;
      if (!confirm(`Сделать текущей карту «${m.name}»? Пылесос будет убирать по ней.`)) { render(d); return; }
      picked.clear();
      vmap = null;
      await control('map', m.name);
    };
    const refresh = async () => {
      try { await api(`/api/devices/${encodeURIComponent(id)}/rooms/refresh`, {}); vmap = null; toast?.('Комнаты прочитаны заново', 'notice'); await load(); } catch (e) { onError(e); }
    };
    return h('section', { class: 'card dp-card dp-wide' }, h('h3', { class: 'nt-h' }, 'Уборка по комнатам'),
      mapView(d, r),
      h('div', { class: 'controls' },
        r.maps.length > 1 ? h('span', { class: 'ctl' }, h('span', { class: 'ctl-label' }, 'Карта'),
          h('select', { 'aria-label': 'Карта', disabled: !r.canSwitchMap, onchange: (e) => void switchMap(e.target.value) },
            r.maps.map((m) => h('option', { value: String(m.id), selected: m.current }, m.name)))) : null,
        h('span', { class: 'ctl ctl-wrap' }, r.rooms.map((x) => h('button', { class: `btn${picked.has(x.id) ? ' on' : ''}`, 'aria-pressed': String(picked.has(x.id)), onclick: () => toggle(x.id) }, x.name))),
        h('span', { class: 'ctl' },
          h('button', { class: 'btn primary', disabled: !picked.size, onclick: () => void clean() }, picked.size ? `Убрать выбранные (${picked.size})` : 'Выбери комнаты'),
          h('button', { class: 'btn', onclick: () => void refresh() }, 'Обновить комнаты'))),
      unsplit ? h('p', { class: 'muted sys-hint' }, 'Комнаты не размечены: в Mi Home открой пылесос → карта → «Редактировать» → раздели на комнаты и дай им имена, потом нажми «Обновить комнаты».') : null,
      h('p', { class: 'muted sys-hint' }, `В правилах: «установить» ${d.cubeName} → rooms = "${names.slice(0, 2).join(', ') || 'Кухня'}"${r.maps.length > 1 ? `, сменить карту: map = "${r.maps[0].name}"` : ''}.`));
  }

  const ROOM_COLORS = ['#8ec5ff', '#ffc98e', '#a7e3a1', '#f4a6c6', '#c9b6ff', '#ffe28a', '#8fe0d6', '#ffb0a0', '#b8d47a', '#a9c1ff'];
  function mapView(d, r) {
    if (!vmap || vmap.id !== d.id || (vmap.loading && !vmap.data)) return h('div', { class: 'vmap vmap-empty' }, 'Загружаю карту…');
    if (vmap.error) {
      const needLogin = /войди|вход/.test(vmap.error);
      return h('div', { class: 'vmap vmap-empty' }, h('span', {}, vmap.error),
        needLogin ? h('a', { class: 'btn', href: '#system' }, 'Система → Xiaomi') : h('button', { class: 'btn', onclick: () => loadMap(d, true) }, 'Ещё раз'));
    }
    const m = vmap.data;
    const cells = Uint8Array.from(atob(m.cells), (c) => c.charCodeAt(0));
    // crop to what the vacuum has seen
    let x0 = m.width, y0 = m.height, x1 = 0, y1 = 0;
    for (let i = 0; i < cells.length; i++) {
      if (!cells[i]) continue;
      const x = i % m.width, y = (i / m.width) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    if (x1 < x0) return h('div', { class: 'vmap vmap-empty' }, 'Карта пустая — пылесос ещё не объехал квартиру.');
    const pad = 4;
    x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(m.width - 1, x1 + pad); y1 = Math.min(m.height - 1, y1 + pad);
    const w = x1 - x0 + 1, hgt = y1 - y0 + 1;
    const k = Math.max(1, Math.min(6, Math.floor(720 / Math.max(w, hgt))));
    const canvas = h('canvas', { width: String(w * k), height: String(hgt * k), class: 'vmap-canvas', role: 'img', 'aria-label': `Карта ${m.mapName ?? ''}: нажми на комнату, чтобы выбрать её` });
    const ctx = canvas.getContext('2d');
    const img = ctx.createImageData(w, hgt);
    const dark = true; // the panel is dark-only
    const hex = (c) => [parseInt(c.slice(1, 3), 16), parseInt(c.slice(3, 5), 16), parseInt(c.slice(5, 7), 16)];
    const order = [...new Set(m.rooms.map((x) => x.id))];
    for (let y = 0; y < hgt; y++) {
      for (let x = 0; x < w; x++) {
        const v = cells[(y + y0) * m.width + x + x0];
        let c = null;
        if (v === 255) c = dark ? [200, 205, 215] : [70, 76, 88];
        else if (v === 1 || v === 2) c = dark ? [70, 76, 90] : [222, 226, 232];
        else if (v >= 10 && v <= 109) {
          const room = v >= 60 ? v - 50 : v;
          c = hex(ROOM_COLORS[Math.max(0, order.indexOf(room)) % ROOM_COLORS.length]);
          if (picked.size && !picked.has(room)) c = c.map((q) => Math.round(q * 0.55 + (dark ? 40 : 230) * 0.45));
        }
        const o = (y * w + x) * 4;
        if (c) { img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255; }
      }
    }
    const tmp = document.createElement('canvas');
    tmp.width = w; tmp.height = hgt;
    tmp.getContext('2d').putImageData(img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(tmp, 0, 0, w * k, hgt * k);
    const P = (x, y) => [(x - x0) * k, (y - y0) * k];
    if (m.path.length > 1) {
      ctx.strokeStyle = dark ? 'rgba(255,255,255,.55)' : 'rgba(40,50,70,.45)';
      ctx.lineWidth = Math.max(1, k / 2);
      ctx.beginPath();
      m.path.forEach(([x, y], i) => { const [px, py] = P(x, y); if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); });
      ctx.stroke();
    }
    ctx.strokeStyle = '#e5484d'; ctx.lineWidth = Math.max(1.5, k / 1.5);
    for (const line of m.walls) {
      ctx.beginPath();
      line.forEach(([x, y], i) => { const [px, py] = P(x, y); if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py); });
      ctx.stroke();
    }
    const dot = (p, fill, size) => {
      const [px, py] = P(p.x, p.y);
      ctx.fillStyle = fill; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(px, py, size, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
      return [px, py];
    };
    if (m.charger) dot(m.charger, '#30a46c', Math.max(5, k * 2.2));
    if (m.robot) {
      const [px, py] = dot(m.robot, '#3e63dd', Math.max(7, k * 3));
      const a = (m.robot.a * Math.PI) / 180, len = Math.max(7, k * 3);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(px + Math.cos(a) * len, py + Math.sin(a) * len); ctx.stroke();
    }
    const label = new Map(r.rooms.map((x) => [x.id, x.name]));
    ctx.font = `600 ${Math.max(11, Math.min(15, k * 4))}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    for (const room of m.rooms) {
      if (room.x === null) continue;
      const [px, py] = P(room.x, room.y);
      const text = label.get(room.id) ?? room.name;
      ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(255,255,255,.85)'; ctx.strokeText(text, px, py);
      ctx.fillStyle = '#1c2024'; ctx.fillText(text, px, py);
    }
    canvas.addEventListener('click', (e) => {
      const b = canvas.getBoundingClientRect();
      const x = Math.floor(((e.clientX - b.left) / b.width) * w) + x0, y = Math.floor(((e.clientY - b.top) / b.height) * hgt) + y0;
      const v = cells[y * m.width + x];
      const room = v >= 60 && v <= 109 ? v - 50 : v >= 10 && v <= 59 ? v : null;
      if (room !== null && r.rooms.some((x) => x.id === room)) { if (picked.has(room)) picked.delete(room); else picked.add(room); render(d); }
    });
    return h('figure', { class: 'vmap' }, canvas,
      h('figcaption', { class: 'muted' }, [m.mapName, (m.takenAt ?? vmap.at) ? `карта от ${clock(m.takenAt ?? vmap.at)}` : null,
        m.stale ? 'свежую карту из облака не прочитать — обновится после уборки' : null].filter(Boolean).join(' · '),
        h('button', { class: 'btn link', onclick: () => loadMap(d, true) }, 'обновить')));
  }

  // The readings: the main ones as chips, the rest folded (a vacuum reports dozens of technical values).
  function readings(d) {
    const chip = (a) => h('span', { class: 'chip' }, `${attrLabel(a.key)} `, h('b', {}, a.text));
    const main = d.controls?.main.length ? d.controls.main : null;
    if (!main) return h('div', { class: 'attrs' }, d.attrs.map(chip));
    const first = main.map((k) => d.attrs.find((a) => a.key === k)).filter(Boolean);
    const rest = d.attrs.filter((a) => !main.includes(a.key));
    return [h('div', { class: 'attrs' }, first.map(chip)),
      rest.length ? h('details', { class: 'dp-more' }, h('summary', {}, `Все параметры (${rest.length})`), h('div', { class: 'attrs' }, rest.map(chip))) : null];
  }

  function render(d) {
    const switches = d.attrs.filter((a) => a.control === 'switch');
    fill(root,
      h('a', { class: 'dp-back', href: '#' }, '‹ Дом'),
      h('div', { class: 'dp-head' },
        h('h2', { class: 'ed-title' }, d.name),
        h('span', { class: d.online ? 'pill active' : 'pill paused' }, d.online ? 'на связи' : 'не в сети'),
        h('span', { class: 'muted' }, [d.room, d.model, d.category].filter(Boolean).join(' · '))),
      d.group ? h('p', { class: 'muted dp-group' }, 'Лампа группы ', h('a', { href: `#device/${encodeURIComponent(d.group.id)}` }, `«${d.group.name}»`),
        ' — на главном экране её заменяет группа. Здесь можно управлять ей отдельно.') : null,
      d.members?.length ? h('p', { class: 'muted dp-group' }, 'Команда уходит всем лампам сразу: ',
        d.members.flatMap((m, i) => [i ? ', ' : '', h('a', { href: `#device/${encodeURIComponent(m.id)}` }, m.name), m.online ? '' : ' (не в сети)'])) : null,
      h('div', { class: 'dp-grid' },
        h('section', { class: 'card dp-card' }, h('h3', { class: 'nt-h' }, 'Сейчас'),
          readings(d),
          switches.length ? h('div', { class: 'controls' }, h('span', { class: 'ctl-kind' }, 'Управление'), switches.map((a) =>
            h('span', { class: 'ctl' }, h('span', { class: 'ctl-label' }, attrLabel(a.key)),
              h('button', { class: `btn${a.value === 'on' ? ' on' : ''}`, onclick: () => void control(a.key, 'on') }, 'Вкл'),
              h('button', { class: `btn${a.value === 'off' ? ' on' : ''}`, onclick: () => void control(a.key, 'off') }, 'Выкл')))) : null,
          xiaomiControls(d)),
        roomsCard(d),
        simulator?.() ? simCard(d, run) : null,
        h('section', { class: 'card dp-card' }, h('h3', { class: 'nt-h' }, 'Здоровье'), h('ul', { class: 'dp-list' }, healthLines(d))),
        nameCard(d),
        h('section', { class: 'card dp-card' }, h('h3', { class: 'nt-h' }, 'Где используется'),
          d.rules.length || d.scenes.length ? h('ul', { class: 'dp-list' },
            d.rules.map((r) => h('li', {}, h('b', {}, r.name), h('span', { class: 'muted' }, ` — ${r.roles.join(', ')}`))),
            d.scenes.map((s) => h('li', {}, h('b', {}, `Сцена «${s.name}»`)))) : h('p', { class: 'muted' }, 'Ни одно правило и ни одна сцена его не используют.')),
        chartBlock(d),
        h('section', { class: 'card dp-card dp-wide' }, h('h3', { class: 'nt-h' }, 'Последние события'),
          d.events.length ? h('ul', { class: 'dp-list dp-events' }, d.events.map((e) => h('li', {}, h('time', {}, clock(e.ts)), e.text)))
            : h('p', { class: 'muted' }, 'Событий пока нет.'))));
  }

  async function load() {
    if (!id) return;
    try { current = await api(`/api/devices/${encodeURIComponent(id)}`); render(current); } catch (e) { onError(e); }
  }

  return {
    show(deviceId) { if (deviceId !== id) chart = null; id = deviceId; return load(); },
    refresh: () => {
      const typing = (['INPUT', 'SELECT'].includes(document.activeElement?.tagName) && root.contains(document.activeElement)) || root.querySelector('details[open]');
      return typing ? undefined : load(); // keep a name that is being typed
    },
  };
}
