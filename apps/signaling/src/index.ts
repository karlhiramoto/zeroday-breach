import type { CfExecutionContext, SignalingEnv } from './cloudflare-env';
import {
  STUN_SERVER_URL,
  buildCorsHeaders,
  formatDisplayRoomCode,
  generateRoomCode,
  isOriginAllowed,
  normalizeRoomCode,
} from './protocol';
import { SignalingRoom } from './SignalingRoom';
import { handleSocialRequest } from './socialApi';

export { SignalingRoom, handleSocialRequest };
export { InMemorySocialDb } from './socialApi';
export type { SignalingEnv };

const MAX_ROOM_CREATE_ATTEMPTS = 8;

function jsonResponse(
  data: unknown,
  status: number,
  corsHeaders: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...corsHeaders,
    },
  });
}

function getRoomStub(env: SignalingEnv, roomCode: string) {
  if (typeof env.SIGNALING_ROOM.getByName === 'function') {
    return env.SIGNALING_ROOM.getByName(roomCode);
  }
  const id = env.SIGNALING_ROOM.idFromName(roomCode);
  return env.SIGNALING_ROOM.get(id);
}

const worker = {
  async fetch(
    request: Request,
    env: SignalingEnv,
    _ctx?: CfExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);
    const requestOrigin = request.headers.get('Origin');
    const corsHeaders = buildCorsHeaders(env.ALLOWED_ORIGINS, requestOrigin);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // GET /api/health
    if (request.method === 'GET' && url.pathname === '/api/health') {
      return jsonResponse(
        {
          ok: true,
          mode: 'pure-stun-signaling',
          stun: STUN_SERVER_URL,
        },
        200,
        corsHeaders
      );
    }

    // POST /api/rooms
    if (request.method === 'POST' && url.pathname === '/api/rooms') {
      for (let attempt = 0; attempt < MAX_ROOM_CREATE_ATTEMPTS; attempt++) {
        const roomCode = generateRoomCode();
        const displayCode = formatDisplayRoomCode(roomCode);
        const stub = getRoomStub(env, roomCode);

        const initRes = await stub.fetch('https://signaling.internal/init', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ roomCode }),
        });

        if (initRes.status === 409) {
          // Room code collision; retry with a fresh code
          continue;
        }

        if (!initRes.ok) {
          return jsonResponse(
            { ok: false, error: 'Failed to initialize signaling room' },
            500,
            corsHeaders
          );
        }

        return jsonResponse(
          {
            roomCode,
            displayCode,
            wsPath: `/api/rooms/${roomCode}/ws`,
          },
          201,
          corsHeaders
        );
      }

      return jsonResponse(
        { ok: false, error: 'Unable to allocate unique room code' },
        503,
        corsHeaders
      );
    }

    // GET /api/rooms/:code/ws
    const wsMatch = /^\/api\/rooms\/([^/]+)\/ws\/?$/.exec(url.pathname);
    if (wsMatch && wsMatch[1]) {
      if (request.method !== 'GET') {
        return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405, corsHeaders);
      }

      if (!isOriginAllowed(env.ALLOWED_ORIGINS, requestOrigin)) {
        return jsonResponse(
          { ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Origin not allowed' },
          403,
          corsHeaders
        );
      }

      let rawCode: string;
      try {
        rawCode = decodeURIComponent(wsMatch[1]);
      } catch {
        return jsonResponse(
          { ok: false, code: 'INVALID_ROOM_CODE', message: 'Malformed room code encoding' },
          400,
          corsHeaders
        );
      }

      const roomCode = normalizeRoomCode(rawCode);
      if (!roomCode) {
        return jsonResponse(
          { ok: false, code: 'INVALID_ROOM_CODE', message: 'Invalid 6-char room code' },
          400,
          corsHeaders
        );
      }

      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return jsonResponse(
          { ok: false, error: 'Expected WebSocket upgrade' },
          426,
          corsHeaders
        );
      }

      const stub = getRoomStub(env, roomCode);
      const forwardUrl = new URL(request.url);
      forwardUrl.pathname = `/api/rooms/${roomCode}/ws`;
      forwardUrl.searchParams.set('roomCode', roomCode);

      const forwardReq = new Request(forwardUrl.toString(), request);
      const doResponse = await stub.fetch(forwardReq);

      // WebSocket upgrade (101) cannot be re-wrapped in a new Response
      if (doResponse.status === 101) {
        return doResponse;
      }

      const mergedHeaders = new Headers(doResponse.headers);
      for (const [k, v] of Object.entries(corsHeaders)) {
        mergedHeaders.set(k, v);
      }
      return new Response(doResponse.body, {
        status: doResponse.status,
        statusText: doResponse.statusText,
        headers: mergedHeaders,
      });
    }

    // Social API (/api/daily/* and /api/fortress/*) backed by Cloudflare D1 Free Tier
    const socialResponse = await handleSocialRequest(request, env.SOCIAL_DB, corsHeaders);
    if (socialResponse) {
      return socialResponse;
    }

    return jsonResponse({ ok: false, error: 'Not Found' }, 404, corsHeaders);
  },
};

export default worker;
