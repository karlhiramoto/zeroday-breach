/**
 * Local-First Transport Cascade Factory (`createCascadeTransport`) for ZERO DAY BREACH.
 *
 * Strictly enforces SmartTransportSelector priority order:
 *   1. Local LAN (Wi-Fi / Hotspot mDNS + Socket — 0 Cloud)
 *   2. Bluetooth LE GATT (Android <-> iOS, <= 2P — 0 Cloud)
 *   3. Internet WebRTC DataChannel via `stun:stun.cloudflare.com:3478` (Pure STUN-Only, 0 Relay)
 *   4. Local Loopback (solo / offline / local test)
 */

import { BleGattTransport, type BleTransportConfig } from './bleTransport.js';
import { LanSocketTransport, type LanTransportConfig } from './lanTransport.js';
import {
  LocalLoopbackTransport,
  SmartTransportSelector,
  type LocalLoopbackOptions,
  type LockstepCommand,
  type MatchTransport,
  type TransportCapability,
  type TransportSelectionResult,
} from './transport.js';
import { WebRtcStunTransport, type SignalingConfig } from './webrtcTransport.js';

export interface CascadeTransportConfigs<TCommand extends LockstepCommand = LockstepCommand> {
  readonly lan?: LanTransportConfig;
  readonly ble?: BleTransportConfig;
  readonly webrtc?: SignalingConfig;
  readonly loopback?: LocalLoopbackOptions<TCommand>;
}

export interface CascadeTransportResult<TCommand extends LockstepCommand = LockstepCommand> {
  readonly selection: TransportSelectionResult;
  readonly transport: MatchTransport<TCommand>;
}

/**
 * Selects the highest-priority available transport via `SmartTransportSelector`
 * and instantiates the matching concrete `MatchTransport` implementation.
 */
export function createCascadeTransport<TCommand extends LockstepCommand = LockstepCommand>(
  capability: TransportCapability,
  configs: CascadeTransportConfigs<TCommand>
): CascadeTransportResult<TCommand> {
  const selector = new SmartTransportSelector();
  const selection = selector.select(capability);

  switch (selection.selected) {
    case 'lan': {
      if (!configs.lan) {
        throw new Error('SmartTransportSelector chose "lan", but configs.lan was not provided.');
      }
      return {
        selection,
        transport: new LanSocketTransport<TCommand>({
          ...configs.lan,
          expectedPlayers: configs.lan.expectedPlayers ?? Math.max(2, capability.playerCount),
        }),
      };
    }

    case 'ble': {
      if (!configs.ble) {
        throw new Error('SmartTransportSelector chose "ble", but configs.ble was not provided.');
      }
      return {
        selection,
        transport: new BleGattTransport<TCommand>({
          ...configs.ble,
          playerCount: Math.max(2, capability.playerCount),
        }),
      };
    }

    case 'webrtc-cf-stun': {
      if (!configs.webrtc) {
        throw new Error(
          'SmartTransportSelector chose "webrtc-cf-stun", but configs.webrtc was not provided.'
        );
      }
      return {
        selection,
        transport: new WebRtcStunTransport<TCommand>({
          ...configs.webrtc,
          expectedPlayers: configs.webrtc.expectedPlayers ?? Math.max(2, capability.playerCount),
        }),
      };
    }

    case 'loopback': {
      return {
        selection,
        transport: new LocalLoopbackTransport<TCommand>(configs.loopback ?? {}),
      };
    }
  }
}
