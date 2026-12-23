import { DurableObject } from 'cloudflare:workers';
import { randomInt } from 'node:crypto';
import { act, advance, createRoom, GameError, join, snapshot, spectatorSnapshot, type Room } from '../src/game.ts';
import { inviteQr } from '../src/invite.ts';

interface Bindings {
  ASSETS: Fetcher;
  ROOMS: DurableObjectNamespace<GameRoom>;
}

const day = 86_400_000;
const roomPath = /^\/api\/rooms\/([A-Z2-9]{6})(?:\/(join|events|action|spectate|qr))?$/;
const codeAlphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const headers = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self' https: wss: ws:; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

function json(value: unknown, status = 200, cookie?: string) {
  return Response.json(value, {
    status,
    headers: cookie ? { ...headers, 'Set-Cookie': cookie } : headers,
  });
}

function failure(error: unknown) {
  if (error instanceof GameError) return json({ error: error.message }, error.status);
  console.error(error);
  return json({ error: 'サーバーで問題が発生しました。' }, 500);
}

function sameOrigin(request: Request) {
  const origin = request.headers.get('Origin');
  return request.headers.get('Sec-Fetch-Site') !== 'cross-site' &&
    (!origin || origin === new URL(request.url).origin);
}

async function requestBody(request: Request): Promise<Record<string, unknown>> {
  if (!sameOrigin(request) || request.headers.get('Content-Type')?.split(';')[0] !== 'application/json') {
    throw new GameError('リクエスト形式が無効です。', 415);
  }
  const reader = request.body?.getReader();
  if (!reader) throw new GameError('入力形式が無効です。');
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) {
        await reader.cancel();
        throw new GameError('入力が長すぎます。', 413);
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const parsed: unknown = JSON.parse(text + decoder.decode());
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed as Record<string, unknown>;
  } catch {
    throw new GameError('入力形式が無効です。');
  }
}

function member(data: Record<string, unknown>) {
  const name = typeof data.name === 'string' ? data.name.trim() : '';
  if (!name || Array.from(name).length > 16) throw new GameError('ニックネームは1〜16文字で入力してください。');
  return { name, id: crypto.randomUUID(), token: crypto.randomUUID() };
}

function sessionCookie(room: Room, player: Room['players'][number], request: Request) {
  return [
    'mission_session=' + player.token,
    'Path=/api/rooms/' + room.code,
    'HttpOnly', 'SameSite=Strict', 'Max-Age=86400',
    ...(new URL(request.url).protocol === 'https:' ? ['Secure'] : []),
  ].join('; ');
}

function view(room: Room, id: string) {
  return { ...snapshot(room, id, Date.now()), transport: 'websocket' };
}

export class GameRoom extends DurableObject<Bindings> {
  private broadcast(room: Room) {
    for (const socket of this.ctx.getWebSockets()) {
      const id = socket.deserializeAttachment() as string;
      if (!room.players.some(player => player.id === id)) continue;
      try {
        socket.send(JSON.stringify(view(room, id)));
      } catch {
        socket.close(1011, 'Reconnect');
      }
    }
  }

  private async save(room: Room) {
    await this.ctx.storage.transaction(async txn => {
      await txn.put('room', room);
      await txn.setAlarm(Math.min(room.deadline ?? Infinity, room.updated + day));
    });
    this.broadcast(room);
  }

  private async current() {
    const room = await this.ctx.storage.get<Room>('room');
    if (!room) return undefined;
    const now = Date.now();
    if (now >= room.updated + day) {
      await this.ctx.storage.delete('room');
      for (const socket of this.ctx.getWebSockets()) socket.close(1000, 'Room expired');
      return undefined;
    }
    if (advance(room, now)) await this.save(room);
    return room;
  }

  async alarm() {
    await this.current();
  }

  async fetch(request: Request): Promise<Response> {
    try {
      const route = roomPath.exec(new URL(request.url).pathname);
      if (!route) throw new GameError('ページが見つかりません。', 404);
      const [, code, endpoint] = route;
      const method = request.method;
      const data = method === 'POST' ? await requestBody(request) : {};
      // Serialize room mutations with broadcasts, including when storage is awaited.
      return await this.ctx.blockConcurrencyWhile(async () => {
        try {
          return await this.handleRoom(request, code, endpoint, data);
        } catch (error) {
          return failure(error);
        }
      });
    } catch (error) {
      return failure(error);
    }
  }

  private async handleRoom(request: Request, code: string, endpoint: string | undefined, data: Record<string, unknown>) {
    const method = request.method;
    let room = await this.current();
    if (method === 'POST' && !endpoint) {
      if (room) throw new GameError('ルームコードが使用中です。', 409);
      const host = member(data);
      room = createRoom(code, host, Date.now());
      await this.save(room);
      return json(view(room, host.id), 201, sessionCookie(room, host, request));
    }
    if (!room) throw new GameError('ルームが見つかりません。', 404);
    if (method === 'GET' && endpoint === 'spectate') {
      return json(spectatorSnapshot(room, Date.now()));
    }
    if (method === 'GET' && endpoint === 'qr') {
      const svg = inviteQr(code, new URL(request.url).searchParams.get('origin'));
      return new Response(svg, { headers: { ...headers, 'Content-Type': 'image/svg+xml; charset=utf-8' } });
    }
    const token = /(?:^|;\s*)mission_session=([\w-]+)/.exec(request.headers.get('Cookie') ?? '')?.[1];
    const player = room.players.find(entry => entry.token === token);
    if (method === 'POST' && endpoint === 'join') {
      if (player) return json(view(room, player.id));
      const guest = member(data);
      join(room, guest, Date.now());
      await this.save(room);
      return json(view(room, guest.id), 200, sessionCookie(room, guest, request));
    }
    if (!player) throw new GameError('このブラウザの参加情報がありません。', 401);
    if (method === 'GET' && endpoint === 'events') {
      if (!sameOrigin(request) || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        throw new GameError('WebSocket接続が必要です。', 400);
      }
      const { 0: client, 1: server } = new WebSocketPair();
      server.serializeAttachment(player.id);
      this.ctx.acceptWebSocket(server);
      server.send(JSON.stringify(view(room, player.id)));
      return new Response(null, { status: 101, webSocket: client });
    }
    if (method === 'POST' && endpoint === 'action') {
      act(room, player.id, data, Date.now());
      await this.save(room);
    } else if (method !== 'GET' || endpoint) {
      throw new GameError('操作が見つかりません。', 404);
    }
    return json(view(room, player.id));
  }
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/rooms' && request.method === 'POST') {
      try {
        const data = await requestBody(request);
        member(data);
        for (let attempt = 0; attempt < 5; attempt++) {
          const code = Array.from({ length: 6 }, () => codeAlphabet[randomInt(codeAlphabet.length)]).join('');
          url.pathname = '/api/rooms/' + code;
          const response = await env.ROOMS.getByName(code).fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          });
          if (response.status !== 409) return response;
        }
        return json({ error: 'ルームを作成できませんでした。もう一度お試しください。' }, 503);
      } catch (error) {
        return failure(error);
      }
    }
    if (url.pathname.startsWith('/api/')) {
      const route = roomPath.exec(url.pathname);
      if (!route || (!route[2] && request.method !== 'GET')) {
        return json({ error: 'ページが見つかりません。' }, 404);
      }
      return env.ROOMS.getByName(route[1]).fetch(request);
    }
    const asset = await env.ASSETS.fetch(request);
    const response = new Response(asset.body, asset);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    response.headers.set('Content-Security-Policy', headers['Content-Security-Policy']
      .replace('https: wss: ws:', scheme + '//' + url.host));
    return response;
  },
} satisfies ExportedHandler<Bindings>;
