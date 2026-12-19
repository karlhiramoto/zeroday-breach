import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BLE_DEFAULT_CHUNK_BYTES,
  BLE_MAX_MESSAGE_BYTES,
  BleFrameReassembler,
  BleGattTransport,
  chunkBlePayload,
  CLOUDFLARE_FREE_ICE_CONFIG,
  createCascadeTransport,
  decodeLanQrPayload,
  encodeLanFrame,
  encodeLanQrPayload,
  LAN_MDNS_SERVICE_TYPE,
  LanFrameDecoder,
  LanSocketTransport,
  LocalLoopbackTransport,
  MAX_LAN_FRAME_BYTES,
  WebRtcStunTransport,
  ZDB_BLE_RX_CHAR_UUID,
  ZDB_BLE_SERVICE_UUID,
  ZDB_BLE_TX_CHAR_UUID,
  type BleNativeBridge,
  type CommandFrame,
  type LanConnectionHandle,
  type LanNativeBridge,
  type LanPeerInfo,
  type LockstepCommand,
  type P2pChatMessage,
  type P2pPingMessage,
  type PeerLostEvent,
  type StateHashFrame,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Deterministic In-Memory LAN & BLE Bridge Mocks
// ---------------------------------------------------------------------------

class MockLanConnection implements LanConnectionHandle {
  public readonly connectionId: string;
  public peer: MockLanConnection | null = null;
  public closed = false;
  private readonly dataHandlers = new Set<(chunk: Uint8Array) => void>();
  private readonly closeHandlers = new Set<(reason?: string) => void>();

  public constructor(id: string) {
    this.connectionId = id;
  }

  public send(data: Uint8Array): void {
    if (this.closed || !this.peer || this.peer.closed) {
      return;
    }
    // Deliver in 2 split chunks to exercise incremental LanFrameDecoder framing!
    const mid = Math.max(1, Math.floor(data.byteLength / 2));
    const part1 = data.slice(0, mid);
    const part2 = data.slice(mid);
    this.peer.emitData(part1);
    if (part2.byteLength > 0) {
      this.peer.emitData(part2);
    }
  }

  public injectRaw(bytes: Uint8Array): void {
    this.emitData(bytes);
  }

  public onData(handler: (chunk: Uint8Array) => void): () => void {
    this.dataHandlers.add(handler);
    return () => {
      this.dataHandlers.delete(handler);
    };
  }

  public onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler);
    return () => {
      this.closeHandlers.delete(handler);
    };
  }

  public close(reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const h of [...this.closeHandlers]) {
      h(reason);
    }
    if (this.peer && !this.peer.closed) {
      this.peer.close(reason ?? 'remote-closed');
    }
  }

  private emitData(chunk: Uint8Array): void {
    if (this.closed) {
      return;
    }
    for (const h of [...this.dataHandlers]) {
      h(chunk);
    }
  }
}

class MockLanBridge implements LanNativeBridge {
  public readonly advertised = new Map<string, LanPeerInfo>();
  private readonly discoveryListeners = new Set<(peer: LanPeerInfo) => void>();
  public readonly servers = new Map<number, (conn: LanConnectionHandle) => void>();
  public readonly connections: MockLanConnection[] = [];
  private nextConnId = 1;

  public async advertiseService(info: LanPeerInfo): Promise<() => void> {
    this.advertised.set(info.id, info);
    for (const listener of this.discoveryListeners) {
      listener(info);
    }
    return () => {
      this.advertised.delete(info.id);
    };
  }

  public async discoverServices(
    _serviceType: string,
    onFound: (peer: LanPeerInfo) => void
  ): Promise<() => void> {
    this.discoveryListeners.add(onFound);
    for (const info of this.advertised.values()) {
      onFound(info);
    }
    return () => {
      this.discoveryListeners.delete(onFound);
    };
  }

  public async startServer(
    port: number,
    onClientConnected: (conn: LanConnectionHandle) => void
  ): Promise<{ readonly port: number; stop: () => Promise<void> }> {
    this.servers.set(port, onClientConnected);
    return {
      port,
      stop: async () => {
        this.servers.delete(port);
      },
    };
  }

  public async connectClient(_host: string, port: number): Promise<LanConnectionHandle> {
    const serverCb = this.servers.get(port);
    if (!serverCb) {
      throw new Error(`No LAN server listening on port ${port}.`);
    }
    const id = this.nextConnId++;
    const clientEnd = new MockLanConnection(`client-${id}`);
    const serverEnd = new MockLanConnection(`server-${id}`);
    clientEnd.peer = serverEnd;
    serverEnd.peer = clientEnd;
    this.connections.push(clientEnd, serverEnd);
    serverCb(serverEnd);
    return clientEnd;
  }
}

class MockBleBus {
  private readonly listeners = new Map<string, Set<(data: Uint8Array) => void>>();
  private readonly disconnectListeners = new Map<string, Set<(reason?: string) => void>>();
  public readonly advertisedNames: string[] = [];
  public readonly mtu: number;

  public constructor(mtu = 27) {
    this.mtu = mtu; // Small MTU (27 -> 24-byte chunks) forces multi-chunk fragmentation!
  }

  public createBridge(side: 'host' | 'guest'): BleNativeBridge {
    return {
      scan: async (_serviceUuid, onFound) => {
        onFound({ deviceId: 'ble-peer-01', name: 'ZDB_HOST', rssi: -45 });
        return () => {};
      },
      advertise: async (_serviceUuid, localName) => {
        this.advertisedNames.push(localName);
        return () => {};
      },
      connect: async () => ({ mtu: this.mtu }),
      writeCharacteristic: async (_deviceId, _serviceUuid, charUuid, data) => {
        const set = this.listeners.get(charUuid);
        if (set) {
          for (const h of [...set]) {
            h(new Uint8Array(data));
          }
        }
      },
      onNotification: async (_deviceId, _serviceUuid, charUuid, handler) => {
        let set = this.listeners.get(charUuid);
        if (!set) {
          set = new Set();
          this.listeners.set(charUuid, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
      disconnect: async () => {},
      onDisconnect: (_deviceId, handler) => {
        let set = this.disconnectListeners.get(side);
        if (!set) {
          set = new Set();
          this.disconnectListeners.set(side, set);
        }
        set.add(handler);
        return () => {
          set?.delete(handler);
        };
      },
    };
  }

  public triggerDisconnect(side: 'host' | 'guest', reason = 'link-supervision-timeout'): void {
    const set = this.disconnectListeners.get(side);
    if (set) {
      for (const h of [...set]) {
        h(reason);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('LAN QR Payload Encode / Decode & Validation', () => {
  it('round-trips valid private IPv4, local IPv6, and .local mDNS hostnames', () => {
    const validInfos: LanPeerInfo[] = [
      { id: 'room_1', name: 'Cyber_Host', host: '192.168.1.42', port: 41234, playerCount: 1, maxPlayers: 2 },
      { id: 'room_2', name: 'Hotspot_01', host: '10.0.0.5', port: 50000, playerCount: 2, maxPlayers: 4 },
      { id: 'room_3', name: 'IPv6_Local', host: 'fe80::1', port: 42000, playerCount: 1, maxPlayers: 2 },
      { id: 'room_4', name: 'Bonjour_01', host: 'pixel-9.local', port: 41235, playerCount: 1, maxPlayers: 2 },
    ];

    for (const info of validInfos) {
      const qr = encodeLanQrPayload(info);
      expect(qr.startsWith('zdb-lan://')).toBe(true);
      const decoded = decodeLanQrPayload(qr);
      expect(decoded).toEqual(info);
    }
  });

  it('rejects public internet IPs, privileged/invalid ports, non-LAN schemes, and malformed inputs', () => {
    expect(() =>
      encodeLanQrPayload({
        id: 'bad',
        name: 'Bad',
        host: '8.8.8.8',
        port: 41234,
        playerCount: 1,
        maxPlayers: 2,
      })
    ).toThrow(/Invalid or non-LAN host/i);

    expect(() =>
      encodeLanQrPayload({
        id: 'bad',
        name: 'Bad',
        host: '192.168.1.2',
        port: 80,
        playerCount: 1,
        maxPlayers: 2,
      })
    ).toThrow(RangeError);

    const invalidQrs = [
      '',
      'http://192.168.1.2:41234?name=Evil',
      'zdb-lan://8.8.8.8:41234?name=Public',
      'zdb-lan://example.com:41234?name=Remote',
      'zdb-lan://192.168.1.2:80?name=PrivPort',
      'zdb-lan://192.168.1.2:70000?name=BadPort',
      'zdb-lan://user@192.168.1.2:41234?name=Creds',
      'zdb-lan://192.168.1.2:41234/path?name=Path',
      'zdb-lan://192.168.1.2:41234?players=5&max=4',
      'zdb-lan://192.168.1.2:41234?players=1&max=6',
    ];

    for (const bad of invalidQrs) {
      expect(decodeLanQrPayload(bad)).toBeNull();
    }
  });
});

describe('LanSocketTransport', () => {
  it('discovers Host via mDNS, connects Guest, exchanges lockstep commands/hashes/pings/chat, and drops spoofed or oversized frames', async () => {
    const bridge = new MockLanBridge();
    const discovered: LanPeerInfo[] = [];
    const unsubDiscover = await bridge.discoverServices(LAN_MDNS_SERVICE_TYPE, (p) =>
      discovered.push(p)
    );

    const host = new LanSocketTransport<LockstepCommand>({
      role: 'host',
      callsign: 'Lan_Host',
      host: '192.168.1.50',
      port: 41234,
      expectedPlayers: 2,
      bridge,
    });

    const hostConnect = host.connect();
    await new Promise((r) => setTimeout(r, 10));

    expect(discovered).toHaveLength(1);
    expect(discovered[0]?.host).toBe('192.168.1.50');
    expect(decodeLanQrPayload(host.getQrPayload())?.port).toBe(41234);

    const guest = new LanSocketTransport<LockstepCommand>({
      role: 'guest',
      callsign: 'Lan_Guest',
      host: discovered[0]!.host,
      port: discovered[0]!.port,
      expectedPlayers: 2,
      bridge,
    });

    await Promise.all([hostConnect, guest.connect()]);
    unsubDiscover();

    expect(host.getState()).toBe('connected');
    expect(guest.getState()).toBe('connected');
    expect(host.getKind()).toBe('lan');

    const hostCmds: CommandFrame<LockstepCommand>[] = [];
    const guestCmds: CommandFrame<LockstepCommand>[] = [];
    const guestHashes: StateHashFrame[] = [];
    const guestPings: P2pPingMessage[] = [];
    const guestChats: P2pChatMessage[] = [];

    host.onCommands((f) => hostCmds.push(f));
    guest.onCommands((f) => guestCmds.push(f));
    guest.onStateHash((f) => guestHashes.push(f));
    guest.onPing((p) => guestPings.push(p));
    guest.onChat((c) => guestChats.push(c));

    host.sendCommands(10, [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 10 }]);
    host.sendStateHash(20, 0xabcdef12);
    expect(host.sendPing(21, 'BREACH', 12000, 8000)).toBe(true);
    expect(host.sendChat('  \u0007Push Vault!  ')).toBe(true);

    expect(guestCmds).toHaveLength(1);
    expect(guestCmds[0]?.commands[0]?.type).toBe('MOVE_OPERATIVES');
    expect(guestHashes).toHaveLength(1);
    expect(guestHashes[0]?.hash).toBe(0xabcdef12);
    expect(guestPings).toHaveLength(1);
    expect(guestPings[0]?.pingType).toBe('BREACH');
    expect(guestChats).toHaveLength(1);
    expect(guestChats[0]?.text).toBe('Push Vault!');

    // Spoofed command frame injected on guest->host connection is dropped safely
    const serverEnd = bridge.connections[1]!;
    const spoofedBytes = encodeLanFrame(
      new TextEncoder().encode(
        JSON.stringify({
          kind: 'COMMANDS',
          tick: 11,
          playerId: 1,
          teamId: 1,
          commands: [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 11 }],
        })
      )
    );
    serverEnd.injectRaw(spoofedBytes);
    expect(hostCmds).toHaveLength(0);

    // Oversized frame header (> MAX_LAN_FRAME_BYTES) triggers decoder overflow
    const decoder = new LanFrameDecoder();
    const badHeader = new Uint8Array(4);
    new DataView(badHeader.buffer).setUint32(0, MAX_LAN_FRAME_BYTES + 1, false);
    expect(decoder.push(badHeader).overflow).toBe(true);

    await Promise.all([host.disconnect(), guest.disconnect()]);
    expect(bridge.advertised.size).toBe(0);
  });

  it('handles 3P LAN FFA with concurrent guest connects before HELLO, relays between guests, and closes remaining guests when one drops', async () => {
    const bridge = new MockLanBridge();
    // Defer HELLO sends so BOTH guest sockets connect to Host BEFORE either sends HELLO
    const host = new LanSocketTransport<LockstepCommand>({
      role: 'host',
      callsign: 'FFA_Host',
      host: '192.168.1.51',
      port: 41240,
      expectedPlayers: 3,
      bridge,
    });

    const ffaSession = {
      matchId: 'ffa-3p',
      localPlayerId: 0,
      localTeamId: 0,
      players: [
        { playerId: 0, teamId: 0 },
        { playerId: 1, teamId: 1 },
        { playerId: 2, teamId: 2 },
      ],
    };

    const hostDone = host.connect(ffaSession);
    await new Promise((r) => setTimeout(r, 10));

    // Open two raw client sockets concurrently BEFORE either sends HELLO
    const rawC1 = (await bridge.connectClient('192.168.1.51', 41240)) as MockLanConnection;
    const rawC2 = (await bridge.connectClient('192.168.1.51', 41240)) as MockLanConnection;

    const c1Dec = new LanFrameDecoder();
    const c2Dec = new LanFrameDecoder();
    const c1Msgs: Record<string, unknown>[] = [];
    const c2Msgs: Record<string, unknown>[] = [];
    rawC1.onData((chunk) => {
      for (const f of c1Dec.push(chunk).frames) {
        c1Msgs.push(JSON.parse(new TextDecoder().decode(f)) as Record<string, unknown>);
      }
    });
    rawC2.onData((chunk) => {
      for (const f of c2Dec.push(chunk).frames) {
        c2Msgs.push(JSON.parse(new TextDecoder().decode(f)) as Record<string, unknown>);
      }
    });

    // Now both send HELLO -> must receive distinct playerIds 1 & 2 and custom FFA teamIds 1 & 2
    rawC1.send(encodeLanFrame(new TextEncoder().encode(JSON.stringify({ kind: 'HELLO', callsign: 'FFA_G1' }))));
    rawC2.send(encodeLanFrame(new TextEncoder().encode(JSON.stringify({ kind: 'HELLO', callsign: 'FFA_G2' }))));

    await hostDone;
    expect(host.getState()).toBe('connected');
    expect(host.getPlayers().map((p) => [p.playerId, p.teamId])).toEqual([
      [0, 0],
      [1, 1],
      [2, 2],
    ]);

    const c1Welcome = c1Msgs.find((m) => m['kind'] === 'WELCOME');
    const c2Welcome = c2Msgs.find((m) => m['kind'] === 'WELCOME');
    expect(c1Welcome?.['playerId']).toBe(1);
    expect(c1Welcome?.['teamId']).toBe(1);
    expect(c2Welcome?.['playerId']).toBe(2);
    expect(c2Welcome?.['teamId']).toBe(2);

    // Guest 1 sends a command -> Host receives it AND relays it to Guest 2!
    const hostCmds: CommandFrame<LockstepCommand>[] = [];
    host.onCommands((f) => hostCmds.push(f));
    rawC1.send(
      encodeLanFrame(
        new TextEncoder().encode(
          JSON.stringify({
            kind: 'COMMANDS',
            tick: 5,
            playerId: 1,
            teamId: 1,
            commands: [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 5 }],
          })
        )
      )
    );
    expect(hostCmds).toHaveLength(1);
    expect(c2Msgs.some((m) => m['kind'] === 'COMMANDS' && m['playerId'] === 1)).toBe(true);

    // Guest 1 drops post-connect -> Host closes Guest 2, stops server, and emits onPeerLost!
    const hostLost: PeerLostEvent[] = [];
    host.onPeerLost((ev) => hostLost.push(ev));
    rawC1.close('wifi-drop');

    expect(host.getState()).toBe('disconnected');
    expect(hostLost).toHaveLength(1);
    expect(hostLost[0]?.playerId).toBe(1);
    expect(rawC2.closed).toBe(true);
    await new Promise((r) => setTimeout(r, 10));
    expect(bridge.servers.size).toBe(0);
  });

  it('closes idle LAN sockets that never send HELLO and frees their slot', async () => {
    vi.useFakeTimers();
    const bridge = new MockLanBridge();
    const host = new LanSocketTransport<LockstepCommand>({
      role: 'host',
      callsign: 'Timeout_Host',
      host: '192.168.1.52',
      port: 41241,
      expectedPlayers: 2,
      helloTimeoutMs: 500,
      bridge,
    });

    const hostDone = host.connect();
    await vi.advanceTimersByTimeAsync(10);

    // Idle client connects and sends nothing
    const idleClient = (await bridge.connectClient('192.168.1.52', 41241)) as MockLanConnection;
    expect(idleClient.closed).toBe(false);

    await vi.advanceTimersByTimeAsync(550);
    expect(idleClient.closed).toBe(true);

    // Real guest can now connect cleanly into the freed slot!
    const guest = new LanSocketTransport<LockstepCommand>({
      role: 'guest',
      callsign: 'Real_Guest',
      host: '192.168.1.52',
      port: 41241,
      expectedPlayers: 2,
      bridge,
    });
    await Promise.all([hostDone, guest.connect()]);
    expect(host.getState()).toBe('connected');
    expect(guest.getLocalPlayerId()).toBe(1);

    await Promise.all([host.disconnect(), guest.disconnect()]);
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('BLE Fragmentation, Reassembly & BleGattTransport', () => {
  it('chunks and reassembles payloads in-order, out-of-order, and with duplicates; rejects corrupt/stale chunks and enforces concurrency cap', () => {
    const payload = new Uint8Array(600);
    for (let i = 0; i < payload.length; i++) {
      payload[i] = (i * 31) & 0xff;
    }

    const chunks = chunkBlePayload(42, payload, 24); // 20 payload bytes/chunk -> 30 chunks
    expect(chunks.length).toBe(30);

    let fakeNow = 1000;
    const reassembler = new BleFrameReassembler({
      maxConcurrentMessages: 2,
      ttlMs: 5000,
      now: () => fakeNow,
    });

    // Reverse order + duplicate chunk 0
    const reversed = [...chunks].reverse();
    let result: Uint8Array | null = null;
    for (const c of reversed) {
      result = reassembler.push(c);
    }
    expect(result).not.toBeNull();
    expect(result).toEqual(payload);
    expect(reassembler.getPendingCount()).toBe(0);

    // Duplicate chunk while incomplete does not break reassembly
    const smallChunks = chunkBlePayload(7, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21]), 20);
    expect(smallChunks.length).toBe(2);
    expect(reassembler.push(smallChunks[0]!)).toBeNull();
    expect(reassembler.push(smallChunks[0]!)).toBeNull(); // duplicate ignored
    expect(reassembler.push(smallChunks[1]!)).toEqual(
      new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21])
    );

    // Corrupt / truncated headers rejected safely
    expect(reassembler.push(new Uint8Array([0, 1, 0]))).toBeNull(); // too short
    expect(reassembler.push(new Uint8Array([0, 1, 0, 0, 99]))).toBeNull(); // total === 0
    expect(reassembler.push(new Uint8Array([0, 1, 2, 2, 99]))).toBeNull(); // seq >= total

    // Max concurrent incomplete messages cap (2) + stale eviction
    const m1 = chunkBlePayload(101, new Uint8Array(50), 24);
    const m2 = chunkBlePayload(102, new Uint8Array(50), 24);
    const m3 = chunkBlePayload(103, new Uint8Array(50), 24);
    reassembler.push(m1[0]!);
    reassembler.push(m2[0]!);
    expect(reassembler.getPendingCount()).toBe(2);
    reassembler.push(m3[0]!); // evicts oldest (m1)
    expect(reassembler.getPendingCount()).toBe(2);

    // Advance past TTL -> evicts stale buffers
    fakeNow += 6000;
    reassembler.push(new Uint8Array([0, 1, 0])); // triggers eviction
    expect(reassembler.getPendingCount()).toBe(0);

    // Exceeding BLE_MAX_MESSAGE_BYTES throws on chunkBlePayload
    expect(() =>
      chunkBlePayload(1, new Uint8Array(BLE_MAX_MESSAGE_BYTES + 1), BLE_DEFAULT_CHUNK_BYTES)
    ).toThrow(RangeError);
  });

  it('strictly rejects playerCount > 2 on BleGattTransport', async () => {
    const bus = new MockBleBus();
    expect(
      () =>
        new BleGattTransport({
          role: 'host',
          callsign: 'Ble_Host',
          bridge: bus.createBridge('host'),
          peerDeviceId: 'dev-1',
          playerCount: 3,
        })
    ).toThrow(RangeError);

    const ble = new BleGattTransport({
      role: 'host',
      callsign: 'Ble_Host',
      bridge: bus.createBridge('host'),
      peerDeviceId: 'dev-1',
      playerCount: 2,
    });
    await expect(
      ble.connect({
        matchId: 'm1',
        localPlayerId: 0,
        localTeamId: 0,
        players: [
          { playerId: 0, teamId: 0 },
          { playerId: 1, teamId: 1 },
          { playerId: 2, teamId: 0 },
        ],
      })
    ).rejects.toThrow(RangeError);
  });

  it('completes BLE Host <-> Guest multi-chunk lockstep round-trip, drops spoofed frames, and notifies onPeerLost', async () => {
    const bus = new MockBleBus(27); // 24-byte chunks -> forces multi-chunk lockstep frames!
    const hostBridge = bus.createBridge('host');
    const guestBridge = bus.createBridge('guest');

    const host = new BleGattTransport<LockstepCommand>({
      role: 'host',
      callsign: 'Ble_Host',
      bridge: hostBridge,
      peerDeviceId: 'ble-peer-01',
    });
    const guest = new BleGattTransport<LockstepCommand>({
      role: 'guest',
      callsign: 'Ble_Guest',
      bridge: guestBridge,
      peerDeviceId: 'ble-peer-01',
    });

    await Promise.all([host.connect(), guest.connect()]);
    await Promise.all([host.flushWrites(), guest.flushWrites()]);

    expect(host.getKind()).toBe('ble');
    expect(host.getState()).toBe('connected');
    expect(guest.getState()).toBe('connected');

    const guestCmds: CommandFrame<LockstepCommand>[] = [];
    const guestHashes: StateHashFrame[] = [];
    const guestPings: P2pPingMessage[] = [];
    const guestChats: P2pChatMessage[] = [];
    const hostLost: PeerLostEvent[] = [];

    guest.onCommands((f) => guestCmds.push(f));
    guest.onStateHash((f) => guestHashes.push(f));
    guest.onPing((p) => guestPings.push(p));
    guest.onChat((c) => guestChats.push(c));
    host.onPeerLost((ev) => hostLost.push(ev));

    host.sendCommands(15, [
      { type: 'MOVE_OPERATIVES', playerId: 0, tick: 15 },
      { type: 'LAUNCH_DAEMON', playerId: 0, tick: 15 },
    ]);
    host.sendStateHash(20, 0x11223344);
    expect(host.sendPing(21, 'VAULT', 32000, 20000)).toBe(true);
    expect(host.sendChat('BLE 1v1 Ready!')).toBe(true);
    await host.flushWrites();

    expect(guestCmds).toHaveLength(1);
    expect(guestCmds[0]?.commands).toHaveLength(2);
    expect(guestHashes).toHaveLength(1);
    expect(guestHashes[0]?.hash).toBe(0x11223344);
    expect(guestPings).toHaveLength(1);
    expect(guestPings[0]?.pingType).toBe('VAULT');
    expect(guestChats).toHaveLength(1);
    expect(guestChats[0]?.text).toBe('BLE 1v1 Ready!');
    expect(guestChats[0]?.callsign).toBe('Ble_Host');

    // Inject spoofed frame directly over BLE notification -> dropped safely
    const spoofChunks = chunkBlePayload(
      999,
      new TextEncoder().encode(
        JSON.stringify({
          kind: 'COMMANDS',
          tick: 16,
          playerId: 0,
          teamId: 0,
          commands: [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 16 }],
        })
      ),
      24
    );
    for (const c of spoofChunks) {
      await hostBridge.writeCharacteristic('ble-peer-01', ZDB_BLE_SERVICE_UUID, ZDB_BLE_RX_CHAR_UUID, c);
    }
    expect(guestCmds).toHaveLength(1);

    // Simulate BLE link drop -> onPeerLost fires
    bus.triggerDisconnect('host', 'gatt-timeout');
    expect(host.getState()).toBe('disconnected');
    expect(hostLost).toHaveLength(1);
    expect(hostLost[0]?.reason).toBe('gatt-timeout');

    await guest.disconnect();
    expect(ZDB_BLE_TX_CHAR_UUID).not.toBe(ZDB_BLE_RX_CHAR_UUID);
  });

  it('supports 2P Co-op custom teamId slots over BLE, handles write failure, and cleans up on failed connect', async () => {
    const bus = new MockBleBus(240);
    const coopSessionHost = {
      matchId: 'coop-ble',
      localPlayerId: 0,
      localTeamId: 0,
      players: [
        { playerId: 0, teamId: 0, callsign: 'Coop_P0' },
        { playerId: 1, teamId: 0, callsign: 'Coop_P1' },
      ],
    };
    const coopSessionGuest = {
      ...coopSessionHost,
      localPlayerId: 1,
      localTeamId: 0,
    };

    let failWrites = false;
    const baseHostBridge = bus.createBridge('host');
    const hostBridge: BleNativeBridge = {
      ...baseHostBridge,
      writeCharacteristic: async (dev, svc, ch, data) => {
        if (failWrites) {
          throw new Error('GATT write error 133');
        }
        await baseHostBridge.writeCharacteristic(dev, svc, ch, data);
      },
    };

    const host = new BleGattTransport<LockstepCommand>({
      role: 'host',
      callsign: 'Coop_P0',
      bridge: hostBridge,
      peerDeviceId: 'ble-coop',
    });
    const guest = new BleGattTransport<LockstepCommand>({
      role: 'guest',
      callsign: 'Coop_P1',
      bridge: bus.createBridge('guest'),
      peerDeviceId: 'ble-coop',
    });

    await Promise.all([host.connect(coopSessionHost), guest.connect(coopSessionGuest)]);
    await Promise.all([host.flushWrites(), guest.flushWrites()]);
    expect(host.getLocalTeamId()).toBe(0);
    expect(guest.getLocalTeamId()).toBe(0);

    const guestCmds: CommandFrame<LockstepCommand>[] = [];
    guest.onCommands((f) => guestCmds.push(f));
    host.sendCommands(3, [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 3 }]);
    await host.flushWrites();
    expect(guestCmds).toHaveLength(1);
    expect(guestCmds[0]?.teamId).toBe(0);

    // BLE writeCharacteristic failure transitions state to 'error' and emits onPeerLost
    const lostEvents: PeerLostEvent[] = [];
    host.onPeerLost((ev) => lostEvents.push(ev));
    failWrites = true;
    host.sendCommands(4, [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 4 }]);
    await host.flushWrites();
    expect(host.getState()).toBe('error');
    expect(lostEvents).toHaveLength(1);
    expect(lostEvents[0]?.reason).toBe('ble-write-failed');
    await guest.disconnect();

    // BLE connect() failure cleans up advertise unsub and calls bridge.disconnect
    let advertiseStopped = false;
    let disconnectCalled = false;
    const failingBridge: BleNativeBridge = {
      scan: async () => () => {},
      advertise: async () => () => {
        advertiseStopped = true;
      },
      connect: async () => ({ mtu: 240 }),
      writeCharacteristic: async () => {},
      onNotification: async () => {
        throw new Error('GATT notify subscribe failed');
      },
      disconnect: async () => {
        disconnectCalled = true;
      },
    };
    const failingHost = new BleGattTransport({
      role: 'host',
      callsign: 'Fail_BLE',
      bridge: failingBridge,
      peerDeviceId: 'dev-fail',
    });
    await expect(failingHost.connect()).rejects.toThrow(/notify subscribe failed/i);
    expect(failingHost.getState()).toBe('error');
    expect(advertiseStopped).toBe(true);
    expect(disconnectCalled).toBe(true);
  });
});

describe('createCascadeTransport', () => {
  it('instantiates LAN -> BLE (<=2P) -> Cloudflare Free STUN WebRTC -> Loopback in strict priority order', () => {
    const lanBridge = new MockLanBridge();
    const bleBus = new MockBleBus();

    const sharedConfigs = {
      lan: { role: 'host' as const, callsign: 'Cascade_1', bridge: lanBridge },
      ble: {
        role: 'host' as const,
        callsign: 'Cascade_1',
        bridge: bleBus.createBridge('host'),
        peerDeviceId: 'dev-1',
      },
      webrtc: { signalingUrl: 'http://127.0.0.1:8787', callsign: 'Cascade_1' },
    };

    // 1. All available, 2P -> Local LAN
    const res1 = createCascadeTransport(
      { lanAvailable: true, bleAvailable: true, webrtcAvailable: true, playerCount: 2 },
      sharedConfigs
    );
    expect(res1.selection.selected).toBe('lan');
    expect(res1.transport).toBeInstanceOf(LanSocketTransport);

    // 2. No LAN, BLE + WebRTC available, 2P -> BLE GATT
    const res2 = createCascadeTransport(
      { lanAvailable: false, bleAvailable: true, webrtcAvailable: true, playerCount: 2 },
      sharedConfigs
    );
    expect(res2.selection.selected).toBe('ble');
    expect(res2.transport).toBeInstanceOf(BleGattTransport);

    // 3. No LAN, BLE + WebRTC available, 4P -> skips BLE (>2P) -> Cloudflare Free STUN WebRTC
    const res3 = createCascadeTransport(
      { lanAvailable: false, bleAvailable: true, webrtcAvailable: true, playerCount: 4 },
      sharedConfigs
    );
    expect(res3.selection.selected).toBe('webrtc-cf-stun');
    expect(res3.selection.iceConfig).toBe(CLOUDFLARE_FREE_ICE_CONFIG);
    expect(res3.transport).toBeInstanceOf(WebRtcStunTransport);

    // 4. Solo / loopback fallback -> LocalLoopbackTransport
    const res4 = createCascadeTransport(
      { lanAvailable: false, bleAvailable: false, webrtcAvailable: false, playerCount: 1 },
      sharedConfigs
    );
    expect(res4.selection.selected).toBe('loopback');
    expect(res4.transport).toBeInstanceOf(LocalLoopbackTransport);

    // 5. playerCount: 1 with bleAvailable: true must NOT throw RangeError
    const res5 = createCascadeTransport(
      { lanAvailable: false, bleAvailable: true, webrtcAvailable: false, playerCount: 1 },
      sharedConfigs
    );
    expect(res5.selection.selected).toBe('ble');
    expect(res5.transport).toBeInstanceOf(BleGattTransport);
  });
});
