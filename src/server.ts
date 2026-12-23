import { randomInt, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve, dirname } from 'node:path';
import { act, advance, createRoom, GameError, join, snapshot, spectatorSnapshot, type Room } from './game.ts';
import { inviteQr } from './invite.ts';

const publicFiles: Record<string, [string, string]> = {
  '/': ['index.html', 'text/html'],
  '/favicon.png': ['favicon.png', 'image/png'],
  '/style.css': ['style.css', 'text/css'],
  '/app.js': ['app.js', 'text/javascript'],
};
const DAY = 86_400_000;

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['sec-fetch-site'] === 'cross-site' ||
      req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new GameError('リクエスト形式が無効です。', 415);
  }
  let input = '';
  for await (const chunk of req) {
    input += chunk;
    if (input.length > 4096) throw new GameError('入力が長すぎます。', 413);
  }
  try {
    const data = JSON.parse(input);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new GameError('入力形式が無効です。');
  }
}

function player(data: Record<string, unknown>) {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || Array.from(name).length > 16) throw new GameError('ニックネームは1〜16文字で入力してください。');
  return { name, id: randomUUID(), token: randomUUID() };
}

function json(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function roomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => alphabet[randomInt(alphabet.length)]).join('');
}

export function createApp({ clock = Date.now, dataFile, secureCookie = false }:
  { clock?: () => number; dataFile?: string; secureCookie?: boolean } = {}) {
  const rooms = new Map<string, Room>();
  if (dataFile) {
    try {
      const records = JSON.parse(readFileSync(dataFile, 'utf8')) as Room[];
      for (const room of records) rooms.set(room.code, room);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  const listeners = new Map<string, Set<{ id: string; res: ServerResponse }>>();

  function persist() {
    if (!dataFile) return;
    mkdirSync(dirname(dataFile), { recursive: true, mode: 0o700 });
    const staging = dataFile + '.new';
    writeFileSync(staging, JSON.stringify([...rooms.values()]), { mode: 0o600 });
    renameSync(staging, dataFile);
  }

  function send(room: Room, id: string, res: ServerResponse) {
    if (res.writableLength > 64 * 1024) {
      res.destroy();
      return;
    }
    res.write('data: ' + JSON.stringify(snapshot(room, id, clock())) + '\n\n');
  }

  function publish(room: Room) {
    for (const listener of listeners.get(room.code) ?? []) send(room, listener.id, listener.res);
  }

  function save(room: Room) {
    const previous = rooms.get(room.code);
    rooms.set(room.code, room);
    try {
      persist();
    } catch (error) {
      if (previous) rooms.set(room.code, previous);
      else rooms.delete(room.code);
      throw error;
    }
    publish(room);
  }

  function current(code: string) {
    const existing = rooms.get(code);
    if (!existing) throw new GameError('ルームが見つかりません。', 404);
    if (existing.deadline !== null && clock() >= existing.deadline) {
      const next = structuredClone(existing);
      advance(next, clock());
      save(next);
      return next;
    }
    return existing;
  }

  function setSession(res: ServerResponse, room: Room, member: Room['players'][number]) {
    res.setHeader('Set-Cookie', [
      'mission_session=' + member.token,
      'Path=/api/rooms/' + room.code,
      'HttpOnly', 'SameSite=Strict', 'Max-Age=86400',
      ...(secureCookie ? ['Secure'] : []),
    ].join('; '));
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (method === 'GET' && Object.hasOwn(publicFiles, path)) {
      const [file, mime] = publicFiles[path];
      res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
      res.end(readFileSync(new URL('../public/' + file, import.meta.url)));
      return;
    }
    if (method === 'POST' && path === '/api/rooms') {
      const member = player(await body(req));
      let code = roomCode();
      while (rooms.has(code)) code = roomCode();
      const room = createRoom(code, member, clock());
      save(room);
      setSession(res, room, member);
      return json(res, snapshot(room, member.id, clock()), 201);
    }
    const match = /^\/api\/rooms\/([A-Z2-9]{6})(?:\/(join|events|action|spectate|qr))?$/.exec(path);
    if (!match) throw new GameError('ページが見つかりません。', 404);
    const [, code, endpoint] = match;
    const data = method === 'POST' ? await body(req) : {};
    let room = current(code);
    if (method === 'GET' && endpoint === 'spectate') {
      return json(res, spectatorSnapshot(room, clock()));
    }
    if (method === 'GET' && endpoint === 'qr') {
      const svg = inviteQr(code, url.searchParams.get('origin'));
      res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8' });
      res.end(svg);
      return;
    }
    const token = /(?:^|;\s*)mission_session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
    let member = room.players.find(item => item.token === token);
    if (method === 'POST' && endpoint === 'join') {
      if (!member) {
        member = player(data);
        room = structuredClone(room);
        join(room, member, clock());
        save(room);
        setSession(res, room, member);
      }
      return json(res, snapshot(room, member.id, clock()));
    }
    if (!member) throw new GameError('このブラウザの参加情報がありません。', 401);
    if (method === 'GET' && endpoint === 'events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'X-Accel-Buffering': 'no',
      });
      const subscriptions = listeners.get(code) ?? new Set();
      listeners.set(code, subscriptions);
      const listener = { id: member.id, res };
      subscriptions.add(listener);
      res.on('close', () => {
        subscriptions.delete(listener);
        if (!subscriptions.size) listeners.delete(code);
      });
      send(room, member.id, res);
      return;
    }
    if (method === 'POST' && endpoint === 'action') {
      room = structuredClone(room);
      act(room, member.id, data, clock());
      save(room);
    } else if (method !== 'GET' || endpoint) {
      throw new GameError('操作が見つかりません。', 404);
    }
    return json(res, snapshot(room, member.id, clock()));
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      if (error instanceof GameError) return json(res, { error: error.message }, error.status);
      console.error(error);
      if (res.headersSent) res.destroy();
      else json(res, { error: 'サーバーで問題が発生しました。' }, 500);
    });
  });
  const ticker = setInterval(() => {
    try {
      const now = clock();
      let expired = false;
      for (const [code, room] of rooms) {
        if (!listeners.has(code) && now - room.updated > DAY) {
          rooms.delete(code);
          expired = true;
        } else if (room.deadline !== null && now >= room.deadline) {
          current(code);
        }
      }
      if (expired) persist();
      for (const stream of listeners.values()) {
        for (const { res } of stream) {
          if (res.writableLength > 64 * 1024) res.destroy();
          else res.write(': heartbeat\n\n');
        }
      }
    } catch (error) {
      console.error(error);
    }
  }, 1000).unref();
  server.on('close', () => clearInterval(ticker));
  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 3000);
  const dataFile = resolve(process.env.DATA_FILE ?? '.secret-mission/rooms.json');
  createApp({ dataFile, secureCookie: process.env.SECURE_COOKIE === 'true' })
    .listen(port, process.env.HOST ?? '0.0.0.0', () => console.log('Secret Mission listening on port ' + port));
}
