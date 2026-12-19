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

## 5. Lessons Learned (Appended Across Review Loops)
- *(Initial baseline — append generalizable findings discovered during CP-1..CP-4 reviews here.)*
