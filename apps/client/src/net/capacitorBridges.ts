/**
 * Runtime-safe Capacitor Native Bridges & Feature Detection for ZERO DAY BREACH.
 *
 * Uses dynamic `window.Capacitor` runtime detection with ZERO static imports of
 * native Capacitor plugins so the Web PWA bundle stays lean (< 200 KB gzipped)
 * while Capacitor Android/iOS builds unlock Local LAN mDNS/TCP, BLE 5.0 GATT, and Haptics.
 */

import {
  CLOUDFLARE_FREE_ICE_CONFIG,
  SmartTransportSelector,
  WEBRTC_ICE_TIMEOUT_MS,
  type BleDiscoveredDevice,
  type BleNativeBridge,
  type LanConnectionHandle,
  type LanNativeBridge,
  type LanPeerInfo,
  type LanServerHandle,
  type TransportSelectionResult,
  type Unsubscribe,
} from '@zdb/net-protocol';

interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

interface CapacitorPluginLike {
  [method: string]: ((...args: unknown[]) => Promise<unknown>) | undefined;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  isPluginAvailable?: (name: string) => boolean;
  Plugins?: Record<string, CapacitorPluginLike>;
}

export interface PlatformCapabilities {
  readonly isNative: boolean;
  readonly platform: 'web' | 'android' | 'ios';
  readonly lanAvailable: boolean;
  readonly bleAvailable: boolean;
  readonly webrtcAvailable: boolean;
  readonly hapticsAvailable: boolean;
  readonly selection: TransportSelectionResult;
}

function getCapacitorGlobal(): CapacitorGlobal | null {
  if (typeof window === 'undefined') return null;
  const cap = (window as unknown as { Capacitor?: CapacitorGlobal }).Capacitor;
  return cap && typeof cap === 'object' ? cap : null;
}

function hasPlugin(cap: CapacitorGlobal | null, name: string): boolean {
  if (!cap) return false;
  if (typeof cap.isPluginAvailable === 'function') {
    return cap.isPluginAvailable(name);
  }
  return Boolean(cap.Plugins && cap.Plugins[name]);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function decodePluginBytes(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (raw instanceof DataView) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (Array.isArray(raw)) {
    return new Uint8Array(raw.map((n) => Number(n) & 0xff));
  }
  if (typeof raw === 'string') {
    const clean = raw.replace(/\s+/g, '');
    if (clean.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(clean)) {
      const out = new Uint8Array(clean.length / 2);
      for (let i = 0; i < out.length; i++) {
        out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
      }
      return out;
    }
  }
  return null;
}

async function subscribePluginEvent(
  plugin: CapacitorPluginLike,
  eventName: string,
  handler: (event: Record<string, unknown>) => void
): Promise<Unsubscribe> {
  const addListener = plugin['addListener'];
  if (typeof addListener !== 'function') {
    return () => {};
  }
  const handle = (await Promise.resolve(
    addListener(eventName, handler)
  )) as PluginListenerHandle | null;
  return () => {
    if (!handle || typeof handle.remove !== 'function') return;
    try {
      void Promise.resolve(handle.remove()).catch(() => {});
    } catch {
      // Ignore cleanup errors
    }
  };
}

/**
 * Detects native Capacitor capabilities vs Web PWA and evaluates the
 * Local-First Transport Cascade (`LAN -> BLE -> Cloudflare Free STUN`).
 * Never throws even in restricted WebViews where WebRTC is disabled.
 */
export function detectPlatformCapabilities(playerCount = 2): PlatformCapabilities {
  const cap = getCapacitorGlobal();
  const isNative = Boolean(cap?.isNativePlatform?.());
  const rawPlatform = cap?.getPlatform?.() ?? 'web';
  const platform: 'web' | 'android' | 'ios' =
    rawPlatform === 'android' || rawPlatform === 'ios' ? rawPlatform : 'web';

  const lanAvailable =
    isNative && hasPlugin(cap, 'Zeroconf') && hasPlugin(cap, 'TcpClient');
  const bleAvailable = isNative && hasPlugin(cap, 'BluetoothLe');
  const webrtcAvailable =
    typeof globalThis.RTCPeerConnection !== 'undefined' &&
    typeof globalThis.WebSocket !== 'undefined';
  const hapticsAvailable =
    (isNative && hasPlugin(cap, 'Haptics')) ||
    (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function');

  const selector = new SmartTransportSelector();
  let selection: TransportSelectionResult;
  try {
    selection = selector.select({
      playerCount,
      lanAvailable,
      bleAvailable,
      webrtcAvailable,
      allowLoopbackFallback: !lanAvailable && !bleAvailable && !webrtcAvailable,
    });
  } catch {
    selection = {
      selected: 'loopback',
      candidates: ['loopback'],
      rejectedReasons: {
        lan: 'Local LAN unavailable.',
        ble: 'BLE GATT unavailable.',
        'webrtc-cf-stun': 'WebRTC unavailable in this browser/WebView.',
      },
      iceConfig: CLOUDFLARE_FREE_ICE_CONFIG,
      iceTimeoutMs: WEBRTC_ICE_TIMEOUT_MS,
      reason: 'Fallback to local loopback because no P2P transport is available.',
    };
  }

  return {
    isNative,
    platform,
    lanAvailable,
    bleAvailable,
    webrtcAvailable,
    hapticsAvailable,
    selection,
  };
}

/**
 * Safe tactile haptic feedback: uses Capacitor Haptics on native Android/iOS,
 * falls back gracefully to `navigator.vibrate` on mobile web, or no-ops cleanly.
 */
export function triggerHaptic(style: 'light' | 'heavy' | 'success'): void {
  const cap = getCapacitorGlobal();
  const hapticsPlugin = cap?.Plugins?.['Haptics'];
  if (cap?.isNativePlatform?.() && hapticsPlugin) {
    try {
      if (style === 'success' && typeof hapticsPlugin['notification'] === 'function') {
        void hapticsPlugin['notification']({ type: 'SUCCESS' }).catch(() => {});
        return;
      }
      if (typeof hapticsPlugin['impact'] === 'function') {
        void hapticsPlugin['impact']({
          style: style === 'heavy' ? 'HEAVY' : 'LIGHT',
        }).catch(() => {});
        return;
      }
    } catch {
      // Ignore native haptic errors
    }
  }

  if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(style === 'heavy' ? 28 : style === 'success' ? [14, 30, 18] : 10);
    } catch {
      // Ignore vibration permission blocks
    }
  }
}

/**
 * Runtime Capacitor adapter for `LanNativeBridge` (native mDNS `Zeroconf` + `TcpClient`
 * plugins). Returns `null` on Web PWA or when native LAN plugins are not installed.
 */
export function createCapacitorLanBridge(): LanNativeBridge | null {
  const cap = getCapacitorGlobal();
  if (!cap?.isNativePlatform?.()) return null;
  const zeroconf = cap.Plugins?.['Zeroconf'];
  const tcp = cap.Plugins?.['TcpClient'];
  if (!zeroconf || !tcp) return null;

  const makeSocketHandle = (connectionId: string): LanConnectionHandle => {
    const dataHandlers = new Set<(chunk: Uint8Array) => void>();
    const closeHandlers = new Set<(reason?: string) => void>();
    let closed = false;

    const unsubs: Unsubscribe[] = [];
    void subscribePluginEvent(tcp, 'data', (ev) => {
      if (ev['clientId'] !== connectionId) return;
      const bytes = decodePluginBytes(ev['data']);
      if (!bytes) return;
      for (const h of dataHandlers) h(bytes);
    }).then((u) => unsubs.push(u));

    void subscribePluginEvent(tcp, 'close', (ev) => {
      if (ev['clientId'] !== connectionId || closed) return;
      closed = true;
      const reason = typeof ev['reason'] === 'string' ? ev['reason'] : 'remote-closed';
      for (const h of closeHandlers) h(reason);
      dataHandlers.clear();
      closeHandlers.clear();
    }).then((u) => unsubs.push(u));

    return {
      connectionId,
      async send(data: Uint8Array) {
        if (typeof tcp['send'] !== 'function') {
          throw new Error('Capacitor TcpClient.send is not available.');
        }
        await tcp['send']({ clientId: connectionId, data: bytesToHex(data) });
      },
      onData(handler) {
        dataHandlers.add(handler);
        return () => dataHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      async close() {
        if (closed) return;
        closed = true;
        try {
          if (typeof tcp['disconnect'] === 'function') {
            await tcp['disconnect']({ clientId: connectionId });
          }
        } finally {
          for (const u of unsubs) u();
          unsubs.length = 0;
          for (const h of closeHandlers) h('closed');
          dataHandlers.clear();
          closeHandlers.clear();
        }
      },
    };
  };

  return {
    async advertiseService(info: LanPeerInfo): Promise<Unsubscribe> {
      if (typeof zeroconf['register'] !== 'function') {
        throw new Error('Capacitor Zeroconf.register is not available.');
      }
      await zeroconf['register']({
        type: '_zdb._tcp.',
        domain: 'local.',
        name: info.name,
        port: info.port,
        txtRecord: {
          id: info.id,
          players: String(info.playerCount),
          max: String(info.maxPlayers),
        },
      });
      return () => {
        if (typeof zeroconf['unregister'] === 'function') {
          void zeroconf['unregister']({
            type: '_zdb._tcp.',
            domain: 'local.',
            name: info.name,
          }).catch(() => {});
        }
      };
    },

    async discoverServices(
      serviceType: string,
      onFound: (peer: LanPeerInfo) => void,
      onLost?: (peerId: string) => void
    ): Promise<Unsubscribe> {
      if (typeof zeroconf['watch'] !== 'function') {
        throw new Error('Capacitor Zeroconf.watch is not available.');
      }
      const normType = serviceType.endsWith('.') ? serviceType : `${serviceType}.`;
      const unsubResolved = await subscribePluginEvent(zeroconf, 'resolved', (ev) => {
        const host = typeof ev['host'] === 'string' ? ev['host'] : '';
        const port = typeof ev['port'] === 'number' ? ev['port'] : 0;
        const name = typeof ev['name'] === 'string' ? ev['name'] : 'LAN_HOST';
        const txt = (ev['txtRecord'] as Record<string, string> | undefined) ?? {};
        const id = txt['id'] || `${host}:${port}`;
        if (host && port > 0) {
          onFound({
            id,
            name,
            host,
            port,
            playerCount: Number(txt['players'] ?? 1) || 1,
            maxPlayers: Number(txt['max'] ?? 4) || 4,
          });
        }
      });
      const unsubRemoved = await subscribePluginEvent(zeroconf, 'removed', (ev) => {
        const id = typeof ev['name'] === 'string' ? ev['name'] : '';
        if (id && onLost) onLost(id);
      });

      await zeroconf['watch']({ type: normType, domain: 'local.' });
      return () => {
        unsubResolved();
        unsubRemoved();
        if (typeof zeroconf['unwatch'] === 'function') {
          void zeroconf['unwatch']({ type: normType, domain: 'local.' }).catch(() => {});
        }
      };
    },

    async startServer(
      port: number,
      onClientConnected: (conn: LanConnectionHandle) => void
    ): Promise<LanServerHandle> {
      if (typeof tcp['startServer'] !== 'function') {
        throw new Error('Capacitor TcpClient.startServer is not available.');
      }
      const unsubAccept = await subscribePluginEvent(tcp, 'clientConnected', (ev) => {
        const clientId = typeof ev['clientId'] === 'string' ? ev['clientId'] : '';
        if (clientId) {
          onClientConnected(makeSocketHandle(clientId));
        }
      });
      await tcp['startServer']({ port });
      return {
        port,
        async stop() {
          unsubAccept();
          if (typeof tcp['stopServer'] === 'function') {
            await tcp['stopServer']({ port });
          }
        },
      };
    },

    async connectClient(host: string, port: number): Promise<LanConnectionHandle> {
      if (typeof tcp['connect'] !== 'function') {
        throw new Error('Capacitor TcpClient.connect is not available.');
      }
      const res = (await tcp['connect']({ host, port })) as {
        clientId?: string;
      } | null;
      const connectionId = res?.clientId ?? `tcp-${host}:${port}`;
      return makeSocketHandle(connectionId);
    },
  };
}

/**
 * Runtime Capacitor adapter for `BleNativeBridge` (`@capacitor-community/bluetooth-le`).
 * Returns `null` on Web PWA.
 */
export function createCapacitorBleBridge(): BleNativeBridge | null {
  const cap = getCapacitorGlobal();
  if (!cap?.isNativePlatform?.()) return null;
  const ble = cap.Plugins?.['BluetoothLe'];
  if (!ble) return null;

  return {
    async scan(
      serviceUuid: string,
      onDeviceFound: (device: BleDiscoveredDevice) => void
    ): Promise<Unsubscribe> {
      if (typeof ble['initialize'] === 'function') {
        await ble['initialize']({});
      }
      if (typeof ble['requestLEScan'] !== 'function') {
        throw new Error('Capacitor BluetoothLe.requestLEScan is not available.');
      }
      const unsub = await subscribePluginEvent(ble, 'onScanResult', (ev) => {
        const dev = ev['device'] as Record<string, unknown> | undefined;
        const deviceId = typeof dev?.['deviceId'] === 'string' ? dev['deviceId'] : '';
        if (!deviceId) return;
        const name =
          typeof dev?.['name'] === 'string'
            ? dev['name']
            : typeof ev['localName'] === 'string'
              ? ev['localName']
              : 'BLE_OPERATIVE';
        const rssi = typeof ev['rssi'] === 'number' ? ev['rssi'] : undefined;
        onDeviceFound({ deviceId, name, rssi });
      });

      await ble['requestLEScan']({ services: [serviceUuid] });
      return () => {
        unsub();
        if (typeof ble['stopLEScan'] === 'function') {
          void ble['stopLEScan']({}).catch(() => {});
        }
      };
    },

    async advertise(serviceUuid: string, localName: string): Promise<Unsubscribe> {
      if (typeof ble['initialize'] === 'function') {
        await ble['initialize']({});
      }
      if (typeof ble['startAdvertising'] === 'function') {
        await ble['startAdvertising']({ services: [serviceUuid], localName });
        return () => {
          if (typeof ble['stopAdvertising'] === 'function') {
            void ble['stopAdvertising']({}).catch(() => {});
          }
        };
      }
      throw new Error(
        'Native BLE peripheral advertising plugin method is not available on this device.'
      );
    },

    async connect(deviceId: string): Promise<{ readonly mtu?: number }> {
      if (typeof ble['connect'] !== 'function') {
        throw new Error('Capacitor BluetoothLe.connect is not available.');
      }
      await ble['connect']({ deviceId });
      return { mtu: 240 };
    },

    async writeCharacteristic(
      deviceId: string,
      serviceUuid: string,
      characteristicUuid: string,
      data: Uint8Array
    ): Promise<void> {
      if (typeof ble['write'] !== 'function') {
        throw new Error('Capacitor BluetoothLe.write is not available.');
      }
      // @capacitor-community/bluetooth-le accepts hex-encoded string payloads
      await ble['write']({
        deviceId,
        service: serviceUuid,
        characteristic: characteristicUuid,
        value: bytesToHex(data),
      });
    },

    async onNotification(
      deviceId: string,
      serviceUuid: string,
      characteristicUuid: string,
      handler: (data: Uint8Array) => void
    ): Promise<Unsubscribe> {
      if (typeof ble['startNotifications'] !== 'function') {
        throw new Error('Capacitor BluetoothLe.startNotifications is not available.');
      }
      const eventName = `notification|${deviceId}|${serviceUuid}|${characteristicUuid}`;
      const unsub = await subscribePluginEvent(ble, eventName, (ev) => {
        const bytes = decodePluginBytes(ev['value']);
        if (bytes) handler(bytes);
      });
      await ble['startNotifications']({
        deviceId,
        service: serviceUuid,
        characteristic: characteristicUuid,
      });
      return () => {
        unsub();
        if (typeof ble['stopNotifications'] === 'function') {
          void ble['stopNotifications']({
            deviceId,
            service: serviceUuid,
            characteristic: characteristicUuid,
          }).catch(() => {});
        }
      };
    },

    async disconnect(deviceId: string): Promise<void> {
      if (typeof ble['disconnect'] === 'function') {
        await ble['disconnect']({ deviceId });
      }
    },
  };
}
