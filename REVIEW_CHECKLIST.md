# ZERO DAY BREACH — Pre-Commit Review Checklist & Architectural Invariants

Every checkpoint commit must pass automated tests, an independent subagent review, and an external read-only Claude Code review against these locked invariants.

## 1. Deterministic Simulation (`packages/sim`)
- **100% Integer / Fixed-Point State**: Zero `Math.random()`, zero floating-point math (`Math.sin`, `Math.cos`, `Math.sqrt`, `Math.hypot`, float division in state updates) anywhere inside `packages/sim/src/`.
- **Fixed Scale**: All world coordinates, velocities, distances, and timers use integer fixed-point (`SCALE = 1000` where fractional precision is needed) or integer ticks (`20 Hz`, `50 ms/tick`).
- **Deterministic PRNG & Ordering**: All randomness flows exclusively through the seeded `Mulberry32` PRNG stored on `SimState.rngState`. Entity iteration, target tie-breaking, and A* open-set tie-breaking must be strictly deterministic (sorted by integer ID / tile index).
- **Bit-Exact Replay & Hash**: `computeStateHash(state)` (FNV-1a 32-bit) must produce identical hashes across independent runs given identical `MatchConfig`, seed, and `GameCommand` log (verified over 10,000+ ticks).
- **Decoupled Sim**: `packages/sim` must have zero browser, DOM, WebGL, or Node-only runtime dependencies (except CLI runner under `src/qa/`).

## 2. Networking & Transport Policy (`packages/net-protocol` & signaling)
- **Strictly Zero Server Gameplay Relay**: No TURN servers, no WebSocket/HTTP gameplay relay.
- **Pure STUN-Only WebRTC**: ICE config must strictly contain `stun:stun.cloudflare.com:3478` (no `turn:` or `turns:` URLs).
- **Local-First Cascade**: Transport selection enforces `Local LAN -> Bluetooth LE (2P) -> Cloudflare Free STUN WebRTC`, with clear strict-NAT diagnostic fallback if STUN fails within 8s.
- **Lockstep Extensibility**: Commands and state use indexed `playerId` and `teamId` slots (1v1, 2P Co-op, and 4P 2v2/FFA ready).

## 3. 3D Rendering & Mobile Performance (`apps/client`)
- **Draw Call Budget**: `< 40` draw calls per frame using `THREE.InstancedMesh` batching for buildings, operatives, daemons, projectiles, rain, and billboards.
- **Bundle Budget**: Production PWA bundle `< 1.5 MB` gzipped.
- **Half-Res Selective Bloom**: `antialias: false` on bloom tiers; clamped `devicePixelRatio` (`<= 2.0` Ultra, `1.5` High, `1.25` Medium, `1.0` Low).
- **Throttled HUD (~10 Hz)**: Minimal GPU-composited HTML HUD (`contain: layout style paint`), state-diffed and throttled to ~10 Hz so mobile WebViews suffer zero DOM-induced frame drops.
- **4-Tier Auto-Adaptive Scaler**: Smoothly steps between `ULTRA`, `HIGH`, `MEDIUM`, and `LOW` based on rolling frame timing.

## 4. Cross-Platform & Tooling Safety
- **Windows & Linux Path Safety**: No hardcoded POSIX-only paths or shell assumptions (`&&` chaining fails in Windows PowerShell 5.1). Use `path.join` / forward slashes in imports and Node scripts.
- **Clean TypeScript**: Strict mode enabled (`strict: true`, `noUncheckedIndexedAccess: true` or safe bounds checking), zero `any` leaks in public contracts, zero unhandled promise rejections.
- **No Unintended Side Effects**: No hidden timers, memory leaks, or undisposed Three.js geometries/materials/render targets on match restart.

## 5. Lessons Learned (Phase 1 Dual Review)
- **Immutable Heap Entries in A\***: Never key a binary min-heap on mutable external `fScore`/`hScore` arrays; store immutable `(tileIdx, f, h)` snapshots in parallel arrays so relaxing an open node cannot corrupt heap ordering.
- **Fixed-Point Sentinel Bounds**: On a 64×40 `SCALE=1000` grid, `distSqFixed` reaches `5.696e9` (> `0x7fffffff`); always use `Number.MAX_SAFE_INTEGER` for squared-distance sentinels.
- **Strict Lockstep Command & Replay Validation**: Validate enum membership (`Object.prototype.hasOwnProperty`), finite integer bounds, `operativeIds.length <= MAX_OPERATIVES_PER_TEAM` (with deduplication before A\*), and `MAX_REPLAY_TICKS` caps in both `applyCommand`/`decodeReplay` and `verifyReplay` to prevent `NaN` CPU exploits and A\*/replay CPU DoS.
- **Complete State-Hash & Frame-Ownership Coverage**: Hash all gameplay-relevant fields (including velocity, path progress, stealth timers, daemon endpoints, sniffer zones, and stats) in `computeStateHash`, and enforce `cmd.playerId === frame.playerId` + valid `{ playerId, teamId }` slot membership on transport frames.
- **Safe Key Material Persistence**: Probe `localStorage.setItem`/`removeItem` inside `try/catch` for restricted WebViews, and back up corrupt identity payloads before regenerating (propagating backup write errors rather than silently overwriting user keys).
- **Three.js / WebGL2 Mobile Hygiene**: Keep `EffectComposer.setPixelRatio(dpr)` synced with `WebGLRenderer`, let `UnrealBloomPass` handle its own internal half-res scaling (avoid double-halving), dispose all `THREE.InstancedMesh` instances, guard `pagehide` disposal with `if (e.persisted) return` for bfcache, route `pointercancel` separately from tap gestures, scope `aria-live="polite"` to transient toasts only, and ensure `preqa:e2e` always builds fresh `dist/`.

## 6. Lessons Learned (Phase 2 Dual Review)
- **Signaling Origin & Room Lifecycle Security**: Enforce `ALLOWED_ORIGINS` on WebSocket upgrades as well as HTTP endpoints, restrict room creation strictly to `/init` (rejecting unknown codes on `/ws`), and close signaling WebSockets immediately once direct P2P `DataChannel`s open.
- **Per-Peer ICE Lifecycle & Clean Disconnects**: Track per-peer ICE/NAT timeouts and clean up peer slots on `peer-left`, immediately notify/disconnect peers on local errors, enforce a lockstep barrier stall timeout (~10s), and surface post-connect peer-loss UI cleanly.
- **Bounded Telemetry & Rate-Limit Feedback**: Bound remote state-hash maps to a sliding tick window (e.g. `[tick - 200, tick + 62]`) to prevent unbounded memory growth, and check send/rate-limit return values before flipping local lobby state (`READY` / `START`).
- **Real Standards-Compliant QR & Multi-Tab Lockstep E2E**: Use a true ISO/IEC 18004 QR encoder with a 4-module quiet zone (never decorative hash grids), and verify live 2-tab WebRTC E2E matches by asserting identical Host == Guest checkpoint state hashes (ticks 20/40/60) plus mid-match disconnect recovery.

## 7. Lessons Learned (Phase 3 Dual Review)
- **Verify Mobile Dependencies & CI Flags**: Verify Capacitor plugin existence and major-version compatibility on npm (`npm install --dry-run`) before committing; pass `--module esnext` alongside `--moduleResolution bundler` in standalone `tsc` CI checks, and declare explicit least-privilege `permissions: { contents: read }` in GitHub Actions workflows.
- **Native Bridge & WebView Safety**: Avoid `cleartext: true` / `allowMixedContent: true` in `capacitor.config.ts`, set `neverForLocation` on Android 12+ `BLUETOOTH_SCAN` with `maxSdkVersion: 30` on `ACCESS_FINE_LOCATION`, never hardcode fallback LAN IP addresses in QR previews, and always clean up attempt-local handles on cancelled connects (`try/finally`).
