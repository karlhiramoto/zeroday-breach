import { describe, expect, it } from 'vitest';
import {
  buildInviteUrl,
  DEFAULT_LOCAL_SIGNALING_URL,
  resolveDefaultSignalingUrl,
} from '../src/net/signalingUrl.js';

describe('resolveDefaultSignalingUrl', () => {
  it('prefers ?signaling= query param over env and location origin', () => {
    const url = resolveDefaultSignalingUrl(
      {
        search: '?signaling=https%3A%2F%2Fcustom.example.com%2F',
        protocol: 'https:',
        hostname: 'zdb-signaling.example.workers.dev',
        origin: 'https://zdb-signaling.example.workers.dev',
      },
      'https://env.example.com'
    );
    expect(url).toBe('https://custom.example.com');
  });

  it('prefers VITE_SIGNALING_URL over same-origin fallback and strips trailing slashes', () => {
    const url = resolveDefaultSignalingUrl(
      {
        search: '',
        protocol: 'https:',
        hostname: 'zdb-signaling.example.workers.dev',
        origin: 'https://zdb-signaling.example.workers.dev',
      },
      'https://env.example.com///'
    );
    expect(url).toBe('https://env.example.com');
  });

  it('defaults to window.location.origin on deployed HTTPS origins', () => {
    const url = resolveDefaultSignalingUrl(
      {
        search: '',
        protocol: 'https:',
        hostname: 'zdb-signaling.example.workers.dev',
        origin: 'https://zdb-signaling.example.workers.dev',
      },
      undefined
    );
    expect(url).toBe('https://zdb-signaling.example.workers.dev');
  });

  it('keeps local signaling default on HTTP LAN/dev and Playwright preview origins', () => {
    for (const loc of [
      {
        search: '',
        protocol: 'http:',
        hostname: '192.168.63.4',
        origin: 'http://192.168.63.4:5173',
      },
      {
        search: '',
        protocol: 'http:',
        hostname: '127.0.0.1',
        origin: 'http://127.0.0.1:4173',
      },
      {
        search: '',
        protocol: 'http:',
        hostname: 'localhost',
        origin: 'http://localhost:5173',
      },
    ]) {
      expect(resolveDefaultSignalingUrl(loc, undefined)).toBe(
        DEFAULT_LOCAL_SIGNALING_URL
      );
    }
  });

  it('keeps local signaling default on Capacitor native and HTTPS loopback origins', () => {
    for (const loc of [
      {
        search: '',
        protocol: 'https:',
        hostname: 'localhost',
        origin: 'https://localhost',
      },
      {
        search: '',
        protocol: 'capacitor:',
        hostname: 'localhost',
        origin: 'capacitor://localhost',
      },
      {
        search: '',
        protocol: 'https:',
        hostname: '127.0.0.1',
        origin: 'https://127.0.0.1:5173',
      },
      {
        search: '',
        protocol: 'https:',
        hostname: '[::1]',
        origin: 'https://[::1]:5173',
      },
      {
        search: '',
        protocol: 'https:',
        hostname: '::1',
        origin: 'https://[::1]:5173',
      },
    ]) {
      expect(resolveDefaultSignalingUrl(loc, undefined)).toBe(
        DEFAULT_LOCAL_SIGNALING_URL
      );
    }
  });

  it('ignores slash-only ?signaling=/ and VITE_SIGNALING_URL=/ values', () => {
    expect(
      resolveDefaultSignalingUrl(
        {
          search: '?signaling=///',
          protocol: 'https:',
          hostname: 'zdb-signaling.example.workers.dev',
          origin: 'https://zdb-signaling.example.workers.dev',
        },
        '/'
      )
    ).toBe('https://zdb-signaling.example.workers.dev');
  });
});

describe('buildInviteUrl', () => {
  it('omits ?signaling= when signaling matches same-origin (even with trailing slash)', () => {
    expect(
      buildInviteUrl(
        '6UZVGD',
        'https://zdb-signaling.example.workers.dev',
        'https://zdb-signaling.example.workers.dev/'
      )
    ).toBe('https://zdb-signaling.example.workers.dev/join/6UZVGD');
  });

  it('omits ?signaling= for default local signaling URL', () => {
    expect(
      buildInviteUrl(
        '6UZVGD',
        'http://127.0.0.1:4173',
        DEFAULT_LOCAL_SIGNALING_URL
      )
    ).toBe('http://127.0.0.1:4173/join/6UZVGD');
  });

  it('includes ?signaling= when signaling differs from origin and local default', () => {
    expect(
      buildInviteUrl(
        '6UZVGD',
        'https://game.example.com',
        'https://sig.example.com/'
      )
    ).toBe(
      'https://game.example.com/join/6UZVGD?signaling=https%3A%2F%2Fsig.example.com'
    );
  });

  it('returns empty string when roomCode or origin is missing', () => {
    expect(
      buildInviteUrl(undefined, 'https://game.example.com', 'https://game.example.com')
    ).toBe('');
    expect(buildInviteUrl('6UZVGD', undefined, 'https://game.example.com')).toBe('');
  });
});
