/**
 * ZERO DAY BREACH — Pure STUN WebRTC Signaling Wire Protocol
 *
 * Architectural invariant: STRICTLY ZERO GAMEPLAY RELAY.
 * Only WebRTC session bootstrap (offer, answer, ice), lobby readiness (ready, start),
 * and explicit disconnect (leave) messages are permitted.
 */

export const ROOM_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_LENGTH = 6;
export const ROOM_CODE_PREFIX = 'ZDB-';

export const MAX_SIGNAL_BYTES = 32768;
export const MAX_PEERS_PER_ROOM = 4;
export const ROOM_TTL_MS = 120_000;
export const STUN_SERVER_URL = 'stun:stun.cloudflare.com:3478';
export const MAX_VALID_SIGNALS_PER_PEER = 64;
export const MAX_INVALID_SIGNALS_PER_PEER = 8;

export const MAX_CALLSIGN_LENGTH = 24;
export const MAX_PEER_ID_LENGTH = 64;
export const MAX_SDP_LENGTH = 28_000;
export const MAX_CANDIDATE_LENGTH = 4_096;
export const MAX_MAP_ID_LENGTH = 64;

const ROOM_CODE_CHAR_SET = new Set(ROOM_CODE_ALPHABET.split(''));
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: false });

export interface IceCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface PeerInfo {
  peerId: string;
  playerId: number;
  teamId: number;
  callsign: string;
  ready: boolean;
  isHost: boolean;
}

export interface PeerAttachment extends PeerInfo {
  signalCount: number;
  invalidCount: number;
}

export function toPeerInfo(att: PeerAttachment): PeerInfo {
  return {
    peerId: att.peerId,
    playerId: att.playerId,
    teamId: att.teamId,
    callsign: att.callsign,
    ready: att.ready,
    isHost: att.isHost,
  };
}

export type ClientSignalMessage =
  | { type: 'offer'; targetPeerId: string; sdp: string }
  | { type: 'answer'; targetPeerId: string; sdp: string }
  | { type: 'ice'; targetPeerId: string; candidate: IceCandidateInit }
  | { type: 'ready'; ready: boolean }
  | { type: 'start'; mapId: string; seed: number }
  | { type: 'leave' };

export type SignalErrorCode =
  | 'PAYLOAD_TOO_LARGE'
  | 'INVALID_JSON'
  | 'INVALID_SIGNAL'
  | 'ROOM_FULL'
  | 'ROOM_NOT_FOUND'
  | 'TARGET_NOT_FOUND'
  | 'HOST_ONLY'
  | 'ROOM_EXPIRED'
  | 'RATE_LIMITED';

export type ServerSignalMessage =
  | {
      type: 'welcome';
      roomCode: string;
      displayCode: string;
      peerId: string;
      playerId: number;
      teamId: number;
      isHost: boolean;
      peers: PeerInfo[];
    }
  | { type: 'peer-joined'; peer: PeerInfo }
  | { type: 'peer-left'; peerId: string; playerId: number; reason?: string; newHostPeerId?: string }
  | { type: 'offer'; fromPeerId: string; sdp: string }
  | { type: 'answer'; fromPeerId: string; sdp: string }
  | { type: 'ice'; fromPeerId: string; candidate: IceCandidateInit }
  | { type: 'ready'; fromPeerId: string; ready: boolean }
  | { type: 'start'; fromPeerId: string; mapId: string; seed: number }
  | { type: 'error'; code: SignalErrorCode; message: string };

export type ClientSignalValidationResult =
  | { ok: true; message: ClientSignalMessage }
  | { ok: false; code: 'PAYLOAD_TOO_LARGE' | 'INVALID_JSON' | 'INVALID_SIGNAL'; message: string };

/**
 * Generates a cryptographically random 6-character unambiguous room code.
 * Alphabet size is 32 (2^5), so masking with 0x1f introduces zero modulo bias.
 */
export function generateRoomCode(
  getRandomBytes?: (length: number) => Uint8Array
): string {
  let bytes: Uint8Array;
  if (getRandomBytes) {
    bytes = getRandomBytes(ROOM_CODE_LENGTH);
  } else {
    const generated = new Uint8Array(ROOM_CODE_LENGTH);
    crypto.getRandomValues(generated);
    bytes = generated;
  }

  let code = '';
  for (let i = 0; i < ROOM_CODE_LENGTH; i++) {
    const b = bytes[i] ?? 0;
    const ch = ROOM_CODE_ALPHABET[b & 31];
    if (!ch) {
      throw new Error('Room code alphabet indexing invariant violated');
    }
    code += ch;
  }
  return code;
}

/**
 * Normalizes a room code (accepting `ZDB-XXXXXX` or `XXXXXX`, case-insensitive)
 * into a strict 6-char uppercase code. Returns `null` if invalid.
 */
export function normalizeRoomCode(input: unknown): string | null {
  if (typeof input !== 'string') {
    return null;
  }
  let normalized = input.trim().toUpperCase();
  if (normalized.startsWith(ROOM_CODE_PREFIX)) {
    normalized = normalized.slice(ROOM_CODE_PREFIX.length);
  }
  if (normalized.length !== ROOM_CODE_LENGTH) {
    return null;
  }
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (!ch || !ROOM_CODE_CHAR_SET.has(ch)) {
      return null;
    }
  }
  return normalized;
}

export function isValidRoomCode(input: unknown): boolean {
  return normalizeRoomCode(input) !== null;
}

export function formatDisplayRoomCode(code: string): string {
  const normalized = normalizeRoomCode(code);
  if (!normalized) {
    throw new Error(`Invalid room code: ${code}`);
  }
  return `${ROOM_CODE_PREFIX}${normalized}`;
}

export function sanitizeCallsign(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') {
    return fallback;
  }
  // Strip ASCII control characters and DEL
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  return cleaned.slice(0, MAX_CALLSIGN_LENGTH);
}

/**
 * Allocates the lowest free player slot (0..MAX_PEERS_PER_ROOM-1) and balanced teamId (0 or 1).
 * Returns null if the room is already at capacity.
 */
export function allocatePeerSlot(
  existingPeers: readonly PeerInfo[]
): { playerId: number; teamId: number; isHost: boolean } | null {
  if (existingPeers.length >= MAX_PEERS_PER_ROOM) {
    return null;
  }
  const usedSlots = new Set<number>();
  let hasHost = false;
  for (const peer of existingPeers) {
    usedSlots.add(peer.playerId);
    if (peer.isHost) {
      hasHost = true;
    }
  }
  for (let playerId = 0; playerId < MAX_PEERS_PER_ROOM; playerId++) {
    if (!usedSlots.has(playerId)) {
      return {
        playerId,
        teamId: playerId % 2,
        isHost: !hasHost,
      };
    }
  }
  return null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidTargetPeerId(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= MAX_PEER_ID_LENGTH && trimmed === value;
}

function validateIceCandidate(raw: unknown): IceCandidateInit | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  if (typeof raw['candidate'] !== 'string' || raw['candidate'].length > MAX_CANDIDATE_LENGTH) {
    return null;
  }

  const out: IceCandidateInit = { candidate: raw['candidate'] };

  if (raw['sdpMid'] !== undefined) {
    if (raw['sdpMid'] !== null && (typeof raw['sdpMid'] !== 'string' || raw['sdpMid'].length > 64)) {
      return null;
    }
    out.sdpMid = raw['sdpMid'];
  }

  if (raw['sdpMLineIndex'] !== undefined) {
    if (
      raw['sdpMLineIndex'] !== null &&
      (typeof raw['sdpMLineIndex'] !== 'number' ||
        !Number.isInteger(raw['sdpMLineIndex']) ||
        raw['sdpMLineIndex'] < 0 ||
        raw['sdpMLineIndex'] > 65535)
    ) {
      return null;
    }
    out.sdpMLineIndex = raw['sdpMLineIndex'];
  }

  if (raw['usernameFragment'] !== undefined) {
    if (
      raw['usernameFragment'] !== null &&
      (typeof raw['usernameFragment'] !== 'string' || raw['usernameFragment'].length > 256)
    ) {
      return null;
    }
    out.usernameFragment = raw['usernameFragment'];
  }

  return out;
}

/**
 * Strictly validates an incoming client signaling frame.
 * Enforces MAX_SIGNAL_BYTES (32 KB) and rejects any non-signaling/gameplay payload.
 */
export function validateClientSignal(
  raw: string | ArrayBuffer | Uint8Array
): ClientSignalValidationResult {
  let byteLength: number;
  let text: string;

  if (typeof raw === 'string') {
    byteLength = textEncoder.encode(raw).byteLength;
    if (byteLength > MAX_SIGNAL_BYTES) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: `Signal payload exceeds ${MAX_SIGNAL_BYTES} bytes`,
      };
    }
    text = raw;
  } else {
    const view = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    byteLength = view.byteLength;
    if (byteLength > MAX_SIGNAL_BYTES) {
      return {
        ok: false,
        code: 'PAYLOAD_TOO_LARGE',
        message: `Signal payload exceeds ${MAX_SIGNAL_BYTES} bytes`,
      };
    }
    text = textDecoder.decode(view);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      code: 'INVALID_JSON',
      message: 'Malformed JSON payload',
    };
  }

  if (!isPlainRecord(parsed) || typeof parsed['type'] !== 'string') {
    return {
      ok: false,
      code: 'INVALID_SIGNAL',
      message: 'Signal must be a JSON object with a string type',
    };
  }

  switch (parsed['type']) {
    case 'offer': {
      const targetPeerId = parsed['targetPeerId'];
      const sdp = parsed['sdp'];
      if (!isValidTargetPeerId(targetPeerId)) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid offer targetPeerId' };
      }
      if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP_LENGTH) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid offer SDP payload' };
      }
      return { ok: true, message: { type: 'offer', targetPeerId, sdp } };
    }

    case 'answer': {
      const targetPeerId = parsed['targetPeerId'];
      const sdp = parsed['sdp'];
      if (!isValidTargetPeerId(targetPeerId)) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid answer targetPeerId' };
      }
      if (typeof sdp !== 'string' || sdp.length === 0 || sdp.length > MAX_SDP_LENGTH) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid answer SDP payload' };
      }
      return { ok: true, message: { type: 'answer', targetPeerId, sdp } };
    }

    case 'ice': {
      const targetPeerId = parsed['targetPeerId'];
      if (!isValidTargetPeerId(targetPeerId)) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid ice targetPeerId' };
      }
      const candidate = validateIceCandidate(parsed['candidate']);
      if (!candidate) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid ICE candidate payload' };
      }
      return { ok: true, message: { type: 'ice', targetPeerId, candidate } };
    }

    case 'ready': {
      const ready = parsed['ready'];
      if (typeof ready !== 'boolean') {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'ready field must be a boolean' };
      }
      return { ok: true, message: { type: 'ready', ready } };
    }

    case 'start': {
      const mapIdRaw = parsed['mapId'];
      const seed = parsed['seed'];
      if (typeof mapIdRaw !== 'string') {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'start mapId must be a string' };
      }
      const mapId = mapIdRaw.trim();
      if (mapId.length === 0 || mapId.length > MAX_MAP_ID_LENGTH) {
        return { ok: false, code: 'INVALID_SIGNAL', message: 'Invalid start mapId length' };
      }
      if (
        typeof seed !== 'number' ||
        !Number.isInteger(seed) ||
        seed < 0 ||
        seed > 0xffffffff
      ) {
        return {
          ok: false,
          code: 'INVALID_SIGNAL',
          message: 'start seed must be an unsigned 32-bit integer',
        };
      }
      return { ok: true, message: { type: 'start', mapId, seed } };
    }

    case 'leave': {
      return { ok: true, message: { type: 'leave' } };
    }

    default:
      return {
        ok: false,
        code: 'INVALID_SIGNAL',
        message: 'Unsupported or non-signaling message type rejected (zero gameplay relay)',
      };
  }
}

export function serializeServerSignal(message: ServerSignalMessage): string {
  return JSON.stringify(message);
}

/**
 * Checks whether an HTTP/WebSocket Origin header is permitted by ALLOWED_ORIGINS.
 * Missing Origin headers (native/non-browser clients) are allowed.
 */
export function isOriginAllowed(
  allowedOriginsEnv: string | undefined,
  requestOrigin: string | null
): boolean {
  if (requestOrigin === null) {
    return true;
  }
  const configured = (allowedOriginsEnv ?? '*').trim();
  if (configured === '*' || configured.length === 0) {
    return true;
  }
  const allowedList = configured
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
  return allowedList.includes(requestOrigin);
}

/**
 * Helper to resolve CORS headers given an ALLOWED_ORIGINS config string and request Origin.
 */
export function buildCorsHeaders(
  allowedOriginsEnv: string | undefined,
  requestOrigin: string | null
): Record<string, string> {
  const configured = (allowedOriginsEnv ?? '*').trim();
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
  };

  if (configured === '*' || configured.length === 0) {
    headers['Access-Control-Allow-Origin'] = '*';
    return headers;
  }

  const allowedList = configured
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  if (requestOrigin && allowedList.includes(requestOrigin)) {
    headers['Access-Control-Allow-Origin'] = requestOrigin;
    headers['Vary'] = 'Origin';
  }
  return headers;
}
