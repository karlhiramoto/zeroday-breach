import { describe, expect, it } from 'vitest';
import {
  assertZeroRelayIceConfig,
  BLE_MAX_PLAYERS,
  CLOUDFLARE_FREE_ICE_CONFIG,
  CLOUDFLARE_STUN_URL,
  isStrictNatTimeout,
  LocalLoopbackTransport,
  LoopbackBus,
  SmartTransportSelector,
  STRICT_NAT_DIAGNOSTIC,
  WEBRTC_ICE_TIMEOUT_MS,
  type CommandFrame,
  type LockstepCommand,
  type StateHashFrame,
} from '../src/transport.js';

describe('CLOUDFLARE_FREE_ICE_CONFIG & Zero-Relay Invariant', () => {
  it('uses strictly stun:stun.cloudflare.com:3478 with zero TURN servers and is frozen', () => {
    expect(CLOUDFLARE_FREE_ICE_CONFIG.iceTransportPolicy).toBe('all');
    expect(CLOUDFLARE_FREE_ICE_CONFIG.iceServers).toHaveLength(1);
    expect(CLOUDFLARE_FREE_ICE_CONFIG.iceServers[0].urls).toEqual([CLOUDFLARE_STUN_URL]);
    expect(Object.isFrozen(CLOUDFLARE_FREE_ICE_CONFIG)).toBe(true);
    expect(Object.isFrozen(CLOUDFLARE_FREE_ICE_CONFIG.iceServers)).toBe(true);
    expect(Object.isFrozen(CLOUDFLARE_FREE_ICE_CONFIG.iceServers[0].urls)).toBe(true);

    expect(() => assertZeroRelayIceConfig(CLOUDFLARE_FREE_ICE_CONFIG)).not.toThrow();
  });

  it('rejects any TURN/TURNS URL or relay iceTransportPolicy', () => {
    expect(() =>
      assertZeroRelayIceConfig({
        iceServers: [
          { urls: [CLOUDFLARE_STUN_URL, 'turn:relay.example.com:3478'] },
        ],
      })
    ).toThrow(/TURN relay URL/i);

    expect(() =>
      assertZeroRelayIceConfig({
        iceServers: [{ urls: 'turns:relay.example.com:5349' }],
      })
    ).toThrow(/TURN relay URL/i);

    expect(() =>
      assertZeroRelayIceConfig({
        iceServers: [{ urls: [CLOUDFLARE_STUN_URL] }],
        iceTransportPolicy: 'relay',
      })
    ).toThrow(/relay policy is forbidden/i);

    expect(() =>
      assertZeroRelayIceConfig({
        iceServers: [{ urls: [CLOUDFLARE_STUN_URL] }],
        iceTransportPolicy: '  RELAY ',
      })
    ).toThrow(/relay policy is forbidden/i);

    expect(() =>
      assertZeroRelayIceConfig({
        iceServers: [{ urls: ['stun:stun.other.example:3478'] }],
      })
    ).toThrow(/Cloudflare free STUN/i);
  });

  it('provides actionable 8000ms STRICT_NAT_DIAGNOSTIC advising Wi-Fi / LAN / BLE with zero relay', () => {
    expect(WEBRTC_ICE_TIMEOUT_MS).toBe(8000);
    expect(STRICT_NAT_DIAGNOSTIC.timeoutMs).toBe(8000);
    expect(STRICT_NAT_DIAGNOSTIC.stunServer).toBe(CLOUDFLARE_STUN_URL);
    expect(STRICT_NAT_DIAGNOSTIC.relayAttempted).toBe(false);

    const actionsText = STRICT_NAT_DIAGNOSTIC.recommendedActions.join(' ');
    expect(actionsText).toMatch(/Wi-Fi/i);
    expect(actionsText).toMatch(/LAN|Hotspot/i);
    expect(actionsText).toMatch(/Bluetooth LE/i);

    expect(isStrictNatTimeout(7999)).toBe(false);
    expect(isStrictNatTimeout(8000)).toBe(true);
    expect(isStrictNatTimeout(12000)).toBe(true);
  });
});

describe('SmartTransportSelector', () => {
  const selector = new SmartTransportSelector();

  it('enforces strict local-first cascade: LAN -> BLE (<=2P) -> Cloudflare STUN WebRTC', () => {
    const result = selector.select({
      lanAvailable: true,
      bleAvailable: true,
      webrtcAvailable: true,
      playerCount: 2,
    });

    expect(result.selected).toBe('lan');
    expect(result.candidates).toEqual(['lan', 'ble', 'webrtc-cf-stun']);
    expect(result.iceConfig).toBeNull();
    expect(result.iceTimeoutMs).toBeNull();
  });

  it('falls back to BLE when LAN is unavailable and playerCount <= 2', () => {
    const result = selector.select({
      lanAvailable: false,
      bleAvailable: true,
      webrtcAvailable: true,
      playerCount: BLE_MAX_PLAYERS,
    });

    expect(result.selected).toBe('ble');
    expect(result.candidates).toEqual(['ble', 'webrtc-cf-stun']);
    expect(result.iceConfig).toBeNull();
  });

  it('skips BLE when playerCount > 2 and selects Cloudflare Free STUN WebRTC', () => {
    const result = selector.select({
      lanAvailable: false,
      bleAvailable: true,
      webrtcAvailable: true,
      playerCount: 4,
    });

    expect(result.selected).toBe('webrtc-cf-stun');
    expect(result.candidates).toEqual(['webrtc-cf-stun']);
    expect(result.rejectedReasons.ble).toMatch(/at most 2 players/i);
    expect(result.iceConfig).toBe(CLOUDFLARE_FREE_ICE_CONFIG);
    expect(result.iceTimeoutMs).toBe(WEBRTC_ICE_TIMEOUT_MS);
  });

  it('supports loopback fallback for solo play or when explicitly enabled', () => {
    const solo = selector.select({
      lanAvailable: false,
      bleAvailable: false,
      webrtcAvailable: false,
      playerCount: 1,
    });
    expect(solo.selected).toBe('loopback');

    const localTest = selector.select({
      lanAvailable: false,
      bleAvailable: false,
      webrtcAvailable: false,
      playerCount: 2,
      allowLoopbackFallback: true,
    });
    expect(localTest.selected).toBe('loopback');
  });

  it('throws when no transport is available for multi-player or playerCount is out of bounds', () => {
    expect(() =>
      selector.select({
        lanAvailable: false,
        bleAvailable: false,
        webrtcAvailable: false,
        playerCount: 2,
      })
    ).toThrow(/No compatible transport/i);

    expect(() =>
      selector.select({
        lanAvailable: true,
        bleAvailable: false,
        webrtcAvailable: false,
        playerCount: 0,
      })
    ).toThrow(RangeError);

    expect(() =>
      selector.select({
        lanAvailable: true,
        bleAvailable: false,
        webrtcAvailable: false,
        playerCount: 5,
      })
    ).toThrow(RangeError);
  });
});

describe('LocalLoopbackTransport', () => {
  it('delivers commands and state hashes in a standalone round-trip and supports unsubscribe', async () => {
    const transport = new LocalLoopbackTransport<LockstepCommand>({
      localPlayerId: 0,
      localTeamId: 0,
    });

    expect(transport.getKind()).toBe('loopback');
    expect(transport.getState()).toBe('idle');

    const receivedCommands: CommandFrame<LockstepCommand>[] = [];
    const receivedHashes: StateHashFrame[] = [];

    const unsubCmd = transport.onCommands((frame) => receivedCommands.push(frame));
    const unsubHash = transport.onStateHash((frame) => receivedHashes.push(frame));

    // Sending before connect must fail loudly
    expect(() => transport.sendCommands(1, [])).toThrow(/state is "idle"/i);

    await transport.connect({
      matchId: 'match-1',
      localPlayerId: 0,
      localTeamId: 0,
      players: [
        { playerId: 0, teamId: 0, callsign: 'ALPHA_01' },
        { playerId: 1, teamId: 1, callsign: 'BRAVO_02' },
      ],
    });
    expect(transport.getState()).toBe('connected');

    const cmd: LockstepCommand = { type: 'MOVE_OPERATIVES', playerId: 0, tick: 10 };
    transport.sendCommands(10, [cmd]);
    transport.sendStateHash(10, 0xdeadbeef);

    expect(receivedCommands).toHaveLength(1);
    expect(receivedCommands[0]).toEqual({
      tick: 10,
      playerId: 0,
      teamId: 0,
      commands: [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 10 }],
    });

    expect(receivedHashes).toHaveLength(1);
    expect(receivedHashes[0]).toEqual({
      tick: 10,
      playerId: 0,
      teamId: 0,
      hash: 0xdeadbeef >>> 0,
    });

    unsubCmd();
    unsubHash();
    transport.sendCommands(11, [cmd]);
    transport.sendStateHash(11, 12345);
    expect(receivedCommands).toHaveLength(1);
    expect(receivedHashes).toHaveLength(1);

    await transport.disconnect();
    expect(transport.getState()).toBe('disconnected');
    expect(() => transport.sendStateHash(12, 0)).toThrow(/state is "disconnected"/i);
  });

  it('routes indexed playerId & teamId frames across a 4-player 2v2 loopback peer mesh', async () => {
    const slots = [
      { playerId: 0, teamId: 0, callsign: 'P0' },
      { playerId: 1, teamId: 0, callsign: 'P1' },
      { playerId: 2, teamId: 1, callsign: 'P2' },
      { playerId: 3, teamId: 1, callsign: 'P3' },
    ];

    const peers = LocalLoopbackTransport.createPeerMesh<LockstepCommand>(slots, {
      echoSelf: false,
    });
    expect(peers).toHaveLength(4);

    const p0 = peers[0]!;
    const p2 = peers[2]!;
    const p3 = peers[3]!;

    const p0Inbox: CommandFrame<LockstepCommand>[] = [];
    const p2Inbox: CommandFrame<LockstepCommand>[] = [];
    const p3Hashes: StateHashFrame[] = [];

    p0.onCommands((f) => p0Inbox.push(f));
    p2.onCommands((f) => p2Inbox.push(f));
    p3.onStateHash((f) => p3Hashes.push(f));

    await Promise.all(peers.map((peer) => peer.connect()));

    p0.sendCommands(5, [{ type: 'LAUNCH_DAEMON', playerId: 0, tick: 5 }]);
    p2.sendStateHash(5, 0x1234abcd);

    // echoSelf: false => p0 does not receive its own frame, p2 does
    expect(p0Inbox).toHaveLength(0);
    expect(p2Inbox).toHaveLength(1);
    expect(p2Inbox[0]?.playerId).toBe(0);
    expect(p2Inbox[0]?.teamId).toBe(0);

    // p3 receives p2's state hash with teamId 1
    expect(p3Hashes).toHaveLength(1);
    expect(p3Hashes[0]).toEqual({
      tick: 5,
      playerId: 2,
      teamId: 1,
      hash: 0x1234abcd,
    });

    await Promise.all(peers.map((peer) => peer.disconnect()));
  });

  it('rejects duplicate playerId slots, unlisted/mismatched local slot, and negative ticks', async () => {
    expect(
      () =>
        new LocalLoopbackTransport({
          localPlayerId: 2,
          localTeamId: 0,
          players: [{ playerId: 0, teamId: 0 }],
        })
    ).toThrow(/localPlayerId 2 is not present/i);

    expect(
      () =>
        new LocalLoopbackTransport({
          localPlayerId: 0,
          localTeamId: 1,
          players: [{ playerId: 0, teamId: 0 }],
        })
    ).toThrow(/localTeamId 1 does not match/i);

    const transport = new LocalLoopbackTransport();
    await expect(
      transport.connect({
        matchId: 'bad-match',
        localPlayerId: 0,
        localTeamId: 0,
        players: [
          { playerId: 0, teamId: 0 },
          { playerId: 0, teamId: 1 },
        ],
      })
    ).rejects.toThrow(/Duplicate playerId/i);

    await expect(
      transport.connect({
        matchId: 'bad-local-team',
        localPlayerId: 0,
        localTeamId: 1,
        players: [
          { playerId: 0, teamId: 0 },
          { playerId: 1, teamId: 1 },
        ],
      })
    ).rejects.toThrow(/localTeamId 1 does not match/i);

    await transport.connect();
    expect(() => transport.sendCommands(-1, [])).toThrow(RangeError);
  });

  it('deep-clones command payloads per handler so caller or peer mutations do not leak', async () => {
    interface MoveCmd extends LockstepCommand {
      operativeIds: number[];
    }
    const transport = new LocalLoopbackTransport<MoveCmd>();
    const receivedA: CommandFrame<MoveCmd>[] = [];
    const receivedB: CommandFrame<MoveCmd>[] = [];
    transport.onCommands((frame) => {
      receivedA.push(frame);
      frame.commands[0]?.operativeIds.push(777);
    });
    transport.onCommands((frame) => receivedB.push(frame));
    await transport.connect();

    const cmd: MoveCmd = { type: 'MOVE_OPERATIVES', playerId: 0, operativeIds: [1, 2] };
    transport.sendCommands(3, [cmd]);
    cmd.operativeIds.push(999);

    expect(receivedA).toHaveLength(1);
    expect(receivedB).toHaveLength(1);
    expect(receivedB[0]?.commands[0]?.operativeIds).toEqual([1, 2]);
  });

  it('rejects outgoing spoofed commands and drops invalid incoming frames without aborting broadcast', async () => {
    const bus = new LoopbackBus<LockstepCommand>();
    const slots = [
      { playerId: 0, teamId: 0 },
      { playerId: 1, teamId: 1 },
    ];
    const p0 = new LocalLoopbackTransport<LockstepCommand>({
      localPlayerId: 0,
      localTeamId: 0,
      players: slots,
      bus,
    });
    const p1 = new LocalLoopbackTransport<LockstepCommand>({
      localPlayerId: 1,
      localTeamId: 1,
      players: slots,
      bus,
    });
    await p0.connect();
    await p1.connect();

    const p0Inbox: CommandFrame<LockstepCommand>[] = [];
    const p1Inbox: CommandFrame<LockstepCommand>[] = [];
    const p1Hashes: StateHashFrame[] = [];
    p0.onCommands((f) => p0Inbox.push(f));
    p1.onCommands((f) => p1Inbox.push(f));
    p1.onStateHash((f) => p1Hashes.push(f));

    // Outgoing spoof throws loudly
    expect(() =>
      p0.sendCommands(4, [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 4 }])
    ).toThrow(/Command playerId mismatch/i);

    // Incoming frame with mismatched cmd.playerId is dropped (no throw, not delivered)
    expect(() =>
      p1.receiveCommandFrame({
        tick: 4,
        playerId: 0,
        teamId: 0,
        commands: [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 4 }],
      })
    ).not.toThrow();
    expect(p1Inbox).toHaveLength(0);

    // Incoming frame with mismatched playerId/teamId slot is dropped (no throw, not delivered)
    expect(() =>
      p1.receiveCommandFrame({
        tick: 4,
        playerId: 0,
        teamId: 1,
        commands: [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 4 }],
      })
    ).not.toThrow();
    expect(p1Inbox).toHaveLength(0);

    // Incoming state hash with unlisted/mismatched slot is dropped
    expect(() =>
      p1.receiveStateHashFrame({
        tick: 4,
        playerId: 0,
        teamId: 1,
        hash: 0xdeadbeef,
      })
    ).not.toThrow();
    expect(p1Hashes).toHaveLength(0);

    // LoopbackBus drops frames where sender identity does not match frame.playerId/teamId
    bus.broadcastCommands(
      p0,
      {
        tick: 5,
        playerId: 1,
        teamId: 1,
        commands: [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 5 }],
      },
      true
    );
    expect(p0Inbox).toHaveLength(0);
    expect(p1Inbox).toHaveLength(0);

    // Valid command still delivers cleanly to all peers on bus
    p0.sendCommands(6, [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 6 }]);
    expect(p0Inbox).toHaveLength(1);
    expect(p1Inbox).toHaveLength(1);

    await p0.disconnect();
    await p1.disconnect();
  });
});
