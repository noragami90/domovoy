// The Xiaomi cloud, used for one thing: the vacuum's map picture (the vacuum uploads it there; the local
// network only gives map and room lists). Sign-in is by QR code: the panel shows it, the person scans it in
// Mi Home and confirms — the account password never passes through Domovoy. The session (user id and
// tokens, about a month) is kept in .env; "Выйти" forgets it.
// Request signing follows the open-source Xiaomi Cloud Map Extractor (MIT): RC4 over signed nonces.
import { createHash, randomBytes } from 'node:crypto';

export interface CloudSession {
  userId: string;
  ssecurity: string;
  serviceToken: string;
  expires: number;     // ms
  agent: string;       // the client's User-Agent, kept with the session
  deviceId: string;    // the client's own random id
  server?: string;     // region the devices were found in: ru, de, cn…
}

export interface CloudDevice { did: string; name: string; model: string; mac: string; owner: string; server: string; localIp: string | null }

export interface CloudStatus {
  state: 'off' | 'waiting' | 'on' | 'error';
  userId: string | null;
  server: string | null;
  qr: string | null;          // data: URL of the QR picture while waiting
  loginUrl: string | null;    // the same, as a link (open it on the phone)
  error: string | null;
  expires: number | null;
}

export interface CloudOptions {
  session: CloudSession | null;
  save: (s: CloudSession | null) => void;  // to .env
  fetchImpl?: typeof fetch;
  now?: () => number;
  log?: (msg: string) => void;
}

const SERVERS = ['ru', 'de', 'cn', 'sg', 'us', 'i2', 'in', 'tw'];
const ACCOUNT = 'https://account.xiaomi.com';
const QR_WAIT_MS = 3 * 60_000;

export const encodeSession = (s: CloudSession) => Buffer.from(JSON.stringify(s)).toString('base64url');
export function decodeSession(raw: string | undefined): CloudSession | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as CloudSession;
    return s.userId && s.ssecurity && s.serviceToken ? s : null;
  } catch { return null; }
}

export class XiaomiCloud {
  private readonly o: CloudOptions;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private session: CloudSession | null;
  private waiting: { qr: string; loginUrl: string; abort: AbortController } | null = null;
  private error: string | null = null;
  private readonly devices = new Map<string, CloudDevice>();

  constructor(o: CloudOptions) {
    this.o = o;
    this.fetch = o.fetchImpl ?? fetch;
    this.now = o.now ?? Date.now;
    this.session = o.session && o.session.expires > (o.now ?? Date.now)() ? o.session : null;
  }

  status(): CloudStatus {
    const s = this.session;
    return {
      state: s ? 'on' : this.waiting ? 'waiting' : this.error ? 'error' : 'off',
      userId: s?.userId ?? null, server: s?.server ?? null, qr: this.waiting?.qr ?? null, loginUrl: this.waiting?.loginUrl ?? null,
      error: this.error, expires: s?.expires ?? null,
    };
  }

  get userId(): string | null { return this.session?.userId ?? null; }

  get signedIn(): boolean { return !!this.session && this.session.expires > this.now(); }

  logout(): void {
    this.waiting?.abort.abort();
    this.waiting = null;
    this.session = null;
    this.error = null;
    this.devices.clear();
    this.o.save(null);
  }

  // ── QR sign-in ──

  // Asks Xiaomi for a QR code; a background long poll finishes the sign-in once it is confirmed in Mi Home.
  async startQr(): Promise<CloudStatus> {
    this.waiting?.abort.abort();
    this.waiting = null;
    this.error = null;
    const jar = new Jar({ sdkVersion: 'accountsdk-18.8.15', deviceId: randomText(97, 122, 6) });
    const agent = makeAgent();
    const get = (url: string, signal?: AbortSignal) => this.fetch(url, { headers: { 'User-Agent': agent, Cookie: jar.header() }, redirect: 'manual', signal: signal ?? AbortSignal.timeout(20_000) })
      .then(async (r) => { jar.take(r); return { status: r.status, text: await r.text(), res: r }; });

    const first = await get(`${ACCOUNT}/pass/serviceLogin?sid=xiaomiio&_json=true`);
    const j1 = mijson(first.text) as { location?: string; qs?: string; callback?: string; _sign?: string };
    if (!j1.location || !j1._sign) throw new Error('Xiaomi не отдал страницу входа — попробуй позже');
    const serviceParam = new URL(j1.location).searchParams.get('serviceParam') ?? '';
    const q = new URLSearchParams({
      _qrsize: '480', qs: j1.qs ?? '', bizDeviceType: '', callback: j1.callback ?? '', _json: 'true', theme: '', sid: 'xiaomiio',
      needTheme: 'false', showActiveX: 'false', serviceParam, _local: 'ru_RU', _sign: j1._sign, _dc: String(this.now()),
    });
    const second = await get(`${ACCOUNT}/longPolling/loginUrl?${q}`);
    const j2 = mijson(second.text) as { code?: number; qr?: string; lp?: string; loginUrl?: string; desc?: string };
    if (j2.code !== 0 || !j2.qr || !j2.lp) throw new Error(`Xiaomi не выдал QR-код: ${j2.desc ?? second.status}`);
    const img = await this.fetch(j2.qr, { headers: { 'User-Agent': agent }, signal: AbortSignal.timeout(20_000) });
    const qr = `data:${img.headers.get('content-type') ?? 'image/png'};base64,${Buffer.from(await img.arrayBuffer()).toString('base64')}`;
    const abort = new AbortController();
    this.waiting = { qr, loginUrl: j2.loginUrl ?? '', abort };
    void this.waitQr(j2.lp, jar, agent, abort.signal).catch((e) => {
      if (abort.signal.aborted) return; // replaced by a newer QR, or logout
      this.error = (e as Error).message;
      this.o.log?.(`Xiaomi-облако: ${this.error}`);
    }).finally(() => { if (this.waiting?.abort === abort) this.waiting = null; });
    return this.status();
  }

  private async waitQr(lp: string, jar: Jar, agent: string, signal: AbortSignal): Promise<void> {
    const deadline = this.now() + QR_WAIT_MS;
    let answer: { text: string; res: Response } | null = null;
    while (!answer) {
      if (signal.aborted) throw new Error('вход отменён');
      if (this.now() > deadline) throw new Error('QR-код устарел — нажми «Войти» ещё раз');
      try {
        const res = await this.fetch(lp, { headers: { 'User-Agent': agent, Cookie: jar.header(), Connection: 'keep-alive' }, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) });
        jar.take(res);
        const text = await res.text();
        if (res.status === 200) answer = { text, res };
      } catch (e) {
        if (signal.aborted) throw new Error('вход отменён');
        if ((e as Error).name !== 'TimeoutError') await new Promise((r) => setTimeout(r, 2_000));
      }
    }
    const j = mijson(answer.text) as { code?: number; desc?: string; userId?: number | string; ssecurity?: string; location?: string };
    if (j.code !== 0 || !j.ssecurity || !j.location) throw new Error(`вход не удался: ${j.desc ?? j.code}`);
    // Xiaomi also sends stale userId cookies with max-age 0: take the longest, at least a day.
    const ages = answer.res.headers.getSetCookie().filter((c) => /^userId=/i.test(c)).map((c) => Number(/max-age=(\d+)/i.exec(c)?.[1] ?? 0));
    const maxAge = Math.max(...ages, 0) >= 86_400 ? Math.max(...ages) : 30 * 86_400;
    // The location hands out serviceToken as a cookie, sometimes after a redirect or two.
    let url = j.location;
    for (let hop = 0; hop < 5; hop++) {
      const r = await this.fetch(url, { headers: { 'User-Agent': agent, Cookie: jar.header() }, redirect: 'manual', signal: AbortSignal.timeout(20_000) });
      jar.take(r);
      await r.text();
      const next = r.headers.get('location');
      if (jar.get('serviceToken') || !next) break;
      url = new URL(next, url).toString();
    }
    const serviceToken = jar.get('serviceToken');
    if (!serviceToken) throw new Error('Xiaomi не выдал serviceToken — попробуй ещё раз');
    this.session = { userId: String(j.userId), ssecurity: j.ssecurity, serviceToken, expires: this.now() + maxAge * 1000, agent, deviceId: jar.get('deviceId') ?? '' };
    this.error = null;
    this.o.save(this.session);
    this.o.log?.('Xiaomi-облако: вход выполнен');
  }

  // ── API ──

  private apiUrl(server: string): string { return `https://${server === 'cn' ? '' : `${server}.`}api.io.mi.com/app`; }

  async call(server: string, path: string, data: unknown): Promise<unknown> {
    const s = this.session;
    if (!s || s.expires <= this.now()) throw new Error('нужен вход в Xiaomi-облако: Система → Xiaomi → Облако');
    const url = this.apiUrl(server) + path;
    const nonce = makeNonce(this.now());
    const signed = signedNonce(s.ssecurity, nonce);
    const params = encryptParams(url, signed, nonce, { data: JSON.stringify(data) }, s.ssecurity);
    const tz = -new Date().getTimezoneOffset();
    const cookies = {
      userId: s.userId, yetAnotherServiceToken: s.serviceToken, serviceToken: s.serviceToken, locale: 'ru_RU',
      timezone: `GMT${tz >= 0 ? '+' : '-'}${String(Math.floor(Math.abs(tz) / 60)).padStart(2, '0')}:${String(Math.abs(tz) % 60).padStart(2, '0')}`,
      is_daylight: '0', dst_offset: '0', channel: 'MI_APP_STORE',
    };
    const res = await this.fetch(`${url}?${new URLSearchParams(params)}`, {
      method: 'POST',
      headers: {
        'User-Agent': s.agent, 'Content-Type': 'application/x-www-form-urlencoded', 'Accept-Encoding': 'identity',
        'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2', 'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
        Cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      },
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    if (res.status === 401 || res.status === 403) {
      this.session = null;
      this.o.save(null);
      throw new Error('Xiaomi-облако: вход истёк — войди снова по QR-коду');
    }
    if (res.status !== 200) throw new Error(`Xiaomi-облако ответило ${res.status}`);
    return JSON.parse(rc4(Buffer.from(signed, 'base64'), Buffer.from(text, 'base64')).toString('utf8'));
  }

  // Finds a device by its miIO id across regions (the first look-up remembers the region).
  async findDevice(did: string): Promise<CloudDevice> {
    const known = this.devices.get(did);
    if (known) return known;
    const s = this.session;
    const order = [...new Set([s?.server, ...SERVERS].filter((x): x is string => !!x))];
    for (const server of order) {
      const homes = await this.call(server, '/v2/homeroom/gethome', { fg: true, fetch_share: true, fetch_share_dev: true, limit: 300, app_ver: 7 }).catch(() => null) as
        { result?: { homelist?: { id: string | number; uid: string | number }[]; share_home_list?: { id: string | number; uid: string | number }[] } } | null;
      const list = [...(homes?.result?.homelist ?? []), ...(homes?.result?.share_home_list ?? [])];
      for (const home of list) {
        const r = await this.call(server, '/v2/home/home_device_list', { home_id: Number(home.id), home_owner: Number(home.uid), limit: 200, get_split_device: true, support_smart_home: true }).catch(() => null) as
          { result?: { device_info?: { did: string; name: string; model: string; mac?: string; localip?: string }[] } } | null;
        for (const d of r?.result?.device_info ?? []) {
          this.devices.set(String(d.did), { did: String(d.did), name: d.name, model: d.model, mac: d.mac ?? '', owner: String(home.uid), server, localIp: d.localip ?? null });
        }
        const hit = this.devices.get(did);
        if (hit) {
          if (s && s.server !== server) { s.server = server; this.o.save(s); }
          return hit;
        }
      }
    }
    throw new Error(`устройство ${did} не найдено в Xiaomi-облаке этого аккаунта`);
  }

  // When a device last reported an event ("siid.eiid" of its MIoT spec) to the cloud, in ms; null if not in
  // the last 7 days. Mi Home's own notifications (a humidifier out of water) come from these.
  async lastEvent(did: string, key: string): Promise<number | null> {
    const dev = await this.findDevice(did);
    const now = Math.floor(this.now() / 1000);
    const r = await this.call(dev.server, '/user/get_user_device_data', { did, key, type: 'event', time_start: now - 7 * 86400, time_end: now + 60, limit: 1 }) as
      { result?: { time?: number | string }[] } | null;
    const t = Number(r?.result?.[0]?.time);
    return Number.isFinite(t) && t > 0 ? t * 1000 : null;
  }

  // The raw map file a vacuum uploaded (ijai: object "<owner>/<did>/0").
  async mapFile(dev: CloudDevice, name = '0'): Promise<Buffer> {
    const r = await this.call(dev.server, '/v2/home/get_interim_file_url_pro', { obj_name: `${dev.owner}/${dev.did}/${name}` }) as { result?: { url?: string } };
    const url = r?.result?.url;
    if (!url) throw new Error('облако не отдало карту — пылесос ещё не выгружал её (запусти уборку или открой карту в Mi Home)');
    const res = await this.fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`карта не скачалась (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
}

// ── helpers ──

class Jar {
  private readonly c = new Map<string, string>();
  constructor(init: Record<string, string>) { for (const [k, v] of Object.entries(init)) this.c.set(k, v); }
  take(res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const i = pair!.indexOf('=');
      if (i <= 0) continue;
      const name = pair!.slice(0, i).trim(), value = pair!.slice(i + 1).trim();
      if (value && value !== 'EXPIRED') this.c.set(name, value); else this.c.delete(name);
    }
  }
  get(name: string): string | undefined { return this.c.get(name); }
  header(): string { return [...this.c].map(([k, v]) => `${k}=${v}`).join('; '); }
}

function mijson(text: string): unknown {
  try { return JSON.parse(text.replace('&&&START&&&', '')); } catch { return {}; }
}

function randomText(from: number, to: number, n: number): string {
  return Array.from(randomBytes(n), (b) => String.fromCharCode(from + (b % (to - from + 1)))).join('');
}

function makeAgent(): string {
  return `${randomText(97, 122, 18)}-${randomText(65, 69, 13)} APP/com.xiaomi.mihome APPV/10.5.201`;
}

export function makeNonce(millis: number): string {
  const b = Buffer.alloc(12);
  randomBytes(8).copy(b);
  b.writeUInt32BE(Math.floor(millis / 60_000), 8);
  return b.toString('base64');
}

export function signedNonce(ssecurity: string, nonce: string): string {
  return createHash('sha256').update(Buffer.concat([Buffer.from(ssecurity, 'base64'), Buffer.from(nonce, 'base64')])).digest('base64');
}

function encSignature(url: string, signed: string, params: Record<string, string>): string {
  const path = url.split('com')[1]!.replace('/app/', '/');
  const parts = ['POST', path, ...Object.entries(params).map(([k, v]) => `${k}=${v}`), signed];
  return createHash('sha1').update(parts.join('&'), 'utf8').digest('base64');
}

export function encryptParams(url: string, signed: string, nonce: string, params: Record<string, string>, ssecurity: string): Record<string, string> {
  const p: Record<string, string> = { ...params };
  p.rc4_hash__ = encSignature(url, signed, p);
  const key = Buffer.from(signed, 'base64');
  for (const k of Object.keys(p)) p[k] = rc4(key, Buffer.from(p[k]!, 'utf8')).toString('base64');
  return { ...p, signature: encSignature(url, signed, p), ssecurity, _nonce: nonce };
}

// RC4 with the first 1024 bytes of the stream dropped (what Mi Home does). Symmetric.
export function rc4(key: Buffer, data: Buffer): Buffer {
  const s = new Uint8Array(256);
  for (let i = 0; i < 256; i++) s[i] = i;
  for (let i = 0, j = 0; i < 256; i++) {
    j = (j + s[i]! + key[i % key.length]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
  }
  let i = 0, j = 0;
  const next = () => {
    i = (i + 1) & 255;
    j = (j + s[i]!) & 255;
    [s[i], s[j]] = [s[j]!, s[i]!];
    return s[(s[i]! + s[j]!) & 255]!;
  };
  for (let n = 0; n < 1024; n++) next();
  const out = Buffer.alloc(data.length);
  for (let n = 0; n < data.length; n++) out[n] = data[n]! ^ next();
  return out;
}
