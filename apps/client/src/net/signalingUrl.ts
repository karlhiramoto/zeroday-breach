export const DEFAULT_LOCAL_SIGNALING_URL = 'http://127.0.0.1:8787';

export function stripTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

export interface SignalingLocationLike {
  search: string;
  protocol: string;
  hostname: string;
  origin: string;
}

export function resolveDefaultSignalingUrl(
  loc: SignalingLocationLike | undefined = typeof window !== 'undefined'
    ? window.location
    : undefined,
  envSignalingUrl: string | undefined = (
    import.meta as { env?: Record<string, string | undefined> }
  ).env?.['VITE_SIGNALING_URL']
): string {
  if (loc) {
    const params = new URLSearchParams(loc.search);
    const qp = params.get('signaling');
    if (qp) {
      const cleaned = stripTrailingSlashes(qp);
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  if (envSignalingUrl) {
    const cleaned = stripTrailingSlashes(envSignalingUrl);
    if (cleaned.length > 0) {
      return cleaned;
    }
  }
  if (
    loc &&
    loc.protocol === 'https:' &&
    loc.hostname !== 'localhost' &&
    loc.hostname !== '127.0.0.1' &&
    loc.hostname !== '[::1]' &&
    loc.hostname !== '::1'
  ) {
    return stripTrailingSlashes(loc.origin);
  }
  return DEFAULT_LOCAL_SIGNALING_URL;
}

export function buildInviteUrl(
  roomCode: string | null | undefined,
  origin: string | null | undefined,
  signalingUrl: string
): string {
  if (!roomCode || !origin) return '';
  const base = stripTrailingSlashes(origin);
  const normalizedSignaling = stripTrailingSlashes(signalingUrl);
  const qs =
    normalizedSignaling !== DEFAULT_LOCAL_SIGNALING_URL &&
    normalizedSignaling !== base
      ? `?signaling=${encodeURIComponent(normalizedSignaling)}`
      : '';
  return `${base}/join/${roomCode}${qs}`;
}
