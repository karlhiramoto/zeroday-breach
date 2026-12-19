/**
 * InstancedMesh-Batched Dynamic Unit & VFX Renderer for ZERO DAY BREACH.
 *
 * Batches all dynamic entities into <= 10 draw calls total:
 * - 4 distinct articulated 3D Operative silhouettes (NETRUNNER, ENFORCER, RIGGER, GHOST)
 *   + dedicated translucent optical-cloak batch for cloaked GHOST operatives
 * - Daemon packet swarms streaming along fiber conduits
 * - Laser / plasma tracers spawned from SimEvent stream
 * - Expanding 3D EMP / Hijack / Packet Sniffer / Isolate shockwave rings
 * - Diagonal neon rain streaks (count scales with quality tier)
 * - Single-draw-call 3D billboard health & firewall/shield bars for all operatives + nodes
 */

import * as THREE from 'three';
import {
  DaemonType,
  Operative,
  OperativeType,
  SCALE,
  SimEvent,
  SimState,
} from '@zdb/sim';
import {
  CyberSharedUniforms,
  createHealthBarMaterial,
  createShockwaveMaterial,
  getTeamColor,
  simToWorld,
} from './CyberShader.js';

const MAX_OPS_PER_CLASS = 32;
const MAX_DAEMONS = 64;
const MAX_TRACERS = 64;
const MAX_SHOCKWAVES = 16;
const MAX_RAIN = 260;
const MAX_HEALTH_BARS = 96;
const MAX_SELECTION_RINGS = 24;

interface ActiveTracer {
  fromX: number;
  fromZ: number;
  toX: number;
  toZ: number;
  color: THREE.Color;
  heavy: boolean;
  age: number;
  duration: number;
}

interface ActiveShockwave {
  x: number;
  z: number;
  maxRadius: number;
  color: THREE.Color;
  age: number;
  duration: number;
}

interface RainDrop {
  x: number;
  y: number;
  z: number;
  speed: number;
  len: number;
}

const DAEMON_COLORS: Record<DaemonType, THREE.Color> = {
  DDOS: new THREE.Color(0xff4d2a),
  TROJAN: new THREE.Color(0xc84bff),
  RANSOMWARE: new THREE.Color(0xffd000),
  PATCHER: new THREE.Color(0x00ff9d),
};

const TEMP_OBJ = new THREE.Object3D();
const TEMP_VEC = new THREE.Vector3();
const TEMP_COL = new THREE.Color();

export class UnitRenderer {
  public readonly group = new THREE.Group();
  private gridWidth: number;
  private gridHeight: number;
  private readonly disposables: Array<{ dispose(): void }> = [];

  // Operative class InstancedMeshes (5 draw calls max including cloaked ghosts)
  private readonly opMeshes: Record<OperativeType, THREE.InstancedMesh>;
  private readonly cloakedGhostMesh: THREE.InstancedMesh;

  // Daemon packet swarm (1 draw call)
  private readonly daemonMesh: THREE.InstancedMesh;

  // Laser tracers (1 draw call)
  private readonly tracerMesh: THREE.InstancedMesh;
  private readonly tracers: ActiveTracer[] = [];

  // Expanding 3D shockwave rings (1 draw call — also used for tap command markers)
  private readonly shockwaveMesh: THREE.InstancedMesh;
  private readonly shockwaveProgressAttr: THREE.InstancedBufferAttribute;
  private readonly shockwaves: ActiveShockwave[] = [];

  // Pulsing ground rings around selected operatives (1 draw call)
  private readonly selectionRingMesh: THREE.InstancedMesh;
  private readonly selectedOpIds = new Set<number>();

  // Diagonal neon rain streaks (1 draw call)
  private readonly rainMesh: THREE.InstancedMesh;
  private readonly rainDrops: RainDrop[] = [];
  private activeRainCount = MAX_RAIN;

  // 3D Billboard health & shield bars (1 draw call)
  private readonly healthBarMesh: THREE.Mesh;
  private readonly hbOffsetAttr: THREE.InstancedBufferAttribute;
  private readonly hbSizeAttr: THREE.InstancedBufferAttribute;
  private readonly hbHpAttr: THREE.InstancedBufferAttribute;
  private readonly hbShieldAttr: THREE.InstancedBufferAttribute;
  private readonly hbColorAttr: THREE.InstancedBufferAttribute;

  constructor(
    gridWidth: number,
    gridHeight: number,
    shared: CyberSharedUniforms
  ) {
    this.gridWidth = gridWidth;
    this.gridHeight = gridHeight;
    this.group.name = 'UnitRenderer';

    // 1. Distinct articulated 3D operative silhouettes
    const opMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      metalness: 0.45,
      roughness: 0.35,
      emissive: 0x0d1522,
    });
    const cloakMat = new THREE.MeshStandardMaterial({
      color: 0x80f8ff,
      vertexColors: true,
      metalness: 0.2,
      roughness: 0.2,
      transparent: true,
      opacity: 0.32,
      depthWrite: false,
    });
    this.disposables.push(opMat, cloakMat);

    const netrunnerGeom = buildOperativeSilhouette('NETRUNNER');
    const enforcerGeom = buildOperativeSilhouette('ENFORCER');
    const riggerGeom = buildOperativeSilhouette('RIGGER');
    const ghostGeom = buildOperativeSilhouette('GHOST');
    this.disposables.push(netrunnerGeom, enforcerGeom, riggerGeom, ghostGeom);

    this.opMeshes = {
      NETRUNNER: this.createInstanced(netrunnerGeom, opMat, MAX_OPS_PER_CLASS),
      ENFORCER: this.createInstanced(enforcerGeom, opMat, MAX_OPS_PER_CLASS),
      RIGGER: this.createInstanced(riggerGeom, opMat, MAX_OPS_PER_CLASS),
      GHOST: this.createInstanced(ghostGeom, opMat, MAX_OPS_PER_CLASS),
    };
    this.cloakedGhostMesh = this.createInstanced(ghostGeom, cloakMat, MAX_OPS_PER_CLASS);

    // 2. Daemon packet swarms
    const daemonGeom = new THREE.OctahedronGeometry(0.32, 0);
    const daemonMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.daemonMesh = this.createInstanced(daemonGeom, daemonMat, MAX_DAEMONS);
    this.disposables.push(daemonGeom, daemonMat);

    // 3. Laser / plasma tracers
    const tracerGeom = new THREE.BoxGeometry(0.11, 0.11, 1.0);
    const tracerMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.95,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.tracerMesh = this.createInstanced(tracerGeom, tracerMat, MAX_TRACERS);
    this.disposables.push(tracerGeom, tracerMat);

    // 4. Expanding 3D Shockwave rings
    const shockGeom = new THREE.PlaneGeometry(2, 2);
    shockGeom.rotateX(-Math.PI / 2);
    const shockProgressArr = new Float32Array(MAX_SHOCKWAVES);
    this.shockwaveProgressAttr = new THREE.InstancedBufferAttribute(shockProgressArr, 1);
    shockGeom.setAttribute('aProgress', this.shockwaveProgressAttr);
    const shockMat = createShockwaveMaterial(shared);
    this.shockwaveMesh = this.createInstanced(shockGeom, shockMat, MAX_SHOCKWAVES);
    this.disposables.push(shockGeom, shockMat);

    // 4b. Pulsing Cyan selection rings under selected Operatives (1 draw call)
    const selRingGeom = new THREE.RingGeometry(0.62, 0.86, 20);
    selRingGeom.rotateX(-Math.PI / 2);
    const selRingMat = new THREE.MeshBasicMaterial({
      color: 0x00f0ff,
      transparent: true,
      opacity: 0.88,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.selectionRingMesh = this.createInstanced(
      selRingGeom,
      selRingMat,
      MAX_SELECTION_RINGS,
      false
    );
    this.disposables.push(selRingGeom, selRingMat);

    // 5. Diagonal neon rain streaks
    const rainGeom = new THREE.BoxGeometry(0.035, 1.15, 0.035);
    const rainMat = new THREE.MeshBasicMaterial({
      color: 0x55d8ff,
      transparent: true,
      opacity: 0.28,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.rainMesh = this.createInstanced(rainGeom, rainMat, MAX_RAIN, false);
    this.disposables.push(rainGeom, rainMat);
    this.initRain();

    // 6. 3D Billboard Health & Firewall/Shield Bars (InstancedBufferGeometry, 1 draw call)
    const baseQuad = new THREE.PlaneGeometry(1, 1);
    const instBarGeom = new THREE.InstancedBufferGeometry();
    instBarGeom.index = baseQuad.index;
    instBarGeom.attributes.position = baseQuad.attributes.position;
    instBarGeom.attributes.uv = baseQuad.attributes.uv;
    baseQuad.dispose();

    this.hbOffsetAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_HEALTH_BARS * 3),
      3
    );
    this.hbSizeAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_HEALTH_BARS * 2),
      2
    );
    this.hbHpAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_HEALTH_BARS),
      1
    );
    this.hbShieldAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_HEALTH_BARS),
      1
    );
    this.hbColorAttr = new THREE.InstancedBufferAttribute(
      new Float32Array(MAX_HEALTH_BARS * 3),
      3
    );

    instBarGeom.setAttribute('aOffset', this.hbOffsetAttr);
    instBarGeom.setAttribute('aBarSize', this.hbSizeAttr);
    instBarGeom.setAttribute('aHpRatio', this.hbHpAttr);
    instBarGeom.setAttribute('aShieldRatio', this.hbShieldAttr);
    instBarGeom.setAttribute('aTeamColor', this.hbColorAttr);
    instBarGeom.instanceCount = 0;

    const hbMat = createHealthBarMaterial();
    this.healthBarMesh = new THREE.Mesh(instBarGeom, hbMat);
    this.healthBarMesh.frustumCulled = false;
    this.group.add(this.healthBarMesh);
    this.disposables.push(instBarGeom, hbMat);
  }

  private createInstanced(
    geom: THREE.BufferGeometry,
    mat: THREE.Material,
    maxCount: number,
    withInstanceColor = true
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geom, mat, maxCount);
    if (withInstanceColor) {
      mesh.setColorAt(0, TEMP_COL.setHex(0xffffff));
    }
    mesh.count = 0;
    mesh.frustumCulled = false;
    this.group.add(mesh);
    this.disposables.push(mesh);
    return mesh;
  }

  private initRain(): void {
    this.rainDrops.length = 0;
    for (let i = 0; i < MAX_RAIN; i++) {
      // Deterministic visual distribution using golden-ratio hash
      const rx = ((i * 0.6180339887) % 1) - 0.5;
      const rz = ((i * 0.3819660113 + 0.17) % 1) - 0.5;
      const ry = ((i * 0.7548776662) % 1) * 18;
      this.rainDrops.push({
        x: rx * (this.gridWidth + 8),
        y: ry,
        z: rz * (this.gridHeight + 8),
        speed: 19 + (i % 7) * 2.1,
        len: 0.75 + (i % 5) * 0.18,
      });
    }
  }

  public setRainDensity(count: number): void {
    this.activeRainCount = Math.max(0, Math.min(MAX_RAIN, Math.floor(count)));
  }

  public setGridDimensions(gridWidth: number, gridHeight: number): void {
    this.gridWidth = gridWidth;
    this.gridHeight = gridHeight;
  }

  /** Clear transient match VFX (tracers & shockwaves) on arena reload or match restart. */
  public clearTransientVfx(): void {
    this.tracers.length = 0;
    this.shockwaves.length = 0;
    this.selectedOpIds.clear();
    this.tracerMesh.count = 0;
    this.shockwaveMesh.count = 0;
    this.selectionRingMesh.count = 0;
  }

  public setSelectedOperativeIds(ids: readonly number[]): void {
    this.selectedOpIds.clear();
    for (let i = 0; i < ids.length; i++) {
      this.selectedOpIds.add(ids[i]);
    }
  }

  /** Spawn an expanding 3D ring marker where the player taps Move / Attack / Ability. */
  public spawnCommandMarker(
    simX: number,
    simY: number,
    kind: 'MOVE' | 'ATTACK' | 'ABILITY'
  ): void {
    const worldX = simX / SCALE - this.gridWidth * 0.5;
    const worldZ = simY / SCALE - this.gridHeight * 0.5;
    const hex =
      kind === 'ATTACK' ? 0xff2a85 : kind === 'ABILITY' ? 0xffb800 : 0x00f0ff;
    const radius = kind === 'ABILITY' ? 2.8 : kind === 'ATTACK' ? 2.1 : 1.75;
    this.spawnShockwave(worldX, worldZ, radius, hex, 0.55);
  }

  /** Spawn transient VFX from simulation events (tracers, EMP/Hijack/Sniffer shockwaves). */
  public ingestEvents(events: readonly SimEvent[]): void {
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      if (ev.type === 'LASER_SHOT') {
        if (this.tracers.length < MAX_TRACERS) {
          this.tracers.push({
            fromX: ev.fromX / SCALE - this.gridWidth * 0.5,
            fromZ: ev.fromY / SCALE - this.gridHeight * 0.5,
            toX: ev.toX / SCALE - this.gridWidth * 0.5,
            toZ: ev.toY / SCALE - this.gridHeight * 0.5,
            color: getTeamColor(ev.teamId).clone(),
            heavy: ev.heavy,
            age: 0,
            duration: ev.heavy ? 0.22 : 0.14,
          });
        }
      } else if (ev.type === 'ABILITY_CAST') {
        const colHex =
          ev.ability === 'EMP_OVERLOAD'
            ? 0x00f0ff
            : ev.ability === 'ZERO_DAY_HIJACK'
              ? 0xff2a85
              : ev.ability === 'PACKET_SNIFFER'
                ? 0x00ff9d
                : 0xffd000;
        this.spawnShockwave(
          ev.x / SCALE - this.gridWidth * 0.5,
          ev.y / SCALE - this.gridHeight * 0.5,
          Math.max(3.5, ev.radius / SCALE),
          colHex,
          0.9
        );
      } else if (ev.type === 'TURRET_HIJACKED' || ev.type === 'NODE_CAPTURED') {
        const col =
          ev.type === 'TURRET_HIJACKED'
            ? getTeamColor(ev.newTeamId).getHex()
            : getTeamColor(ev.newTeamId).getHex();
        this.spawnShockwave(
          ev.x / SCALE - this.gridWidth * 0.5,
          ev.y / SCALE - this.gridHeight * 0.5,
          4.2,
          col,
          0.75
        );
      } else if (ev.type === 'MELTDOWN_START') {
        this.spawnShockwave(0, 0, 34, 0xff2a14, 1.6);
      }
    }
  }

  private spawnShockwave(
    x: number,
    z: number,
    maxRadius: number,
    hexColor: number,
    duration: number
  ): void {
    if (this.shockwaves.length >= MAX_SHOCKWAVES) {
      this.shockwaves.shift();
    }
    this.shockwaves.push({
      x,
      z,
      maxRadius,
      color: new THREE.Color(hexColor),
      age: 0,
      duration,
    });
  }

  /**
   * Update all dynamic instanced meshes with smooth 60-120 FPS interpolation over 20 Hz ticks.
   */
  public update(
    prevState: SimState | null,
    currState: SimState,
    alpha: number,
    dtSec: number,
    elapsedSec: number
  ): void {
    const t = Math.max(0, Math.min(1, alpha));

    // Build quick lookup of previous operative positions for smooth interpolation
    const prevOpMap = new Map<number, Operative>();
    if (prevState) {
      for (let i = 0; i < prevState.operatives.length; i++) {
        const op = prevState.operatives[i];
        prevOpMap.set(op.id, op);
      }
    }

    const classCounts: Record<OperativeType, number> = {
      NETRUNNER: 0,
      ENFORCER: 0,
      RIGGER: 0,
      GHOST: 0,
    };
    let cloakedCount = 0;
    let hbIdx = 0;
    let selRingIdx = 0;
    const ringPulse = 1 + Math.sin(elapsedSec * 6.0) * 0.12;

    // 1. Update Operatives + their billboard health bars
    for (let i = 0; i < currState.operatives.length; i++) {
      const op = currState.operatives[i];
      if (op.hp <= 0) continue;

      const prev = prevOpMap.get(op.id);
      const fx = prev ? prev.x + (op.x - prev.x) * t : op.x;
      const fy = prev ? prev.y + (op.y - prev.y) * t : op.y;

      simToWorld(fx, fy, this.gridWidth, this.gridHeight, TEMP_VEC, 0);

      const isMoving = op.vx !== 0 || op.vy !== 0;
      const bob = isMoving ? Math.abs(Math.sin(elapsedSec * 12.0 + op.id)) * 0.14 : 0;
      const yaw = Math.atan2(op.facingX, op.facingY);

      TEMP_OBJ.position.set(TEMP_VEC.x, bob, TEMP_VEC.z);
      TEMP_OBJ.rotation.set(0, yaw, 0);
      TEMP_OBJ.scale.set(1, 1, 1);
      TEMP_OBJ.updateMatrix();

      const teamCol = getTeamColor(op.teamId);
      TEMP_COL.copy(teamCol);
      if (op.stunTicks > 0) {
        TEMP_COL.setHex(0x88f4ff);
      }

      const isCloakedGhost =
        op.type === 'GHOST' && op.cloaked && op.cloakRevealTicks === 0;
      if (isCloakedGhost) {
        if (cloakedCount < MAX_OPS_PER_CLASS) {
          this.cloakedGhostMesh.setMatrixAt(cloakedCount, TEMP_OBJ.matrix);
          this.cloakedGhostMesh.setColorAt(cloakedCount, TEMP_COL);
          cloakedCount++;
        }
      } else {
        const idx = classCounts[op.type];
        if (idx < MAX_OPS_PER_CLASS) {
          const mesh = this.opMeshes[op.type];
          mesh.setMatrixAt(idx, TEMP_OBJ.matrix);
          mesh.setColorAt(idx, TEMP_COL);
          classCounts[op.type] = idx + 1;
        }
      }

      // Billboard health bar above operative
      if (hbIdx < MAX_HEALTH_BARS) {
        this.writeHealthBar(
          hbIdx++,
          TEMP_VEC.x,
          1.75 + bob,
          TEMP_VEC.z,
          1.05,
          0.16,
          op.hp / Math.max(1, op.maxHp),
          0,
          teamCol
        );
      }

      // Pulsing selection ring under selected operatives
      if (
        this.selectedOpIds.has(op.id) &&
        selRingIdx < MAX_SELECTION_RINGS
      ) {
        TEMP_OBJ.position.set(TEMP_VEC.x, 0.14, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, elapsedSec * 1.5, 0);
        TEMP_OBJ.scale.set(ringPulse, 1, ringPulse);
        TEMP_OBJ.updateMatrix();
        this.selectionRingMesh.setMatrixAt(selRingIdx++, TEMP_OBJ.matrix);
      }
    }

    this.selectionRingMesh.count = selRingIdx;
    if (selRingIdx > 0) {
      this.selectionRingMesh.instanceMatrix.needsUpdate = true;
    }

    (Object.keys(this.opMeshes) as OperativeType[]).forEach((type) => {
      const mesh = this.opMeshes[type];
      mesh.count = classCounts[type];
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    });
    this.cloakedGhostMesh.count = cloakedCount;
    this.cloakedGhostMesh.instanceMatrix.needsUpdate = true;
    if (this.cloakedGhostMesh.instanceColor) {
      this.cloakedGhostMesh.instanceColor.needsUpdate = true;
    }

    // 2. Append Node health + firewall billboard bars (skip invincible AIRGAP_VAULT)
    for (let i = 0; i < currState.nodes.length && hbIdx < MAX_HEALTH_BARS; i++) {
      const node = currState.nodes[i];
      if (node.type === 'AIRGAP_VAULT' || node.hp <= 0) continue;
      simToWorld(node.x, node.y, this.gridWidth, this.gridHeight, TEMP_VEC, 0);
      const barY = node.type === 'ROOT_CORE' ? 4.8 : node.type === 'SERVER' ? 3.5 : 2.3;
      const barW = node.type === 'ROOT_CORE' ? 2.6 : 1.7;
      this.writeHealthBar(
        hbIdx++,
        TEMP_VEC.x,
        barY,
        TEMP_VEC.z,
        barW,
        0.26,
        node.hp / Math.max(1, node.maxHp),
        node.maxFirewall > 0 ? node.firewall / node.maxFirewall : 0,
        getTeamColor(node.teamId)
      );
    }

    const hbGeom = this.healthBarMesh.geometry as THREE.InstancedBufferGeometry;
    hbGeom.instanceCount = hbIdx;
    this.hbOffsetAttr.needsUpdate = true;
    this.hbSizeAttr.needsUpdate = true;
    this.hbHpAttr.needsUpdate = true;
    this.hbShieldAttr.needsUpdate = true;
    this.hbColorAttr.needsUpdate = true;

    // 3. Update Daemon Packet Swarms
    let dCount = 0;
    for (let i = 0; i < currState.daemons.length && dCount < MAX_DAEMONS; i++) {
      const d = currState.daemons[i];
      simToWorld(d.x, d.y, this.gridWidth, this.gridHeight, TEMP_VEC, 0.45);
      const orbit = Math.sin(elapsedSec * 8.0 + d.id) * 0.16;
      TEMP_OBJ.position.set(TEMP_VEC.x + orbit, 0.55 + Math.abs(orbit), TEMP_VEC.z - orbit);
      TEMP_OBJ.rotation.set(elapsedSec * 4.0, elapsedSec * 5.0 + d.id, 0);
      const s = d.trappedTicks > 0 ? 0.7 : 1.05;
      TEMP_OBJ.scale.set(s, s, s);
      TEMP_OBJ.updateMatrix();
      this.daemonMesh.setMatrixAt(dCount, TEMP_OBJ.matrix);
      this.daemonMesh.setColorAt(dCount, DAEMON_COLORS[d.type] ?? getTeamColor(d.teamId));
      dCount++;
    }
    this.daemonMesh.count = dCount;
    this.daemonMesh.instanceMatrix.needsUpdate = true;
    if (this.daemonMesh.instanceColor) this.daemonMesh.instanceColor.needsUpdate = true;

    // 4. Update Laser Tracers
    let trIdx = 0;
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const tr = this.tracers[i];
      tr.age += dtSec;
      if (tr.age >= tr.duration) {
        this.tracers.splice(i, 1);
        continue;
      }
      const dx = tr.toX - tr.fromX;
      const dz = tr.toZ - tr.fromZ;
      const dist = Math.hypot(dx, dz) || 0.1;
      const midX = (tr.fromX + tr.toX) * 0.5;
      const midZ = (tr.fromZ + tr.toZ) * 0.5;
      const yaw = Math.atan2(dx, dz);
      const fade = 1 - tr.age / tr.duration;
      const thickness = (tr.heavy ? 1.8 : 1.0) * fade;

      TEMP_OBJ.position.set(midX, 0.95, midZ);
      TEMP_OBJ.rotation.set(0, yaw, 0);
      TEMP_OBJ.scale.set(thickness, thickness, dist);
      TEMP_OBJ.updateMatrix();
      this.tracerMesh.setMatrixAt(trIdx, TEMP_OBJ.matrix);
      this.tracerMesh.setColorAt(trIdx, tr.color);
      trIdx++;
    }
    this.tracerMesh.count = trIdx;
    this.tracerMesh.instanceMatrix.needsUpdate = true;
    if (this.tracerMesh.instanceColor) this.tracerMesh.instanceColor.needsUpdate = true;

    // 5. Update Expanding 3D Shockwave Rings
    let swIdx = 0;
    for (let i = this.shockwaves.length - 1; i >= 0; i--) {
      const sw = this.shockwaves[i];
      sw.age += dtSec;
      if (sw.age >= sw.duration) {
        this.shockwaves.splice(i, 1);
        continue;
      }
      const progress = sw.age / sw.duration;
      TEMP_OBJ.position.set(sw.x, 0.22, sw.z);
      TEMP_OBJ.rotation.set(0, 0, 0);
      TEMP_OBJ.scale.set(sw.maxRadius, 1, sw.maxRadius);
      TEMP_OBJ.updateMatrix();
      this.shockwaveMesh.setMatrixAt(swIdx, TEMP_OBJ.matrix);
      this.shockwaveMesh.setColorAt(swIdx, sw.color);
      this.shockwaveProgressAttr.setX(swIdx, progress);
      swIdx++;
    }
    this.shockwaveMesh.count = swIdx;
    this.shockwaveMesh.instanceMatrix.needsUpdate = true;
    this.shockwaveProgressAttr.needsUpdate = true;
    if (this.shockwaveMesh.instanceColor) {
      this.shockwaveMesh.instanceColor.needsUpdate = true;
    }

    // 6. Update Diagonal Neon Rain Streaks
    const rainSpan = this.gridWidth + 8;
    for (let i = 0; i < this.activeRainCount; i++) {
      const drop = this.rainDrops[i];
      drop.y -= drop.speed * dtSec;
      drop.x -= 2.4 * dtSec;
      if (drop.y < 0.2) {
        drop.y = 18.0;
        drop.x = ((((drop.x + rainSpan * 0.5) % rainSpan) + rainSpan) % rainSpan) - rainSpan * 0.5;
      }
      TEMP_OBJ.position.set(drop.x, drop.y, drop.z);
      TEMP_OBJ.rotation.set(0, 0, -0.14);
      TEMP_OBJ.scale.set(1, drop.len, 1);
      TEMP_OBJ.updateMatrix();
      this.rainMesh.setMatrixAt(i, TEMP_OBJ.matrix);
    }
    this.rainMesh.count = this.activeRainCount;
    if (this.activeRainCount > 0) {
      this.rainMesh.instanceMatrix.needsUpdate = true;
    }
  }

  private writeHealthBar(
    idx: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    hpRatio: number,
    shieldRatio: number,
    color: THREE.Color
  ): void {
    this.hbOffsetAttr.setXYZ(idx, x, y, z);
    this.hbSizeAttr.setXY(idx, w, h);
    this.hbHpAttr.setX(idx, Math.max(0, Math.min(1, hpRatio)));
    this.hbShieldAttr.setX(idx, Math.max(0, Math.min(1, shieldRatio)));
    this.hbColorAttr.setXYZ(idx, color.r, color.g, color.b);
  }

  public dispose(): void {
    for (let i = 0; i < this.disposables.length; i++) {
      this.disposables[i].dispose();
    }
    this.disposables.length = 0;
    this.group.clear();
  }
}

/**
 * Procedural articulated 3D Operative silhouette builder with vertex-color shading
 * (dark armor torso/legs multiplied by team trim highlights via instanceColor).
 */
function buildOperativeSilhouette(type: OperativeType): THREE.BufferGeometry {
  interface PartSpec {
    size: [number, number, number];
    pos: [number, number, number];
    shade: number; // 0.25 = dark obsidian armor, 1.0 = bright neon team trim/visor
  }

  let parts: PartSpec[];
  switch (type) {
    case 'ENFORCER':
      // Broad armored tank with heavy pauldrons & plasma rifle
      parts = [
        { size: [0.22, 0.5, 0.24], pos: [-0.17, 0.25, 0], shade: 0.28 }, // left leg
        { size: [0.22, 0.5, 0.24], pos: [0.17, 0.25, 0], shade: 0.28 }, // right leg
        { size: [0.68, 0.62, 0.42], pos: [0, 0.78, 0], shade: 0.38 }, // heavy chest
        { size: [0.26, 0.28, 0.34], pos: [-0.44, 0.96, 0], shade: 0.95 }, // left pauldron neon
        { size: [0.26, 0.28, 0.34], pos: [0.44, 0.96, 0], shade: 0.95 }, // right pauldron neon
        { size: [0.34, 0.3, 0.34], pos: [0, 1.24, 0.02], shade: 0.85 }, // armored helm
        { size: [0.16, 0.16, 0.72], pos: [0.38, 0.72, 0.36], shade: 1.0 }, // plasma cannon
      ];
      break;

    case 'NETRUNNER':
      // Sleek hooded cyber-breacher with glowing visor & holographic wrist deck
      parts = [
        { size: [0.14, 0.52, 0.16], pos: [-0.11, 0.26, 0], shade: 0.26 },
        { size: [0.14, 0.52, 0.16], pos: [0.11, 0.26, 0], shade: 0.26 },
        { size: [0.4, 0.56, 0.28], pos: [0, 0.76, 0], shade: 0.34 },
        { size: [0.3, 0.3, 0.32], pos: [0, 1.2, 0], shade: 0.5 }, // hood
        { size: [0.28, 0.09, 0.12], pos: [0, 1.2, 0.14], shade: 1.0 }, // neon visor
        { size: [0.32, 0.05, 0.26], pos: [0.26, 0.82, 0.24], shade: 1.0 }, // holo cyberdeck
      ];
      break;

    case 'RIGGER':
      // Engineer frame with antenna backpack + floating micro-drone
      parts = [
        { size: [0.16, 0.48, 0.18], pos: [-0.13, 0.24, 0], shade: 0.28 },
        { size: [0.16, 0.48, 0.18], pos: [0.13, 0.24, 0], shade: 0.28 },
        { size: [0.48, 0.54, 0.34], pos: [0, 0.72, 0], shade: 0.38 },
        { size: [0.36, 0.44, 0.22], pos: [0, 0.82, -0.24], shade: 0.78 }, // drone pack
        { size: [0.26, 0.26, 0.26], pos: [0, 1.14, 0.02], shade: 0.65 }, // head
        { size: [0.24, 0.12, 0.24], pos: [0.42, 1.48, 0.1], shade: 1.0 }, // hovering micro-drone
      ];
      break;

    case 'GHOST':
      // Razor-thin agile stealth assassin with twin neon blades
      parts = [
        { size: [0.12, 0.54, 0.14], pos: [-0.1, 0.27, 0], shade: 0.32 },
        { size: [0.12, 0.54, 0.14], pos: [0.1, 0.27, 0], shade: 0.32 },
        { size: [0.34, 0.52, 0.22], pos: [0, 0.78, 0.04], shade: 0.45 },
        { size: [0.24, 0.24, 0.26], pos: [0, 1.18, 0.06], shade: 0.9 },
        { size: [0.06, 0.08, 0.65], pos: [-0.26, 0.7, 0.32], shade: 1.0 }, // left blade
        { size: [0.06, 0.08, 0.65], pos: [0.26, 0.7, 0.32], shade: 1.0 }, // right blade
      ];
      break;
  }

  const geoms = parts.map((p) => {
    const raw = new THREE.BoxGeometry(p.size[0], p.size[1], p.size[2]);
    const g = raw.toNonIndexed();
    raw.dispose();
    g.translate(p.pos[0], p.pos[1], p.pos[2]);
    const count = g.getAttribute('position').count;
    const cols = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      cols[i * 3] = p.shade;
      cols[i * 3 + 1] = p.shade;
      cols[i * 3 + 2] = p.shade;
    }
    g.setAttribute('color', new THREE.BufferAttribute(cols, 3));
    return g;
  });

  let totalVerts = 0;
  for (const g of geoms) totalVerts += g.getAttribute('position').count;

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  let offset = 0;

  for (const g of geoms) {
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    const col = g.getAttribute('color');
    positions.set(pos.array as Float32Array, offset * 3);
    normals.set(norm.array as Float32Array, offset * 3);
    colors.set(col.array as Float32Array, offset * 3);
    offset += pos.count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return merged;
}
