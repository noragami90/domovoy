// Xiaomi TV (PatchWall / Mi Box): a small HTTP service on port 6095 takes remote-control key presses,
// no token needed. "isalive" answers only while the TV is on — that is how we know power.
// Turning it on over the network works only if the TV keeps Wi-Fi awake in standby; off always works.
export const TV_PORT = 6095;
export const TV_KEYS = ['power', 'volumeup', 'volumedown', 'home', 'back', 'menu', 'enter', 'up', 'down', 'left', 'right'] as const;

export class MiTv {
  readonly host: string;
  private readonly port: number;
  private readonly fetchImpl: typeof fetch;

  constructor(host: string, o: { port?: number; fetchImpl?: typeof fetch } = {}) {
    this.host = host;
    this.port = o.port ?? TV_PORT;
    this.fetchImpl = o.fetchImpl ?? fetch;
  }

  private async get(path: string, timeoutMs: number): Promise<{ status?: number; msg?: string }> {
    const res = await this.fetchImpl(`http://${this.host}:${this.port}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`телевизор ответил ${res.status}`);
    return res.json() as Promise<{ status?: number; msg?: string }>;
  }

  async alive(): Promise<boolean> {
    try { return (await this.get('/request?action=isalive', 2_000)).status === 0; } catch { return false; }
  }

  async key(code: string): Promise<void> {
    if (!(TV_KEYS as readonly string[]).includes(code)) throw new Error(`кнопки «${code}» нет; есть: ${TV_KEYS.join(', ')}`);
    let r: { status?: number; msg?: string };
    try { r = await this.get(`/controller?action=keyevent&keycode=${code}`, 3_000); } catch { throw new Error('телевизор не отвечает (выключен или спит)'); }
    if (r.status !== 0) throw new Error(`телевизор не принял кнопку: ${r.msg ?? r.status}`);
  }
}
