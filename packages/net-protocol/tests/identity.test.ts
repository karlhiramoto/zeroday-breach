import { describe, expect, it } from 'vitest';
import {
  DEFAULT_IDENTITY_STORAGE_KEY,
  exportRecoveryKey,
  generateIdentity,
  getDefaultIdentityStorage,
  importRecoveryKey,
  isValidCallsign,
  loadOrCreateIdentity,
  MemoryIdentityStorage,
  RECOVERY_KEY_PREFIX,
  sanitizeCallsign,
  signReplayPayload,
  verifyReplaySignature,
} from '../src/identity.js';

describe('Callsign Sanitization', () => {
  it('preserves valid 3-18 char alphanumeric/underscore/dash callsigns', () => {
    expect(sanitizeCallsign('Zero_Day-01')).toBe('Zero_Day-01');
    expect(isValidCallsign('Zero_Day-01')).toBe(true);
    expect(isValidCallsign('ab')).toBe(false);
    expect(isValidCallsign('a'.repeat(19))).toBe(false);
    expect(isValidCallsign('bad!name')).toBe(false);
  });

  it('sanitizes whitespace, disallowed symbols, short strings, and overlong strings', () => {
    const cases = [
      '  Cyber Punk  ',
      '<script>alert(1)</script>',
      'a',
      'ab',
      '',
      '!!!@@@###',
      'this_callsign_is_way_too_long_for_the_hud_12345',
    ];

    for (const raw of cases) {
      const sanitized = sanitizeCallsign(raw);
      expect(isValidCallsign(sanitized)).toBe(true);
      expect(sanitized.length).toBeGreaterThanOrEqual(3);
      expect(sanitized.length).toBeLessThanOrEqual(18);
    }

    expect(sanitizeCallsign('  Cyber Punk  ')).toBe('Cyber_Punk');
    expect(sanitizeCallsign('ab')).toBe('ab0');
    expect(sanitizeCallsign('!!!')).toBe('RUNNER_01');
  });
});

describe('WebCrypto Ed25519 Identity, Signing & Verification', () => {
  it('generates a valid Ed25519 identity, signs string & binary payloads, and rejects tampering', async () => {
    const alice = await generateIdentity('Alice_99');
    const bob = await generateIdentity('Bob_01');

    expect(alice.version).toBe(1);
    expect(alice.algorithm).toBe('Ed25519');
    expect(alice.callsign).toBe('Alice_99');
    expect(alice.id).toMatch(/^zdb_[0-9a-f]{16}$/);
    expect(alice.id).not.toBe(bob.id);

    const replayPayload = JSON.stringify({
      mapId: 'NEO_SHIBUYA_ROOFTOP',
      seed: 424242,
      finalHash: 0x9a8b7c6d,
      ticks: 3600,
    });

    const sig = await signReplayPayload(alice, replayPayload);
    expect(await verifyReplaySignature(alice.publicKey, replayPayload, sig)).toBe(true);

    // Tampered payload must be rejected
    const tamperedPayload = replayPayload.replace('3600', '3601');
    expect(await verifyReplaySignature(alice.publicKey, tamperedPayload, sig)).toBe(false);

    // Wrong public key must be rejected
    expect(await verifyReplaySignature(bob.publicKey, replayPayload, sig)).toBe(false);

    // Tampered signature (data bit & trailing padding bit malleation) must be rejected
    const flippedFirstChar = sig.startsWith('A') ? 'B' : 'A';
    const tamperedFirstSig = flippedFirstChar + sig.slice(1);
    expect(await verifyReplaySignature(alice.publicKey, replayPayload, tamperedFirstSig)).toBe(false);

    const flippedLastChar = sig.endsWith('A') ? 'B' : 'A';
    const tamperedLastSig = sig.slice(0, -1) + flippedLastChar;
    expect(await verifyReplaySignature(alice.publicKey, replayPayload, tamperedLastSig)).toBe(false);

    // Malformed key / signature must return false cleanly without throwing
    expect(await verifyReplaySignature('not-a-valid-key', replayPayload, sig)).toBe(false);
    expect(await verifyReplaySignature(alice.publicKey, replayPayload, '$$$invalid$$$')).toBe(false);

    // Binary Uint8Array payload signing & verification
    const binary = new Uint8Array([0x01, 0x02, 0x03, 0xfe, 0xff]);
    const binSig = await signReplayPayload(alice, binary);
    expect(await verifyReplaySignature(alice.publicKey, binary, binSig)).toBe(true);
    const tamperedBinary = new Uint8Array([0x01, 0x02, 0x03, 0xfe, 0x00]);
    expect(await verifyReplaySignature(alice.publicKey, tamperedBinary, binSig)).toBe(false);
  });

  it('exports and imports recovery keys accurately and rejects corrupted/mismatched keys', async () => {
    const original = await generateIdentity('Ghost_Ops');
    const recoveryKey = exportRecoveryKey(original);

    expect(recoveryKey.startsWith(RECOVERY_KEY_PREFIX)).toBe(true);

    const restored = await importRecoveryKey(recoveryKey);
    expect(restored).toEqual(original);

    // Restored identity can still sign and verify against original public key
    const payload = 'daily-ops-replay-hash:abc123';
    const sig = await signReplayPayload(restored, payload);
    expect(await verifyReplaySignature(original.publicKey, payload, sig)).toBe(true);

    // Reject bad prefix / malformed payload
    await expect(importRecoveryKey('WRONG-PREFIX.abc')).rejects.toThrow(/expected prefix/i);
    await expect(importRecoveryKey(`${RECOVERY_KEY_PREFIX}not_valid_json`)).rejects.toThrow(
      /malformed/i
    );

    // Reject mismatched public/private keypair
    const other = await generateIdentity('Other_01');
    const mismatchedKey = exportRecoveryKey({
      ...original,
      publicKey: other.publicKey,
    });
    await expect(importRecoveryKey(mismatchedKey)).rejects.toThrow(/mismatch/i);
  });

  it('persists and reloads identity via IdentityStorage, and backs up corrupted storage before regenerating', async () => {
    const writtenKeys: string[] = [];
    const backing = new MemoryIdentityStorage();
    const storage = {
      getItem: (key: string) => backing.getItem(key),
      setItem: (key: string, value: string) => {
        writtenKeys.push(key);
        backing.setItem(key, value);
      },
      removeItem: (key: string) => backing.removeItem(key),
    };

    const first = await loadOrCreateIdentity(storage, 'NetRunner_7');
    expect(first.callsign).toBe('NetRunner_7');

    const second = await loadOrCreateIdentity(storage, 'Ignored_Name');
    expect(second).toEqual(first);

    // Corrupt storage value -> should back up raw corrupt value before regenerating
    const corruptRaw = '{corrupted-json-with-key-material';
    storage.setItem(DEFAULT_IDENTITY_STORAGE_KEY, corruptRaw);
    const recovered = await loadOrCreateIdentity(storage, 'Fresh_02');
    expect(recovered.callsign).toBe('Fresh_02');
    expect(recovered.id).not.toBe(first.id);

    const backupKey = writtenKeys.find((k) =>
      k.startsWith(`${DEFAULT_IDENTITY_STORAGE_KEY}.corrupt.`)
    );
    expect(backupKey).toBeDefined();
    expect(backing.getItem(backupKey!)).toBe(corruptRaw);

    // Well-formed JSON with mismatched Ed25519 keys (validateStoredIdentity -> null)
    // should also back up before regenerating
    const other = await generateIdentity('Other_Key');
    const mismatchedJson = JSON.stringify({
      ...recovered,
      publicKey: other.publicKey,
    });
    backing.setItem(DEFAULT_IDENTITY_STORAGE_KEY, mismatchedJson);
    const prevBackupCount = writtenKeys.filter((k) =>
      k.startsWith(`${DEFAULT_IDENTITY_STORAGE_KEY}.corrupt.`)
    ).length;

    const regenerated = await loadOrCreateIdentity(storage, 'Fresh_03');
    expect(regenerated.callsign).toBe('Fresh_03');
    expect(regenerated.id).not.toBe(recovered.id);

    const backupKeys = writtenKeys.filter((k) =>
      k.startsWith(`${DEFAULT_IDENTITY_STORAGE_KEY}.corrupt.`)
    );
    expect(backupKeys.length).toBe(prevBackupCount + 1);
    const latestBackupKey = backupKeys[backupKeys.length - 1]!;
    expect(backing.getItem(latestBackupKey)).toBe(mismatchedJson);
  });

  it('propagates backup write failure instead of overwriting corrupt stored identity', async () => {
    const rawCorrupt = '{corrupt-precious-key';
    const backing = new MemoryIdentityStorage();
    backing.setItem(DEFAULT_IDENTITY_STORAGE_KEY, rawCorrupt);

    const quotaFullStorage = {
      getItem: (key: string) => backing.getItem(key),
      setItem: (key: string, value: string) => {
        if (key.startsWith(`${DEFAULT_IDENTITY_STORAGE_KEY}.corrupt.`)) {
          throw new Error('QuotaExceededError: cannot back up');
        }
        backing.setItem(key, value);
      },
    };

    await expect(loadOrCreateIdentity(quotaFullStorage, 'New_01')).rejects.toThrow(
      /QuotaExceededError/i
    );
    // Original raw value must remain intact (not overwritten!)
    expect(backing.getItem(DEFAULT_IDENTITY_STORAGE_KEY)).toBe(rawCorrupt);
  });

  it('falls back to MemoryIdentityStorage when localStorage.setItem throws (e.g. private mode)', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: () => null,
        setItem: () => {
          throw new Error('QuotaExceededError');
        },
        removeItem: () => {},
      },
    });

    try {
      const fallback = getDefaultIdentityStorage();
      expect(fallback).toBeInstanceOf(MemoryIdentityStorage);

      const id = await loadOrCreateIdentity(fallback, 'Private_01');
      expect(id.callsign).toBe('Private_01');
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
    }
  });
});
