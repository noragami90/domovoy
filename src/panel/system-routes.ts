// The "Система" tab:
//   GET  /api/system                 CUBE link, Telegram chats, protected devices, door sensors, local backups
//   GET  /api/system/log             last lines of the engine log
//   GET  /api/system/backup?history=1  download a backup file
//   POST /api/system/telegram/chat   {"id": 123, "add": true}
//   POST /api/system/people/:id      {"chat": 123 | null}
//   POST /api/system/protected       {"devices": ["Кондиционер"]}
//   POST /api/system/doors           {"device": "Дверь лоджии", "mode": "closed" | "open"}  (device — the CUBE name)
//   POST /api/system/device          {"cubeName": "…", "label": "Свет в прихожей" | null, "room": "Прихожая" | null}
//   POST /api/system/rooms           {"add": "…"} | {"rename": ["old", "new"]} | {"remove": "…"} | {"move": ["…", -1 | 1]}
//   POST /api/system/cube            {"url": "http://192.168.1.20"}
//   POST /api/system/cube/token      ask CUBE for a token (confirm in its web console within 5 minutes)
//   POST /api/system/backup          make a local copy now
//   POST /api/system/restore         the backup file as the request body (application/octet-stream)
//   POST /api/system/restore-local   {"name": "domovoy-….backup.gz"}
//   POST /api/system/restart
//   POST /api/system/telegram/token  {"token": "123:AA…" | null}
//   POST /api/system/ai              {"key"?: "sk-ant-…" | null, "workspace"?: "…" | null}
//   POST /api/system/password        {"password": "…"}
//   POST /api/system/place           {"lat": 41.7151, "lon": 44.8271} — for sunrise/sunset and the weather
//   POST /api/system/xiaomi          {"id": "vacuum", "name": "Пылесос", "host": "192.168.1.50", "kind": "miio" | "tv", "token"?: "…" | null, "mac"?: "aa:bb:…" | null}
//   POST /api/system/xiaomi/remove   {"id": "vacuum"}
//   POST /api/system/tuya            {"id": "lamp", "name": "Лампа", "host": "192.168.1.60", "deviceId": "bf…", "version": "3.3", "key"?: "…" | null}
//   POST /api/system/tuya/remove     {"id": "lamp"}
//   POST /api/system/tuya/group      {"id": "lustra", "name": "Люстра", "devices": ["zal_1", "zal_2", "zal_3"]}
//   POST /api/system/tuya/group/remove {"id": "lustra"}
//   POST /api/system/xiaomi/cloud/qr     start the QR sign-in to the Xiaomi cloud (for the vacuum map)
//   POST /api/system/xiaomi/cloud/logout forget the cloud session
//   POST /api/system/adopt           copy the container's variables into the settings files
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { SystemControl } from '../system/control.ts';
import { HttpError, json, readJson, readRaw, SECURITY } from './http.ts';

const MAX_BACKUP = 200 * 1_048_576;

export async function systemRoute(req: IncomingMessage, res: ServerResponse, path: string, url: URL, sys: SystemControl): Promise<void> {
  try {
    if (req.method === 'GET') {
      if (path === '/api/system') return json(res, 200, sys.overview());
      if (path === '/api/system/log') return json(res, 200, { lines: sys.logTail() });
      if (path === '/api/system/backup') {
        const { name, data } = sys.backupFile(url.searchParams.get('history') !== '0');
        res.writeHead(200, {
          'content-type': 'application/gzip', 'content-length': String(data.length), 'cache-control': 'no-store', ...SECURITY,
          'content-disposition': `attachment; filename="domovoy-backup.gz"; filename*=UTF-8''${encodeURIComponent(name)}`,
        });
        return void res.end(data);
      }
      throw new HttpError(404, 'не найдено');
    }
    if (req.method !== 'POST') throw new HttpError(405, 'метод не поддерживается');
    if (path === '/api/system/restore') {
      const result = await sys.restore(await readRaw(req, MAX_BACKUP));
      return json(res, 200, { ok: true, ...result });
    }
    const body = await readJson(req);
    if (path === '/api/system/telegram/chat') {
      sys.setChat(Number(body.id), body.add !== false);
      return json(res, 200, { ok: true });
    }
    const person = /^\/api\/system\/people\/([^/]+)$/.exec(path);
    if (person) {
      sys.linkPerson(decodeURIComponent(person[1]!), body.chat === null || body.chat === undefined ? null : Number(body.chat));
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/protected') {
      if (!Array.isArray(body.devices) || body.devices.some((d) => typeof d !== 'string')) throw new HttpError(400, 'devices: список имён');
      sys.setProtected(body.devices as string[]);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/doors') {
      if (typeof body.device !== 'string' || (body.mode !== 'closed' && body.mode !== 'open')) throw new HttpError(400, 'нужны device и mode: closed или open');
      await sys.setDoor(body.device, body.mode);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/device') {
      if (typeof body.cubeName !== 'string') throw new HttpError(400, 'нужен cubeName');
      const pick = (v: unknown) => (v === undefined ? undefined : typeof v === 'string' ? v : null);
      sys.setDeviceMeta(body.cubeName, { label: pick(body.label), room: pick(body.room) });
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/rooms') {
      const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
      const pair = Array.isArray(body.rename) && body.rename.length === 2 ? [String(body.rename[0]), String(body.rename[1])] as [string, string] : undefined;
      const move = Array.isArray(body.move) && (body.move[1] === 1 || body.move[1] === -1) ? [String(body.move[0]), body.move[1]] as [string, -1 | 1] : undefined;
      sys.editRooms({ add: str(body.add), rename: pair, remove: str(body.remove), move });
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/cube') {
      if (typeof body.url !== 'string') throw new HttpError(400, 'нужен url');
      return json(res, 200, { ok: true, bridge: await sys.setCubeUrl(body.url) });
    }
    if (path === '/api/system/cube/token') { sys.requestToken(); return json(res, 200, { ok: true }); }
    if (path === '/api/system/backup') return json(res, 200, { ok: true, name: sys.backupNow() });
    if (path === '/api/system/restore-local') {
      if (typeof body.name !== 'string') throw new HttpError(400, 'нужно имя копии');
      return json(res, 200, { ok: true, ...await sys.restoreLocal(body.name) });
    }
    const opt = (v: unknown) => (v === undefined ? undefined : typeof v === 'string' ? v : null);
    if (path === '/api/system/telegram/token') { sys.settings.setTelegramToken(opt(body.token) ?? null); return json(res, 200, { ok: true }); }
    if (path === '/api/system/place') {
      if (typeof body.lat !== 'number' || typeof body.lon !== 'number') throw new HttpError(400, 'нужны lat и lon числами');
      sys.settings.setPlace(body.lat, body.lon);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/ai') { sys.settings.setAnthropic(opt(body.key), opt(body.workspace)); return json(res, 200, { ok: true }); }
    if (path === '/api/system/password') {
      if (typeof body.password !== 'string') throw new HttpError(400, 'нужен password');
      sys.settings.setPassword(body.password);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/xiaomi') {
      if (typeof body.id !== 'string' || typeof body.name !== 'string' || typeof body.host !== 'string') throw new HttpError(400, 'нужны id, name и host');
      sys.settings.saveXiaomi(body.id, { name: body.name, host: body.host, kind: body.kind === 'tv' ? 'tv' : 'miio', mac: opt(body.mac) }, opt(body.token));
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/xiaomi/remove') {
      if (typeof body.id !== 'string') throw new HttpError(400, 'нужен id');
      sys.settings.removeXiaomi(body.id);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/tuya') {
      if (typeof body.id !== 'string' || typeof body.name !== 'string' || typeof body.host !== 'string' || typeof body.deviceId !== 'string') throw new HttpError(400, 'нужны id, name, host и deviceId');
      sys.settings.saveTuya(body.id, { name: body.name, host: body.host, deviceId: body.deviceId, version: String(body.version ?? '3.3') }, opt(body.key));
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/tuya/group') {
      if (typeof body.id !== 'string' || typeof body.name !== 'string' || !Array.isArray(body.devices) || !body.devices.every((d: unknown) => typeof d === 'string')) throw new HttpError(400, 'нужны id, name и devices (список id ламп)');
      sys.settings.saveTuyaGroup(body.id, { name: body.name, devices: body.devices });
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/tuya/group/remove') {
      if (typeof body.id !== 'string') throw new HttpError(400, 'нужен id');
      sys.settings.removeTuyaGroup(body.id);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/tuya/remove') {
      if (typeof body.id !== 'string') throw new HttpError(400, 'нужен id');
      sys.settings.removeTuya(body.id);
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/xiaomi/cloud/qr') return json(res, 200, await sys.settings.cloudQr());
    if (path === '/api/system/xiaomi/cloud/logout') {
      sys.settings.cloudLogout();
      return json(res, 200, { ok: true });
    }
    if (path === '/api/system/adopt') return json(res, 200, { ok: true, moved: sys.settings.adopt() });
    if (path === '/api/system/restart') {
      json(res, 200, { ok: true });
      return sys.restart();
    }
    throw new HttpError(404, 'не найдено');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, (err as Error).message);
  }
}
