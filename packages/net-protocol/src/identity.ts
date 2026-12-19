/**
 * Zero-Signup Local WebCrypto Ed25519 Callsign Identity & Replay Signing.
 *
 * Works identically in headless Node.js (v20+/v24+) and modern Browser / Capacitor WebViews
 * via `globalThis.crypto.subtle` and an injectable `IdentityStorage` adapter.
 */

export const CALLSIGN_MIN_LENGTH = 3;
export const CALLSIGN_MAX_LENGTH = 18;
export const DEFAULT_IDENTITY_STORAGE_KEY = 'zdb.identity.v1';
export const RECOVERY_KEY_PREFIX = 'ZDB-KEY-V1.';

const CALLSIGN_REGEX = /^[A-Za-z0-9_-]{3,18}$/;
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const ED25519_PUBLIC_KEY_BYTES = 32;
const ED25519_SIGNATURE_BYTES = 64;
const REPLAY_SIGNING_DOMAIN = new TextEncoder().encode('zdb:replay:v1:');
const CALLSIGN_PREFIXES = ['GHOST', 'RUNNER', 'PROXY', 'CIPHER', 'DAEMON', 'VECTOR'] as const;

export interface PlayerIdentity {
  readonly version: 1;
  readonly id: string;
  readonly callsign: string;
  readonly algorithm: 'Ed25519';
  /** Base64url-encoded 32-byte raw Ed25519 public key. */
  readonly publicKey: string;
  /** Base64url-encoded PKCS#8 Ed25519 private key. */
  readonly privateKey: string;
  readonly createdAt: string;
}

export interface IdentityStorage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  removeItem?(key: string): void | Promise<void>;
}

/**
 * In-memory storage adapter for headless Node.js tests or restricted browser contexts.
 */
export class MemoryIdentityStorage implements IdentityStorage {
  private readonly store = new Map<string, string>();

  public getItem(key: string): string | null {
    return this.store.get(key) ?? null;
  }

  public setItem(key: string, value: string): void {
    this.store.set(key, value);
  }

  public removeItem(key: string): void {
    this.store.delete(key);
  }
}

/**
 * Wraps browser `localStorage` safely (falling back to `MemoryIdentityStorage` in Node
 * or restricted private-mode WebViews where accessing or writing to `localStorage` throws).
 */
export function getDefaultIdentityStorage(): IdentityStorage {
  try {
    if (typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage !== null) {
      const storage = globalThis.localStorage;
      const probeKey = '__zdb_storage_probe__';
      storage.setItem(probeKey, '1');
      storage.removeItem(probeKey);
      return {
        getItem: (key) => storage.getItem(key),
        setItem: (key, value) => storage.setItem(key, value),
        removeItem: (key) => storage.removeItem(key),
      };
    }
  } catch {
    // Fall through to in-memory storage when browser storage is blocked or quota-locked.
  }
  return new MemoryIdentityStorage();
}

/**
 * Returns true if `input` strictly satisfies the 3..18 `[A-Za-z0-9_-]` callsign rule.
 */
export function isValidCallsign(input: string): boolean {
  return CALLSIGN_REGEX.test(input);
}

/**
 * Sanitizes an arbitrary callsign string to strictly 3..18 `[A-Za-z0-9_-]` characters.
 * Always returns a valid callsign satisfying `isValidCallsign()`.
 */
export function sanitizeCallsign(input: string): string {
  const normalized = input
    .trim()
    .replace(/\s+/g, '_')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, CALLSIGN_MAX_LENGTH);

  if (normalized.length === 0) {
    return 'RUNNER_01';
  }
  if (normalized.length < CALLSIGN_MIN_LENGTH) {
    return normalized.padEnd(CALLSIGN_MIN_LENGTH, '0');
  }
  return normalized;
}

/**
 * Generates a fresh local WebCrypto Ed25519 PlayerIdentity with zero signup required.
 */
export async function generateIdentity(callsign?: string): Promise<PlayerIdentity> {
  const subtle = getSubtleCrypto();
  const generated = await subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  if (!isCryptoKeyPair(generated)) {
    throw new Error('WebCrypto Ed25519 generateKey did not return a CryptoKeyPair.');
  }

  const rawPublic = new Uint8Array(await subtle.exportKey('raw', generated.publicKey));
  const pkcs8Private = new Uint8Array(await subtle.exportKey('pkcs8', generated.privateKey));

  const publicKey = bytesToBase64Url(rawPublic);
  const privateKey = bytesToBase64Url(pkcs8Private);
  const id = await deriveIdentityId(rawPublic);
  const resolvedCallsign =
    callsign !== undefined ? sanitizeCallsign(callsign) : generateDefaultCallsign();

  return {
    version: 1,
    id,
    callsign: resolvedCallsign,
    algorithm: 'Ed25519',
    publicKey,
    privateKey,
    createdAt: new Date().toISOString(),
  };
}

/**
 * Loads an existing validated Ed25519 identity from `storage`, or generates and persists
 * a new one if absent or corrupted.
 */
export async function loadOrCreateIdentity(
  storage: IdentityStorage = getDefaultIdentityStorage(),
  defaultCallsign?: string,
  storageKey: string = DEFAULT_IDENTITY_STORAGE_KEY
): Promise<PlayerIdentity> {
  const existingRaw = await storage.getItem(storageKey);
  if (existingRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(existingRaw);
      const validated = await validateStoredIdentity(parsed);
      if (validated) {
        return validated;
      }
    } catch {
      // Corrupted storage payload — back up before regenerating below.
    }

    // Back up raw key material before overwriting; propagate errors so storage failure
    // (e.g. quota exhaustion) cannot silently destroy the user's only copy of their key.
    await storage.setItem(`${storageKey}.corrupt.${Date.now()}`, existingRaw);
  }

  const created = await generateIdentity(defaultCallsign);
  await storage.setItem(storageKey, JSON.stringify(created));
  return created;
}

interface RecoveryKeyPayload {
  v: 1;
  c: string;
  k: string;
  p: string;
  t: string;
}

/**
 * Exports a portable recovery key string that can restore the player's Ed25519 identity
 * on another device without any server account.
 */
export function exportRecoveryKey(identity: PlayerIdentity): string {
  const payload: RecoveryKeyPayload = {
    v: 1,
    c: sanitizeCallsign(identity.callsign),
    k: identity.publicKey,
    p: identity.privateKey,
    t: identity.createdAt,
  };
  const encoded = bytesToBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  return `${RECOVERY_KEY_PREFIX}${encoded}`;
}

/**
 * Imports and cryptographically verifies a recovery key string, ensuring the private
 * and public keys form a valid matching Ed25519 keypair.
 */
export async function importRecoveryKey(recoveryKey: string): Promise<PlayerIdentity> {
  const trimmed = recoveryKey.trim();
  if (!trimmed.startsWith(RECOVERY_KEY_PREFIX)) {
    throw new Error(`Invalid recovery key: expected prefix "${RECOVERY_KEY_PREFIX}".`);
  }

  const encoded = trimmed.slice(RECOVERY_KEY_PREFIX.length);
  if (encoded.length === 0) {
    throw new Error('Invalid recovery key: empty payload.');
  }

  let parsed: unknown;
  try {
    const jsonText = new TextDecoder().decode(base64UrlToBytes(encoded));
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('Invalid recovery key: malformed base64url or JSON payload.');
  }

  if (!isRecord(parsed) || parsed['v'] !== 1) {
    throw new Error('Invalid recovery key: unsupported version or structure.');
  }

  const callsignRaw = parsed['c'];
  const publicKey = parsed['k'];
  const privateKey = parsed['p'];
  const createdAt = parsed['t'];

  if (
    typeof callsignRaw !== 'string' ||
    typeof publicKey !== 'string' ||
    typeof privateKey !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    throw new Error('Invalid recovery key: missing required key fields.');
  }

  const rawPublic = base64UrlToBytes(publicKey);
  if (rawPublic.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    throw new Error('Invalid recovery key: public key must be 32 bytes.');
  }

  const candidate: PlayerIdentity = {
    version: 1,
    id: await deriveIdentityId(rawPublic),
    callsign: sanitizeCallsign(callsignRaw),
    algorithm: 'Ed25519',
    publicKey,
    privateKey,
    createdAt,
  };

  const keypairValid = await verifyKeyPairConsistency(candidate);
  if (!keypairValid) {
    throw new Error('Invalid recovery key: Ed25519 private/public keypair mismatch or corruption.');
  }

  return candidate;
}

/**
 * Signs a deterministic replay payload (string or bytes) using the player's Ed25519 private key.
 * Returns a base64url-encoded 64-byte signature.
 */
export async function signReplayPayload(
  identity: PlayerIdentity,
  payload: string | Uint8Array
): Promise<string> {
  const subtle = getSubtleCrypto();
  const pkcs8Bytes = base64UrlToBytes(identity.privateKey);
  const privateKey = await subtle.importKey(
    'pkcs8',
    toArrayBuffer(pkcs8Bytes),
    { name: 'Ed25519' },
    false,
    ['sign']
  );

  const dataBytes = withReplayDomainPrefix(payload);
  const sigBuffer = await subtle.sign({ name: 'Ed25519' }, privateKey, toArrayBuffer(dataBytes));
  return bytesToBase64Url(new Uint8Array(sigBuffer));
}

/**
 * Verifies a replay signature against a base64url-encoded 32-byte raw Ed25519 public key.
 * Returns `false` for any tampered payload, mismatched key, or malformed encoding.
 */
export async function verifyReplaySignature(
  publicKey: string,
  payload: string | Uint8Array,
  signature: string
): Promise<boolean> {
  try {
    const subtle = getSubtleCrypto();
    const rawPubBytes = base64UrlToBytes(publicKey);
    const sigBytes = base64UrlToBytes(signature);

    if (
      rawPubBytes.byteLength !== ED25519_PUBLIC_KEY_BYTES ||
      sigBytes.byteLength !== ED25519_SIGNATURE_BYTES
    ) {
      return false;
    }

    const cryptoPubKey = await subtle.importKey(
      'raw',
      toArrayBuffer(rawPubBytes),
      { name: 'Ed25519' },
      false,
      ['verify']
    );

    const dataBytes = withReplayDomainPrefix(payload);
    return await subtle.verify(
      { name: 'Ed25519' },
      cryptoPubKey,
      toArrayBuffer(sigBytes),
      toArrayBuffer(dataBytes)
    );
  } catch {
    return false;
  }
}

async function validateStoredIdentity(parsed: unknown): Promise<PlayerIdentity | null> {
  if (!isRecord(parsed) || parsed['version'] !== 1 || parsed['algorithm'] !== 'Ed25519') {
    return null;
  }

  const callsign = parsed['callsign'];
  const publicKey = parsed['publicKey'];
  const privateKey = parsed['privateKey'];
  const createdAt = parsed['createdAt'];

  if (
    typeof callsign !== 'string' ||
    typeof publicKey !== 'string' ||
    typeof privateKey !== 'string' ||
    typeof createdAt !== 'string'
  ) {
    return null;
  }

  const rawPublic = base64UrlToBytes(publicKey);
  if (rawPublic.byteLength !== ED25519_PUBLIC_KEY_BYTES) {
    return null;
  }

  const candidate: PlayerIdentity = {
    version: 1,
    id: await deriveIdentityId(rawPublic),
    callsign: sanitizeCallsign(callsign),
    algorithm: 'Ed25519',
    publicKey,
    privateKey,
    createdAt,
  };

  return (await verifyKeyPairConsistency(candidate)) ? candidate : null;
}

async function verifyKeyPairConsistency(identity: PlayerIdentity): Promise<boolean> {
  try {
    const probe = 'zdb:identity:self-check:v1';
    const sig = await signReplayPayload(identity, probe);
    return await verifyReplaySignature(identity.publicKey, probe, sig);
  } catch {
    return false;
  }
}

async function deriveIdentityId(rawPublicKey: Uint8Array): Promise<string> {
  const subtle = getSubtleCrypto();
  const digest = new Uint8Array(await subtle.digest('SHA-256', toArrayBuffer(rawPublicKey)));
  let hex = '';
  for (let i = 0; i < 8; i++) {
    const byte = digest[i] ?? 0;
    hex += byte.toString(16).padStart(2, '0');
  }
  return `zdb_${hex}`;
}

function generateDefaultCallsign(): string {
  const cryptoObj = getCrypto();
  const bytes = new Uint8Array(3);
  cryptoObj.getRandomValues(bytes);
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  const prefix = CALLSIGN_PREFIXES[b0 % CALLSIGN_PREFIXES.length] ?? 'RUNNER';
  const suffix = ((b1 << 8) | b2).toString(16).toUpperCase().padStart(4, '0');
  return `${prefix}_${suffix}`;
}

function getCrypto(): Crypto {
  if (typeof globalThis.crypto === 'undefined' || globalThis.crypto === null) {
    throw new Error('WebCrypto API (globalThis.crypto) is unavailable in this environment.');
  }
  return globalThis.crypto;
}

function getSubtleCrypto(): SubtleCrypto {
  const cryptoObj = getCrypto();
  if (!cryptoObj.subtle) {
    throw new Error('WebCrypto SubtleCrypto is unavailable in this environment.');
  }
  return cryptoObj.subtle;
}

function isCryptoKeyPair(value: CryptoKey | CryptoKeyPair): value is CryptoKeyPair {
  return 'publicKey' in value && 'privateKey' in value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function withReplayDomainPrefix(payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const prefixed = new Uint8Array(REPLAY_SIGNING_DOMAIN.byteLength + body.byteLength);
  prefixed.set(REPLAY_SIGNING_DOMAIN, 0);
  prefixed.set(body, REPLAY_SIGNING_DOMAIN.byteLength);
  return prefixed;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function base64UrlToBytes(input: string): Uint8Array {
  if (input.length === 0 || input.length % 4 === 1 || !BASE64URL_REGEX.test(input)) {
    throw new Error('Invalid base64url encoding.');
  }
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const binary = atob(padded + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  // Reject non-canonical trailing padding bits to prevent signature/key malleability.
  if (bytesToBase64Url(out) !== input) {
    throw new Error('Non-canonical base64url encoding.');
  }
  return out;
}
