import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLOUDFLARE_FREE_ICE_CONFIG,
  CLOUDFLARE_STUN_URL,
  LocalLoopbackTransport,
  LockstepSession,
  MAX_LOCKSTEP_FUTURE_TICKS,
  MAX_P2P_CHAT_LENGTH,
  P2P_MAX_CHATS_PER_WINDOW,
  P2P_MAX_PINGS_PER_WINDOW,
  sanitizeP2pChatText,
  STRICT_NAT_DIAGNOSTIC,
  StrictNatError,
  WEBRTC_DATA_CHANNEL_LABEL,
  WebRtcStunTransport,
  type CommandFrame,
  type LockstepCommand,
  type P2pChatMessage,
  type P2pPingMessage,
  type PeerLostEvent,
  type PureStunIceConfig,
  type RtcDataChannelLike,
  type RtcIceCandidateLike,
  type RtcPeerConnectionLike,
  type RtcSessionDescriptionLike,
  type SignalingWebSocketLike,
  type StrictNatDiagnostic,
  type TransportConnectionState,
} from '../src/index.js';

// ---------------------------------------------------------------------------
// Deterministic In-Memory WebSocket + RTCPeerConnection + DataChannel Mocks
// ---------------------------------------------------------------------------

class MockDataChannel implements RtcDataChannelLike {
  public readonly label: string;
  public readyState = 'connecting';
  public onopen: ((ev?: unknown) => void) | null = null;
  public onclose: ((ev?: unknown) => void) | null = null;
  public onerror: ((ev?: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public remotePeer: MockDataChannel | null = null;
  public readonly sent: string[] = [];

  public constructor(label: string) {
    this.label = label;
  }

  public openPair(): void {
    this.readyState = 'open';
    this.onopen?.();
    if (this.remotePeer && this.remotePeer.readyState !== 'open') {
      this.remotePeer.readyState = 'open';
      this.remotePeer.onopen?.();
    }
  }

  public send(data: string): void {
    this.sent.push(data);
    if (this.remotePeer && this.remotePeer.readyState === 'open') {
      this.remotePeer.onmessage?.({ data });
    }
  }

  public injectRaw(data: string): void {
    this.onmessage?.({ data });
  }

  public close(): void {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

class MockPeerConnection implements RtcPeerConnectionLike {
  public readonly receivedConfig: PureStunIceConfig;
  public iceConnectionState = 'new';
  public remoteDescription: RtcSessionDescriptionLike | null = null;
  public onicecandidate: ((ev: { candidate: RtcIceCandidateLike | null }) => void) | null = null;
  public oniceconnectionstatechange: ((ev?: unknown) => void) | null = null;
  public ondatachannel: ((ev: { channel: RtcDataChannelLike }) => void) | null = null;

  public localChannel: MockDataChannel | null = null;
  public readonly addedCandidates: RtcIceCandidateLike[] = [];
  public closed = false;
  public linkedPeer: MockPeerConnection | null = null;
  private readonly autoOpen: boolean;

  public constructor(config: PureStunIceConfig, autoOpen = true) {
    this.receivedConfig = config;
    this.autoOpen = autoOpen;
  }

  public createDataChannel(label: string): RtcDataChannelLike {
    const dc = new MockDataChannel(label);
    this.localChannel = dc;
    return dc;
  }

  public async createOffer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'offer', sdp: 'v=0\r\nmock-offer' };
  }

  public async createAnswer(): Promise<RtcSessionDescriptionLike> {
    return { type: 'answer', sdp: 'v=0\r\nmock-answer' };
  }

  public async setLocalDescription(_desc: RtcSessionDescriptionLike): Promise<void> {
    // Emit a mock STUN host/srflx candidate
    queueMicrotask(() => {
      if (!this.closed) {
        this.onicecandidate?.({
          candidate: {
            candidate: 'candidate:1 1 UDP 2122252543 198.51.100.10 54321 typ srflx',
            sdpMid: '0',
            sdpMLineIndex: 0,
          },
        });
      }
    });
  }

  public async setRemoteDescription(desc: RtcSessionDescriptionLike): Promise<void> {
    this.remoteDescription = desc;
    if (desc.type === 'answer' && this.autoOpen && this.linkedPeer && this.localChannel) {
      const remoteDc = new MockDataChannel(this.localChannel.label);
      this.localChannel.remotePeer = remoteDc;
      remoteDc.remotePeer = this.localChannel;
      this.linkedPeer.localChannel = remoteDc;
      this.linkedPeer.ondatachannel?.({ channel: remoteDc });

      queueMicrotask(() => {
        if (!this.closed && this.localChannel) {
          this.iceConnectionState = 'connected';
          this.linkedPeer!.iceConnectionState = 'connected';
          this.localChannel.openPair();
        }
      });
    }
  }

  public async addIceCandidate(candidate: RtcIceCandidateLike): Promise<void> {
    this.addedCandidates.push(candidate);
  }

  public triggerIceFailed(): void {
    this.iceConnectionState = 'failed';
    this.oniceconnectionstatechange?.();
  }

  public close(): void {
    this.closed = true;
    this.localChannel?.close();
  }
}

class MockSignalingSocket implements SignalingWebSocketLike {
  public readyState = 0; // CONNECTING
  public onopen: ((ev?: unknown) => void) | null = null;
  public onclose: ((ev?: unknown) => void) | null = null;
  public onerror: ((ev?: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public readonly sent: string[] = [];
  public closed = false;
  public closeReason: string | undefined;

  private readonly onSendCallback: (data: string) => void;
  private readonly onCloseCallback: () => void;

  public constructor(onSend: (data: string) => void, onClose: () => void) {
    this.onSendCallback = onSend;
    this.onCloseCallback = onClose;
  }

  public open(): void {
    if (this.closed) {
      return;
    }
    this.readyState = 1; // OPEN
    this.onopen?.();
  }

  public deliver(payload: Record<string, unknown>): void {
    if (this.closed) {
      return;
    }
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  public send(data: string): void {
    this.sent.push(data);
    this.onSendCallback(data);
  }

  public close(_code?: number, reason?: string): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.closeReason = reason;
    this.readyState = 3; // CLOSED
    this.onCloseCallback();
    this.onclose?.();
  }
}

class MockSignalingHub {
  private readonly peers = new Map<
    string,
    {
      peerId: string;
      playerId: number;
      teamId: number;
      callsign: string;
      isHost: boolean;
      socket: MockSignalingSocket;
    }
  >();
  public readonly sockets: MockSignalingSocket[] = [];
  public readonly allClientMessages: Record<string, unknown>[] = [];
  private nextId = 0;

  public createSocket(url: string): MockSignalingSocket {
    const parsed = new URL(url);
    const callsign = parsed.searchParams.get('callsign') ?? 'RUNNER_01';
    const playerId = this.nextId++;
    const teamId = playerId % 2;
    const peerId = `peer-${playerId}`;
    const isHost = playerId === 0;

    const socket = new MockSignalingSocket(
      (raw) => {
        const msg = JSON.parse(raw) as Record<string, unknown>;
        this.allClientMessages.push(msg);
        const targetPeerId = msg['targetPeerId'];
        if (typeof targetPeerId === 'string') {
          const target = this.peers.get(targetPeerId);
          if (target) {
            target.socket.deliver({ ...msg, fromPeerId: peerId });
          }
        }
      },
      () => {
        this.peers.delete(peerId);
      }
    );

    this.sockets.push(socket);
    const record = { peerId, playerId, teamId, callsign, isHost, socket };
    const existingPeers = [...this.peers.values()].map((p) => ({
      peerId: p.peerId,
      playerId: p.playerId,
      teamId: p.teamId,
      callsign: p.callsign,
      isHost: p.isHost,
    }));
    this.peers.set(peerId, record);

    queueMicrotask(() => {
      socket.open();
      socket.deliver({
        type: 'welcome',
        roomCode: 'ZDB7X9',
        peerId,
        playerId,
        teamId,
        isHost,
        peers: existingPeers,
      });
      for (const other of this.peers.values()) {
        if (other.peerId !== peerId) {
          other.socket.deliver({
            type: 'peer-joined',
            peer: { peerId, playerId, teamId, callsign, isHost },
          });
        }
      }
    });

    return socket;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WebRtcStunTransport', () => {
  it('completes Host + Guest handshake via Cloudflare STUN and IMMEDIATELY closes signaling WS on P2P open', async () => {
    const hub = new MockSignalingHub();
    const createdPcs: MockPeerConnection[] = [];

    const createPc = (cfg: PureStunIceConfig): RtcPeerConnectionLike => {
      const pc = new MockPeerConnection(cfg, true);
      createdPcs.push(pc);
      if (createdPcs.length === 2) {
        createdPcs[0]!.linkedPeer = createdPcs[1]!;
        createdPcs[1]!.linkedPeer = createdPcs[0]!;
      }
      return pc;
    };

    const mockFetch: typeof fetch = (async () =>
      ({
        ok: true,
        status: 200,
        json: async () => ({ roomCode: 'ZDB7X9', displayCode: 'ZDB-ZDB7X9' }),
      }) as Response) as typeof fetch;

    const host = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      callsign: 'Host_Alpha',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: createPc,
      fetchImpl: mockFetch,
    });

    const guest = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'ZDB-ZDB7X9',
      callsign: 'Guest_Beta',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: createPc,
    });

    // Host initiates room creation first, then Guest joins with the room code
    const hostConnect = host.connect();
    await new Promise((r) => setTimeout(r, 10));
    const guestConnect = guest.connect();
    await Promise.all([hostConnect, guestConnect]);

    // Verify signaling wire messages used string SDP (matching apps/signaling protocol.ts)
    const offerMsg = hub.allClientMessages.find((m) => m['type'] === 'offer');
    const answerMsg = hub.allClientMessages.find((m) => m['type'] === 'answer');
    expect(typeof offerMsg?.['sdp']).toBe('string');
    expect(typeof answerMsg?.['sdp']).toBe('string');

    // 1. Pure STUN-Only ICE config verified
    expect(createdPcs).toHaveLength(2);
    for (const pc of createdPcs) {
      expect(pc.receivedConfig).toBe(CLOUDFLARE_FREE_ICE_CONFIG);
      expect(pc.receivedConfig.iceServers[0].urls).toEqual([CLOUDFLARE_STUN_URL]);
    }
    expect(createdPcs[0]?.localChannel?.label).toBe(WEBRTC_DATA_CHANNEL_LABEL);

    // 2. CRITICAL INVARIANT: Signaling WebSockets are CLOSED immediately upon P2P open
    expect(host.getState()).toBe('connected');
    expect(guest.getState()).toBe('connected');
    expect(host.isSignalingClosedAfterP2p()).toBe(true);
    expect(guest.isSignalingClosedAfterP2p()).toBe(true);
    expect(host.getSignalingState()).toBe('closed-after-p2p');
    expect(guest.getSignalingState()).toBe('closed-after-p2p');
    expect(hub.sockets).toHaveLength(2);
    expect(hub.sockets[0]?.closed).toBe(true);
    expect(hub.sockets[1]?.closed).toBe(true);
    expect(hub.sockets[0]?.closeReason).toBe('p2p-connected');

    // 3. Gameplay commands flow strictly over DataChannel — ZERO messages to signaling WS
    const signalingMsgCountBeforePlay = hub.allClientMessages.length;
    const guestCommands: CommandFrame<LockstepCommand>[] = [];
    guest.onCommands((frame) => guestCommands.push(frame));

    host.sendCommands(12, [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 12 }]);
    expect(guestCommands).toHaveLength(1);
    expect(guestCommands[0]).toEqual({
      tick: 12,
      playerId: 0,
      teamId: 0,
      commands: [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 12 }],
    });
    expect(hub.allClientMessages.length).toBe(signalingMsgCountBeforePlay);

    await Promise.all([host.disconnect(), guest.disconnect()]);
  });

  it('does not time out in an empty lobby, and triggers STRICT_NAT_DIAGNOSTIC 8000ms after peer ICE negotiation starts', async () => {
    vi.useFakeTimers();
    const hub = new MockSignalingHub();
    const diagnostics: StrictNatDiagnostic[] = [];

    const host = new WebRtcStunTransport({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'NAT888',
      callsign: 'Host_NAT',
      iceTimeoutMs: 8000,
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => new MockPeerConnection(cfg, false),
    });
    const guest = new WebRtcStunTransport({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'NAT888',
      callsign: 'Guest_NAT',
      iceTimeoutMs: 8000,
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => new MockPeerConnection(cfg, false),
    });
    host.onDiagnostic((d) => diagnostics.push(d));

    const hostSettled = host.connect().catch((err: unknown) => err);

    // Waiting 15s in an empty lobby BEFORE any guest joins must NOT trigger Strict-NAT timeout
    await vi.advanceTimersByTimeAsync(15_000);
    expect(host.getState()).toBe('connecting');
    expect(host.getDiagnostic()).toBeNull();

    // Now guest joins -> ICE negotiation starts -> stalls for 8000ms -> triggers STRICT_NAT_DIAGNOSTIC
    const guestSettled = guest.connect().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(8000);

    const err = await hostSettled;
    expect(err).toBeInstanceOf(StrictNatError);
    expect((err as StrictNatError).diagnostic).toBe(STRICT_NAT_DIAGNOSTIC);
    expect(host.getState()).toBe('error');
    expect(host.getSignalingState()).toBe('error');
    expect(host.getDiagnostic()).toBe(STRICT_NAT_DIAGNOSTIC);
    expect(diagnostics).toEqual([STRICT_NAT_DIAGNOSTIC]);
    expect(hub.sockets[0]?.closed).toBe(true);

    await guestSettled;
    await guest.disconnect();
  });

  it('triggers STRICT_NAT_DIAGNOSTIC immediately when iceConnectionState transitions to failed', async () => {
    const hub = new MockSignalingHub();
    const hostPcs: MockPeerConnection[] = [];
    const guestPcs: MockPeerConnection[] = [];

    const host = new WebRtcStunTransport({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'FAIL99',
      callsign: 'Host_ICE',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, false);
        hostPcs.push(pc);
        return pc;
      },
    });
    const guest = new WebRtcStunTransport({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'FAIL99',
      callsign: 'Guest_ICE',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, false);
        guestPcs.push(pc);
        return pc;
      },
    });

    const hostErrPromise = host.connect().catch((e: unknown) => e);
    const guestErrPromise = guest.connect().catch((e: unknown) => e);

    // Wait a tick for welcome + peer-joined + PC creation
    await new Promise((r) => setTimeout(r, 20));
    expect(hostPcs).toHaveLength(1);
    expect(guestPcs).toHaveLength(1);
    hostPcs[0]!.triggerIceFailed();

    const hostErr = await hostErrPromise;
    expect(hostErr).toBeInstanceOf(StrictNatError);
    expect(host.getState()).toBe('error');
    expect(host.getDiagnostic()).toBe(STRICT_NAT_DIAGNOSTIC);
    expect(hub.sockets[0]?.closed).toBe(true);

    await guest.disconnect();
    await guestErrPromise;
  });

  it('drops spoofed DataChannel frames, sanitizes P2P chat, and rate-limits pings & chat', async () => {
    const hub = new MockSignalingHub();
    const pcs: MockPeerConnection[] = [];
    let fakeNow = 10_000;

    const createPc = (cfg: PureStunIceConfig): RtcPeerConnectionLike => {
      const pc = new MockPeerConnection(cfg, true);
      pcs.push(pc);
      if (pcs.length === 2) {
        pcs[0]!.linkedPeer = pcs[1]!;
        pcs[1]!.linkedPeer = pcs[0]!;
      }
      return pc;
    };

    const host = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'CHAT42',
      callsign: 'Host_Sec',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: createPc,
      now: () => fakeNow,
    });
    const guest = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'CHAT42',
      callsign: 'Guest_Sec',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: createPc,
      now: () => fakeNow,
    });

    // Host initiates room creation first, then Guest joins with the room code
    const hostConnect = host.connect();
    await new Promise((r) => setTimeout(r, 10));
    const guestConnect = guest.connect();
    await Promise.all([hostConnect, guestConnect]);

    const guestCommands: CommandFrame<LockstepCommand>[] = [];
    const guestPings: P2pPingMessage[] = [];
    const guestChats: P2pChatMessage[] = [];
    guest.onCommands((f) => guestCommands.push(f));
    guest.onPing((p) => guestPings.push(p));
    guest.onChat((c) => guestChats.push(c));

    // Inject spoofed command frame directly onto guest's DataChannel (claims playerId 0, cmd targets 1)
    const guestDc = pcs[1]!.localChannel!;
    guestDc.injectRaw(
      JSON.stringify({
        kind: 'COMMANDS',
        tick: 7,
        playerId: 0,
        teamId: 0,
        commands: [{ type: 'MOVE_OPERATIVES', playerId: 1, tick: 7 }],
      })
    );
    // Spoofed teamId
    guestDc.injectRaw(
      JSON.stringify({
        kind: 'COMMANDS',
        tick: 7,
        playerId: 0,
        teamId: 1,
        commands: [{ type: 'MOVE_OPERATIVES', playerId: 0, tick: 7 }],
      })
    );
    expect(guestCommands).toHaveLength(0);

    // P2P Chat sanitization: control chars stripped & clamped to <= 160 chars
    const dirtyChat = `  \u0000\u0007Breach \u001bVault! ${'X'.repeat(200)}  `;
    expect(sanitizeP2pChatText(dirtyChat).length).toBe(MAX_P2P_CHAT_LENGTH);
    expect(host.sendChat(dirtyChat)).toBe(true);
    expect(guestChats).toHaveLength(1);
    expect(guestChats[0]?.text.length).toBe(MAX_P2P_CHAT_LENGTH);
    expect(guestChats[0]?.text.startsWith('Breach Vault!')).toBe(true);
    expect(guestChats[0]?.callsign).toBe('Host_Sec');

    // Chat rate limit (already sent 1; send up to P2P_MAX_CHATS_PER_WINDOW, next returns false)
    for (let i = 1; i < P2P_MAX_CHATS_PER_WINDOW; i++) {
      expect(host.sendChat(`msg ${i}`)).toBe(true);
    }
    expect(host.sendChat('rate limited')).toBe(false);
    expect(guestChats).toHaveLength(P2P_MAX_CHATS_PER_WINDOW);

    // Ping delivery & rate limit
    for (let i = 0; i < P2P_MAX_PINGS_PER_WINDOW; i++) {
      expect(host.sendPing(10 + i, 'VAULT', 32_000, 20_000)).toBe(true);
    }
    expect(host.sendPing(99, 'BREACH', 1000, 1000)).toBe(false);
    expect(guestPings).toHaveLength(P2P_MAX_PINGS_PER_WINDOW);
    expect(guestPings[0]?.pingType).toBe('VAULT');

    // Advancing clock beyond window restores quota
    fakeNow += 6_000;
    expect(host.sendPing(100, 'HONEYPOT', 5000, 5000)).toBe(true);
    expect(guestPings).toHaveLength(P2P_MAX_PINGS_PER_WINDOW + 1);

    await Promise.all([host.disconnect(), guest.disconnect()]);
  });

  it('notifies onPeerLost and transitions state when a peer drops after P2P connect', async () => {
    const hub = new MockSignalingHub();
    const hostPcs: MockPeerConnection[] = [];
    const guestPcs: MockPeerConnection[] = [];

    const pairIfReady = () => {
      if (hostPcs.length === 1 && guestPcs.length === 1) {
        hostPcs[0]!.linkedPeer = guestPcs[0]!;
        guestPcs[0]!.linkedPeer = hostPcs[0]!;
      }
    };

    const host = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'DROP01',
      callsign: 'Host_Drop',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, true);
        hostPcs.push(pc);
        pairIfReady();
        return pc;
      },
    });
    const guest = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'DROP01',
      callsign: 'Guest_Drop',
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, true);
        guestPcs.push(pc);
        pairIfReady();
        return pc;
      },
    });

    const peerLostEvents: PeerLostEvent[] = [];
    const states: TransportConnectionState[] = [];
    host.onPeerLost((ev) => peerLostEvents.push(ev));
    host.onStateChange((s) => states.push(s));

    await Promise.all([host.connect(), guest.connect()]);
    expect(host.getState()).toBe('connected');

    // Simulate post-connect DataChannel closure -> transitions to 'disconnected'
    hostPcs[0]!.localChannel!.close();
    expect(host.getState()).toBe('disconnected');
    expect(peerLostEvents).toHaveLength(1);
    expect(peerLostEvents[0]).toMatchObject({
      playerId: 1,
      teamId: 1,
      reason: 'datachannel-closed',
    });
    expect(states).toContain('disconnected');

    await guest.disconnect();

    // Also test post-connect ICE 'failed' -> 'error' AND 'closed' -> 'disconnected'
    const hub2 = new MockSignalingHub();
    const h2Pcs: MockPeerConnection[] = [];
    const g2Pcs: MockPeerConnection[] = [];
    const link2 = () => {
      if (h2Pcs.length === 1 && g2Pcs.length === 1) {
        h2Pcs[0]!.linkedPeer = g2Pcs[0]!;
        g2Pcs[0]!.linkedPeer = h2Pcs[0]!;
      }
    };
    const host2 = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'DROP02',
      callsign: 'Host_IceF',
      createWebSocket: (url) => hub2.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, true);
        h2Pcs.push(pc);
        link2();
        return pc;
      },
    });
    const guest2 = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'DROP02',
      callsign: 'Guest_IceF',
      createWebSocket: (url) => hub2.createSocket(url),
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, true);
        g2Pcs.push(pc);
        link2();
        return pc;
      },
    });

    const host2Lost: PeerLostEvent[] = [];
    host2.onPeerLost((ev) => host2Lost.push(ev));
    await Promise.all([host2.connect(), guest2.connect()]);

    h2Pcs[0]!.triggerIceFailed();
    expect(host2.getState()).toBe('error');
    expect(host2Lost).toHaveLength(1);
    expect(host2Lost[0]?.reason).toBe('ice-failed');
    await guest2.disconnect();
  });

  it('queues out-of-order ICE candidates until setRemoteDescription, guards connect() re-entrancy, and rejects duplicate/invalid slots', async () => {
    vi.useFakeTimers();
    const sockets: MockSignalingSocket[] = [];
    const pcs: MockPeerConnection[] = [];

    const transport = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'OOICE1',
      callsign: 'Guest_OO',
      expectedPlayers: 4, // >2 so peer cap does NOT mask duplicate/OOB slot validation
      iceTimeoutMs: 4000,
      createWebSocket: () => {
        const sock = new MockSignalingSocket(() => {}, () => {});
        sockets.push(sock);
        return sock;
      },
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, false);
        pcs.push(pc);
        return pc;
      },
    });

    const connectSettled = transport.connect().catch((e: unknown) => e);
    // Re-entrant connect() while connecting must reject immediately
    await expect(transport.connect()).rejects.toThrow(/already in progress/i);

    const ws = sockets[0]!;
    ws.open();
    // Deliver welcome as playerId=1 with invalid/duplicate peers BEFORE valid peer-0
    ws.deliver({
      type: 'welcome',
      roomCode: 'OOICE1',
      peerId: 'peer-1',
      playerId: 1,
      teamId: 1,
      isHost: false,
      peers: [
        { peerId: 'peer-dup', playerId: 1, teamId: 1, callsign: 'Spoof_Local', isHost: false },
        { peerId: 'peer-oob', playerId: 9, teamId: 0, callsign: 'Oob_Peer', isHost: false },
        { peerId: 'peer-0', playerId: 0, teamId: 0, callsign: 'Host_0', isHost: true },
        { peerId: 'peer-dup2', playerId: 0, teamId: 0, callsign: 'Spoof_Host', isHost: false },
      ],
    });
    // Deliver ICE BEFORE offer (out-of-order!)
    ws.deliver({
      type: 'ice',
      fromPeerId: 'peer-0',
      candidate: { candidate: 'candidate:early', sdpMid: '0', sdpMLineIndex: 0 },
    });
    ws.deliver({
      type: 'offer',
      fromPeerId: 'peer-0',
      sdp: 'v=0\r\nearly-offer',
    });

    await vi.advanceTimersByTimeAsync(10);
    // Only valid peer-0 PC created (duplicate local, OOB, and duplicate remote slots all rejected!)
    expect(pcs).toHaveLength(1);
    expect(transport.getPlayers().map((p) => p.playerId)).toEqual([0, 1]);
    expect(transport.getPlayers().find((p) => p.playerId === 1)?.callsign).toBe('Guest_OO');
    // Out-of-order ICE candidate was queued and flushed after setRemoteDescription
    expect(pcs[0]!.addedCandidates).toHaveLength(1);
    expect(pcs[0]!.addedCandidates[0]?.candidate).toBe('candidate:early');

    // Custom 4000ms iceTimeoutMs fires and reports exact timeoutMs in diagnostic
    await vi.advanceTimersByTimeAsync(4000);
    const err = await connectSettled;
    expect(err).toBeInstanceOf(StrictNatError);
    expect((err as StrictNatError).diagnostic.timeoutMs).toBe(4000);
  });

  it('clears per-peer ICE timer and slot on peer-left so guest can rejoin cleanly without false Strict-NAT timeout', async () => {
    vi.useFakeTimers();
    const sockets: MockSignalingSocket[] = [];
    const pcs: MockPeerConnection[] = [];

    const host = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'REJOIN',
      callsign: 'Host_RJ',
      iceTimeoutMs: 8000,
      createWebSocket: () => {
        const sock = new MockSignalingSocket(() => {}, () => {});
        sockets.push(sock);
        return sock;
      },
      createPeerConnection: (cfg) => {
        const pc = new MockPeerConnection(cfg, false);
        pcs.push(pc);
        return pc;
      },
    });

    const hostConnect = host.connect();
    const ws = sockets[0]!;
    ws.open();
    ws.deliver({
      type: 'welcome',
      roomCode: 'REJOIN',
      peerId: 'peer-0',
      playerId: 0,
      teamId: 0,
      isHost: true,
      peers: [],
    });

    // Guest joins as playerId 1, then leaves after 3s
    ws.deliver({
      type: 'peer-joined',
      peer: { peerId: 'peer-1a', playerId: 1, teamId: 1, callsign: 'Guest_A', isHost: false },
    });
    await vi.advanceTimersByTimeAsync(3000);
    expect(host.getPlayers().map((p) => p.playerId)).toEqual([0, 1]);

    ws.deliver({ type: 'peer-left', peerId: 'peer-1a' });
    await vi.advanceTimersByTimeAsync(10);
    // Departed peer's slot was removed (preserving local slot)
    expect(host.getPlayers().map((p) => p.playerId)).toEqual([0]);

    // Waiting 12s after guest left must NOT trigger false Strict-NAT timeout!
    await vi.advanceTimersByTimeAsync(12_000);
    expect(host.getState()).toBe('connecting');
    expect(host.getDiagnostic()).toBeNull();

    // Guest rejoins with the SAME playerId=1 and opens DataChannel -> succeeds!
    ws.deliver({
      type: 'peer-joined',
      peer: { peerId: 'peer-1b', playerId: 1, teamId: 1, callsign: 'Guest_B', isHost: false },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(host.getPlayers().map((p) => p.playerId)).toEqual([0, 1]);
    expect(pcs).toHaveLength(2);
    pcs[1]!.localChannel!.openPair();

    await hostConnect;
    expect(host.getState()).toBe('connected');
    expect(host.isSignalingClosedAfterP2p()).toBe(true);
    await host.disconnect();
  });

  it('ignores delayed onclose from a previous socket after disconnect() -> reconnect()', async () => {
    const sockets: MockSignalingSocket[] = [];
    const transport = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'RECON1',
      callsign: 'Host_RC',
      createWebSocket: () => {
        const sock = new MockSignalingSocket(() => {}, () => {});
        sockets.push(sock);
        return sock;
      },
      createPeerConnection: (cfg) => new MockPeerConnection(cfg, false),
    });

    const firstAttempt = transport.connect().catch((e: unknown) => e);
    const oldWs = sockets[0]!;
    await transport.disconnect();
    await firstAttempt;

    // Start a fresh reconnect
    const secondAttempt = transport.connect().catch((e: unknown) => e);
    const newWs = sockets[1]!;
    newWs.open();

    // Delayed async onclose fires on the old socket -> must NOT fail the fresh connection!
    oldWs.onclose?.();
    expect(transport.getState()).toBe('connecting');
    expect(transport.getSignalingState()).toBe('signaling');

    await transport.disconnect();
    await secondAttempt;
  });

  it('connects a staggered 3-player mesh (>8s between joins) without false Strict-NAT timeout', async () => {
    vi.useFakeTimers();
    const hub = new MockSignalingHub();

    class MeshPeerConnection extends MockPeerConnection {
      public readonly ownerId: number;
      public constructor(ownerId: number, cfg: PureStunIceConfig) {
        super(cfg, true);
        this.ownerId = ownerId;
      }
    }

    const meshPcs: MeshPeerConnection[] = [];
    const makeMeshPc = (ownerId: number) => (cfg: PureStunIceConfig): RtcPeerConnectionLike => {
      const pc = new MeshPeerConnection(ownerId, cfg);
      const partner = meshPcs.find(
        (other) => other.ownerId !== ownerId && other.linkedPeer === null
      );
      if (partner) {
        pc.linkedPeer = partner;
        partner.linkedPeer = pc;
      }
      meshPcs.push(pc);
      return pc;
    };

    const p0 = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'MESH3P',
      callsign: 'P0_Host',
      expectedPlayers: 3,
      iceTimeoutMs: 8000,
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: makeMeshPc(0),
    });
    const p1 = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'MESH3P',
      callsign: 'P1_Ally',
      expectedPlayers: 3,
      iceTimeoutMs: 8000,
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: makeMeshPc(1),
    });
    const p2 = new WebRtcStunTransport<LockstepCommand>({
      signalingUrl: 'http://127.0.0.1:8787',
      roomCode: 'MESH3P',
      callsign: 'P2_Foe',
      expectedPlayers: 3,
      iceTimeoutMs: 8000,
      createWebSocket: (url) => hub.createSocket(url),
      createPeerConnection: makeMeshPc(2),
    });

    // P0 and P1 join first and open their DC, then 10s pass before P2 joins!
    const p0Done = p0.connect();
    const p1Done = p1.connect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(p0.getState()).toBe('connecting');
    expect(p1.getState()).toBe('connecting');

    const p2Done = p2.connect();
    await vi.advanceTimersByTimeAsync(50);
    await Promise.all([p0Done, p1Done, p2Done]);

    expect(p0.isSignalingClosedAfterP2p()).toBe(true);
    expect(p1.isSignalingClosedAfterP2p()).toBe(true);
    expect(p2.isSignalingClosedAfterP2p()).toBe(true);
    expect(hub.sockets.every((s) => s.closed)).toBe(true);

    await Promise.all([p0.disconnect(), p1.disconnect(), p2.disconnect()]);
  });
});

describe('LockstepSession', () => {
  it('enforces input-delay tick barrier and deterministic (playerId, index) command ordering across 2 peers', async () => {
    const slots = [
      { playerId: 0, teamId: 0, callsign: 'P0' },
      { playerId: 1, teamId: 1, callsign: 'P1' },
    ];
    const [t0, t1] = LocalLoopbackTransport.createPeerMesh<LockstepCommand>(slots, {
      echoSelf: false,
    });
    await Promise.all([t0!.connect(), t1!.connect()]);

    const s0 = new LockstepSession<LockstepCommand>(t0!, {
      localPlayerId: 0,
      playerIds: [0, 1],
      inputDelayTicks: 2,
      hashIntervalTicks: 20,
    });
    const s1 = new LockstepSession<LockstepCommand>(t1!, {
      localPlayerId: 1,
      playerIds: [0, 1],
      inputDelayTicks: 2,
      hashIntervalTicks: 20,
    });

    // Queue commands at tick 0 -> stamped for tick 2 (inputDelayTicks = 2)
    s0.queueLocalCommand({ type: 'MOVE_OPERATIVES', playerId: 0 });
    s0.queueLocalCommand({ type: 'LAUNCH_DAEMON', playerId: 0 });
    s1.queueLocalCommand({ type: 'TRAIN_OPERATIVE', playerId: 1 });

    // Peer 0 advances ticks 0 and 1 (bootstrap ticks), flushing tick 2 & tick 3
    expect(s0.tryAdvanceTick()).toEqual({ ready: true, tick: 0, commands: [], missingPlayerIds: [] });
    expect(s0.tryAdvanceTick()).toEqual({ ready: true, tick: 1, commands: [], missingPlayerIds: [] });

    // Tick barrier: Peer 1 hasn't sent tick 2 yet -> Peer 0 MUST wait (ready: false)
    const waiting = s0.tryAdvanceTick();
    expect(waiting.ready).toBe(false);
    expect(waiting.tick).toBe(2);
    expect(waiting.missingPlayerIds).toEqual([1]);
    expect(s0.getCurrentTick()).toBe(2);

    // Now Peer 1 advances tick 0 (sending its tick 2 frame) and tick 1 (sending tick 3)
    expect(s1.tryAdvanceTick().ready).toBe(true);
    expect(s1.tryAdvanceTick().ready).toBe(true);

    // Both peers advance tick 2 and receive IDENTICAL commands sorted by (playerId, index)
    const r0 = s0.tryAdvanceTick();
    const r1 = s1.tryAdvanceTick();
    expect(r0.ready).toBe(true);
    expect(r1.ready).toBe(true);
    expect(r0.tick).toBe(2);
    expect(r1.tick).toBe(2);
    expect(r0.commands).toEqual([
      { type: 'MOVE_OPERATIVES', playerId: 0, tick: 2 },
      { type: 'LAUNCH_DAEMON', playerId: 0, tick: 2 },
      { type: 'TRAIN_OPERATIVE', playerId: 1, tick: 2 },
    ]);
    expect(r1.commands).toEqual(r0.commands);

    s0.dispose();
    s1.dispose();
    await Promise.all([t0!.disconnect(), t1!.disconnect()]);
  });

  it('cross-checks state hashes every hashIntervalTicks and invokes onDesync immediately on mismatch', async () => {
    const slots = [
      { playerId: 0, teamId: 0 },
      { playerId: 1, teamId: 1 },
    ];
    const [t0, t1] = LocalLoopbackTransport.createPeerMesh<LockstepCommand>(slots, {
      echoSelf: false,
    });
    await Promise.all([t0!.connect(), t1!.connect()]);

    const desyncs0: Array<{ tick: number; localHash: number; remoteHash: number; remotePlayerId: number }> = [];
    const desyncs1: Array<{ tick: number; localHash: number; remoteHash: number; remotePlayerId: number }> = [];

    const s0 = new LockstepSession<LockstepCommand>(t0!, {
      localPlayerId: 0,
      playerIds: [0, 1],
      hashIntervalTicks: 20,
      onDesync: (tick, localHash, remoteHash, remotePlayerId) =>
        desyncs0.push({ tick, localHash, remoteHash, remotePlayerId }),
    });
    const s1 = new LockstepSession<LockstepCommand>(t1!, {
      localPlayerId: 1,
      playerIds: [0, 1],
      hashIntervalTicks: 20,
      onDesync: (tick, localHash, remoteHash, remotePlayerId) =>
        desyncs1.push({ tick, localHash, remoteHash, remotePlayerId }),
    });

    // Non-interval tick is ignored
    expect(s0.reportLocalStateHash(19, 0x11111111)).toBe(false);

    // Matching hashes at tick 20 -> no desync
    expect(s0.reportLocalStateHash(20, 0xabcdef01)).toBe(true);
    expect(s1.reportLocalStateHash(20, 0xabcdef01)).toBe(true);
    expect(desyncs0).toHaveLength(0);
    expect(desyncs1).toHaveLength(0);

    // Mismatched hashes at tick 40 -> immediate onDesync on both peers
    expect(s0.reportLocalStateHash(40, 0x12345678)).toBe(true);
    expect(s1.reportLocalStateHash(40, 0x87654321)).toBe(true);

    expect(desyncs0).toEqual([
      { tick: 40, localHash: 0x12345678, remoteHash: 0x87654321, remotePlayerId: 1 },
    ]);
    expect(desyncs1).toEqual([
      { tick: 40, localHash: 0x87654321, remoteHash: 0x12345678, remotePlayerId: 0 },
    ]);

    s0.dispose();
    s1.dispose();
    await Promise.all([t0!.disconnect(), t1!.disconnect()]);
  });

  it('validates playerIds bounds, rejects far-future frames, and preserves pending commands if sendCommands throws', async () => {
    const slots = [
      { playerId: 0, teamId: 0 },
      { playerId: 1, teamId: 1 },
    ];
    const [t0, t1] = LocalLoopbackTransport.createPeerMesh<LockstepCommand>(slots, {
      echoSelf: false,
    });
    await Promise.all([t0!.connect(), t1!.connect()]);

    // Out-of-range playerId rejected
    expect(
      () =>
        new LockstepSession(t0!, {
          localPlayerId: 0,
          playerIds: [0, 5],
        })
    ).toThrow(RangeError);

    const desyncs: number[] = [];
    const s0 = new LockstepSession<LockstepCommand>(t0!, {
      localPlayerId: 0,
      playerIds: [0, 1],
      inputDelayTicks: 2,
      hashIntervalTicks: 20,
      onDesync: (tick) => desyncs.push(tick),
    });

    // Far-future command frame AND far-future state-hash frame beyond MAX_LOCKSTEP_FUTURE_TICKS are dropped
    const farFutureTick = 80; // > 0 + 2 + 60 = 62
    expect(farFutureTick).toBeGreaterThan(2 + MAX_LOCKSTEP_FUTURE_TICKS);
    t1!.sendCommands(farFutureTick, [{ type: 'MOVE_OPERATIVES', playerId: 1 }]);
    t1!.sendStateHash(farFutureTick, 0xbadc0de);

    // If transport.sendCommands throws in flushLocalTurn, pendingLocalCommands & sentLocalTicks are preserved
    s0.queueLocalCommand({ type: 'MOVE_OPERATIVES', playerId: 0 });
    const origSend = t0!.sendCommands.bind(t0!);
    let failOnce = true;
    t0!.sendCommands = (tick, cmds) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('Transient send failure');
      }
      origSend(tick, cmds);
    };

    expect(() => s0.flushLocalTurn()).toThrow(/Transient send failure/i);

    // Retry succeeds and sends the preserved command for tick 2
    const receivedByPeer1: CommandFrame<LockstepCommand>[] = [];
    t1!.onCommands((f) => receivedByPeer1.push(f));

    expect(s0.flushLocalTurn()).toBe(2);
    expect(receivedByPeer1).toHaveLength(1);
    expect(receivedByPeer1[0]?.commands).toEqual([
      { type: 'MOVE_OPERATIVES', playerId: 0, tick: 2 },
    ]);

    // Verify far-future frames were genuinely dropped:
    // 1) Reporting a different local hash for farFutureTick does NOT trigger onDesync
    //    because t1's far-future state hash was dropped.
    expect(s0.reportLocalStateHash(farFutureTick, 0x11111111)).toBe(true);
    expect(desyncs).toHaveLength(0);

    // 2) Advancing all the way to farFutureTick stalls at farFutureTick with missingPlayerIds: [1]
    //    because t1's far-future command frame was dropped.
    for (let t = 0; t < farFutureTick; t++) {
      if (t >= 2) {
        t1!.sendCommands(t, []);
      }
      const res = s0.tryAdvanceTick();
      expect(res.ready).toBe(true);
    }
    const atFarFuture = s0.tryAdvanceTick();
    expect(atFarFuture.ready).toBe(false);
    expect(atFarFuture.tick).toBe(farFutureTick);
    expect(atFarFuture.missingPlayerIds).toEqual([1]);

    s0.dispose();
    await Promise.all([t0!.disconnect(), t1!.disconnect()]);
  });
});
