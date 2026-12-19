/**
 * Procedural 3D Cyberpunk Arena Builder for ZERO DAY BREACH.
 *
 * Driven directly by SimState / MapPresetDefinition (64x40 tactical grid):
 * - Wet-asphalt neon grid deck with animated rain ripples
 * - Batched beveled obsidian skyline & cover towers (InstancedMesh)
 * - Single-draw-call merged fiber-optic conduit network with dynamic team colors
 * - Server Monoliths & Root Cores with upgrade visual cues (Firewall, IDS, Honeypot, Fab)
 * - Rotating twin-barrel Defense Turrets & Laser Blast Gates
 * - Central glowing Air-Gapped Vault with live Exfiltration Progress Ring
 *
 * Total draw calls: ~14-15 (strictly budgeted for < 40 total frame draw calls).
 */

import * as THREE from 'three';
import {
  MapNode,
  SCALE,
  SimState,
  VAULT_EXFIL_MAX,
  isOperativeVisibleToTeam,
} from '@zdb/sim';
import {
  CyberSharedUniforms,
  createConduitMaterial,
  createCyberStructureMaterial,
  createGroundMaterial,
  createVaultExfilRingMaterial,
  getTeamColor,
  simToWorld,
} from './CyberShader.js';

interface ConduitEdge {
  nodeA: number;
  nodeB: number;
  vertexStart: number;
  vertexCount: number;
}

const TEMP_OBJ = new THREE.Object3D();
const TEMP_VEC = new THREE.Vector3();
const TEMP_COL = new THREE.Color();
const TEMP_COL_B = new THREE.Color();

const MAX_NODES = 24;

export class ArenaBuilder {
  public readonly group = new THREE.Group();
  private readonly gridWidth: number;
  private readonly gridHeight: number;
  private readonly maxNodes: number;
  private readonly disposables: Array<{ dispose(): void }> = [];

  // Dynamic node batches
  private readonly monolithBodies: THREE.InstancedMesh;
  private readonly monolithCores: THREE.InstancedMesh;
  private readonly turretBases: THREE.InstancedMesh;
  private readonly turretHeads: THREE.InstancedMesh;
  private readonly gatePylons: THREE.InstancedMesh;
  private readonly gateBeams: THREE.InstancedMesh;

  // Upgrade visual cue batches
  private readonly firewallRings: THREE.InstancedMesh;
  private readonly idsCones: THREE.InstancedMesh;
  private readonly upgradeBeacons: THREE.InstancedMesh;

  // Central Air-Gapped Vault hero + exfiltration progress ring
  private readonly vaultCore: THREE.Mesh;
  private readonly vaultExfilMat: THREE.ShaderMaterial;
  private readonly vaultExfilRing: THREE.Mesh;

  // Fiber conduits
  private conduitGeom: THREE.BufferGeometry | null = null;
  private conduitEdges: ConduitEdge[] = [];

  // Track turret yaw for smooth rotation
  private readonly turretYaw = new Map<number, number>();

  constructor(state: SimState, shared: CyberSharedUniforms) {
    this.gridWidth = state.gridWidth;
    this.gridHeight = state.gridHeight;
    this.maxNodes = Math.max(MAX_NODES, state.nodes.length);
    this.group.name = `Arena_${state.mapId}`;

    // 1. Wet-asphalt reflective neon grid deck (1 draw call)
    const groundGeom = new THREE.PlaneGeometry(this.gridWidth, this.gridHeight);
    groundGeom.rotateX(-Math.PI / 2);
    const groundMat = createGroundMaterial(shared, this.gridWidth, this.gridHeight);
    const groundMesh = new THREE.Mesh(groundGeom, groundMat);
    groundMesh.position.y = 0;
    groundMesh.receiveShadow = false;
    this.group.add(groundMesh);
    this.disposables.push(groundGeom, groundMat);

    // 2. Obsidian skyline + cover buildings (2 draw calls: bodies + neon trim)
    this.buildBuildings(state, shared);

    // 3. Fiber-optic conduit network (1 draw call)
    this.buildConduits(state, shared);

    // 4. Server Monoliths & Root Cores (2 draw calls)
    const monolithGeom = new THREE.BoxGeometry(1.45, 2.6, 1.45);
    const monolithMat = createCyberStructureMaterial(shared);
    this.monolithBodies = new THREE.InstancedMesh(monolithGeom, monolithMat, this.maxNodes);
    this.monolithBodies.count = 0;
    this.monolithBodies.frustumCulled = false;
    this.group.add(this.monolithBodies);
    this.disposables.push(monolithGeom, monolithMat, this.monolithBodies);

    const coreGeom = new THREE.OctahedronGeometry(0.58, 0);
    const coreMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
    });
    this.monolithCores = new THREE.InstancedMesh(coreGeom, coreMat, this.maxNodes);
    this.monolithCores.count = 0;
    this.monolithCores.frustumCulled = false;
    this.group.add(this.monolithCores);
    this.disposables.push(coreGeom, coreMat, this.monolithCores);

    // 5. Defense Turrets: pedestal + rotating twin-barrel head (2 draw calls)
    const turretBaseGeom = new THREE.CylinderGeometry(0.65, 0.9, 0.85, 6);
    const turretBaseMat = new THREE.MeshStandardMaterial({
      color: 0x182235,
      metalness: 0.7,
      roughness: 0.35,
    });
    this.turretBases = new THREE.InstancedMesh(turretBaseGeom, turretBaseMat, this.maxNodes);
    this.turretBases.count = 0;
    this.turretBases.frustumCulled = false;
    this.group.add(this.turretBases);
    this.disposables.push(turretBaseGeom, turretBaseMat, this.turretBases);

    const turretHeadGeom = this.createTwinBarrelTurretGeometry();
    const turretHeadMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      metalness: 0.55,
      roughness: 0.25,
      emissive: 0x111a28,
    });
    this.turretHeads = new THREE.InstancedMesh(turretHeadGeom, turretHeadMat, this.maxNodes);
    this.turretHeads.count = 0;
    this.turretHeads.frustumCulled = false;
    this.group.add(this.turretHeads);
    this.disposables.push(turretHeadGeom, turretHeadMat, this.turretHeads);

    // 6. Laser Blast Gates: pylons + laser barrier beams (2 draw calls)
    const pylonGeom = this.createGatePylonGeometry();
    const pylonMat = new THREE.MeshStandardMaterial({
      color: 0x1c283d,
      metalness: 0.65,
      roughness: 0.35,
    });
    this.gatePylons = new THREE.InstancedMesh(pylonGeom, pylonMat, this.maxNodes);
    this.gatePylons.count = 0;
    this.gatePylons.frustumCulled = false;
    this.group.add(this.gatePylons);
    this.disposables.push(pylonGeom, pylonMat, this.gatePylons);

    const beamGeom = new THREE.BoxGeometry(0.18, 1.35, 2.4);
    const beamMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.gateBeams = new THREE.InstancedMesh(beamGeom, beamMat, this.maxNodes);
    this.gateBeams.count = 0;
    this.gateBeams.frustumCulled = false;
    this.group.add(this.gateBeams);
    this.disposables.push(beamGeom, beamMat, this.gateBeams);

    // 7. Node Upgrade Cues: Firewall Shield Rings, IDS Radar Cones, Honeypot/Fab Beacons (3 draw calls)
    const fwGeom = new THREE.TorusGeometry(1.45, 0.08, 6, 8);
    fwGeom.rotateX(Math.PI / 2);
    const fwMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.78,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.firewallRings = new THREE.InstancedMesh(fwGeom, fwMat, this.maxNodes);
    this.firewallRings.setColorAt(0, TEMP_COL.setHex(0xffffff));
    this.firewallRings.count = 0;
    this.firewallRings.frustumCulled = false;
    this.group.add(this.firewallRings);
    this.disposables.push(fwGeom, fwMat, this.firewallRings);

    const idsGeom = new THREE.CircleGeometry(1.0, 20, 0, Math.PI * 0.45);
    idsGeom.rotateX(-Math.PI / 2);
    const idsMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.idsCones = new THREE.InstancedMesh(idsGeom, idsMat, this.maxNodes);
    this.idsCones.setColorAt(0, TEMP_COL.setHex(0xffffff));
    this.idsCones.count = 0;
    this.idsCones.frustumCulled = false;
    this.group.add(this.idsCones);
    this.disposables.push(idsGeom, idsMat, this.idsCones);

    const beaconGeom = new THREE.CylinderGeometry(0.14, 0.55, 2.2, 6, 1, true);
    const beaconMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.48,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.upgradeBeacons = new THREE.InstancedMesh(beaconGeom, beaconMat, this.maxNodes);
    this.upgradeBeacons.setColorAt(0, TEMP_COL.setHex(0xffffff));
    this.upgradeBeacons.count = 0;
    this.upgradeBeacons.frustumCulled = false;
    this.group.add(this.upgradeBeacons);
    this.disposables.push(beaconGeom, beaconMat, this.upgradeBeacons);

    // 8. Central Air-Gapped Vault hero core + Live Exfiltration Progress Ring (2 draw calls)
    const vaultNode = state.nodes.find((n) => n.type === 'AIRGAP_VAULT');
    const vaultPos = new THREE.Vector3(0, 0, 0);
    if (vaultNode) {
      simToWorld(vaultNode.x, vaultNode.y, this.gridWidth, this.gridHeight, vaultPos, 0);
    }

    const vaultCoreGeom = new THREE.OctahedronGeometry(1.15, 0);
    const vaultCoreMat = new THREE.MeshStandardMaterial({
      color: 0x151d2e,
      emissive: 0xffb800,
      emissiveIntensity: 0.85,
      metalness: 0.8,
      roughness: 0.2,
    });
    this.vaultCore = new THREE.Mesh(vaultCoreGeom, vaultCoreMat);
    this.vaultCore.position.set(vaultPos.x, 2.1, vaultPos.z);
    this.group.add(this.vaultCore);
    this.disposables.push(vaultCoreGeom, vaultCoreMat);

    const exfilGeom = new THREE.PlaneGeometry(8.4, 8.4);
    exfilGeom.rotateX(-Math.PI / 2);
    this.vaultExfilMat = createVaultExfilRingMaterial(shared);
    this.vaultExfilRing = new THREE.Mesh(exfilGeom, this.vaultExfilMat);
    this.vaultExfilRing.position.set(vaultPos.x, 0.08, vaultPos.z);
    this.group.add(this.vaultExfilRing);
    this.disposables.push(exfilGeom, this.vaultExfilMat);

    // Initial sync
    this.updateFromState(state, 0);
  }

  private buildBuildings(state: SimState, shared: CyberSharedUniforms): void {
    // Combine arena buildings + distant perimeter megacorp skyline silhouettes
    interface BoxEntry {
      cx: number;
      cz: number;
      sx: number;
      sy: number;
      sz: number;
      color: THREE.Color;
      hasTrim: boolean;
    }

    const entries: BoxEntry[] = [];
    for (let i = 0; i < state.buildings.length; i++) {
      const b = state.buildings[i];
      const cx = b.tileX + b.width * 0.5 - this.gridWidth * 0.5;
      const cz = b.tileY + b.height * 0.5 - this.gridHeight * 0.5;
      const heightScale =
        b.style === 'TOWER'
          ? 1.55
          : b.style === 'BILLBOARD'
            ? 1.35
            : b.style === 'SERVER_BLOCK'
              ? 1.1
              : 0.72;
      const sy = Math.max(1.2, b.elevation * heightScale);
      const sideBias = cx < 0 ? 0x00f0ff : 0xff2a85;
      const color = new THREE.Color(
        b.style === 'BILLBOARD' ? 0xffb800 : sideBias
      );
      entries.push({
        cx,
        cz,
        sx: b.width - 0.14,
        sy,
        sz: b.height - 0.14,
        color,
        hasTrim: true,
      });
    }

    // Outer perimeter skyline backdrop towers (purely decorative, outside playable 64x40 deck)
    const perimeterSpecs: Array<[number, number, number, number, number, number]> = [
      [-37, -18, 6, 13, 7, 0x00f0ff],
      [-38, -4, 5, 17, 9, 0x00c8ff],
      [-37, 14, 6, 12, 8, 0x00f0ff],
      [37, -16, 6, 14, 8, 0xff2a85],
      [38, 2, 5, 18, 9, 0xff409a],
      [37, 16, 6, 11, 7, 0xff2a85],
      [-20, -25, 10, 12, 5, 0x00d9ff],
      [0, -26, 12, 16, 5, 0x7b4dff],
      [20, -25, 10, 13, 5, 0xff2a85],
    ];
    for (let i = 0; i < perimeterSpecs.length; i++) {
      const [cx, cz, sx, sy, sz, hex] = perimeterSpecs[i];
      entries.push({
        cx,
        cz,
        sx,
        sy,
        sz,
        color: new THREE.Color(hex),
        hasTrim: true,
      });
    }

    const bodyGeom = new THREE.BoxGeometry(1, 1, 1);
    const bodyMat = createCyberStructureMaterial(shared);
    const bodyInst = new THREE.InstancedMesh(bodyGeom, bodyMat, entries.length);

    const trimGeom = new THREE.BoxGeometry(1.02, 0.14, 1.02);
    const trimMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
    const trimInst = new THREE.InstancedMesh(trimGeom, trimMat, entries.length);

    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      TEMP_OBJ.position.set(e.cx, e.sy * 0.5, e.cz);
      TEMP_OBJ.rotation.set(0, 0, 0);
      TEMP_OBJ.scale.set(e.sx, e.sy, e.sz);
      TEMP_OBJ.updateMatrix();
      bodyInst.setMatrixAt(i, TEMP_OBJ.matrix);
      bodyInst.setColorAt(i, e.color);

      TEMP_OBJ.position.set(e.cx, e.sy + 0.05, e.cz);
      TEMP_OBJ.scale.set(e.sx, 1, e.sz);
      TEMP_OBJ.updateMatrix();
      trimInst.setMatrixAt(i, TEMP_OBJ.matrix);
      trimInst.setColorAt(i, e.color);
    }

    bodyInst.instanceMatrix.needsUpdate = true;
    if (bodyInst.instanceColor) bodyInst.instanceColor.needsUpdate = true;
    trimInst.instanceMatrix.needsUpdate = true;
    if (trimInst.instanceColor) trimInst.instanceColor.needsUpdate = true;

    this.group.add(bodyInst, trimInst);
    this.disposables.push(bodyGeom, bodyMat, bodyInst, trimGeom, trimMat, trimInst);
  }

  private buildConduits(state: SimState, shared: CyberSharedUniforms): void {
    const nodeById = new Map<number, MapNode>();
    for (const n of state.nodes) nodeById.set(n.id, n);

    const seen = new Set<string>();
    const pairs: Array<[MapNode, MapNode]> = [];
    for (const n of state.nodes) {
      for (const targetId of n.conduits) {
        const key = n.id < targetId ? `${n.id}-${targetId}` : `${targetId}-${n.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const other = nodeById.get(targetId);
        if (other) pairs.push([n, other]);
      }
    }

    if (pairs.length === 0) return;

    const positions: number[] = [];
    const uvs: number[] = [];
    const colors: number[] = [];
    const phases: number[] = [];
    const indices: number[] = [];
    const halfWidth = 0.24;
    const y = 0.09;

    this.conduitEdges = [];
    let vCursor = 0;

    for (let i = 0; i < pairs.length; i++) {
      const [a, b] = pairs[i];
      const ax = a.x / SCALE - this.gridWidth * 0.5;
      const az = a.y / SCALE - this.gridHeight * 0.5;
      const bx = b.x / SCALE - this.gridWidth * 0.5;
      const bz = b.y / SCALE - this.gridHeight * 0.5;

      const dx = bx - ax;
      const dz = bz - az;
      const len = Math.hypot(dx, dz) || 1;
      const px = (-dz / len) * halfWidth;
      const pz = (dx / len) * halfWidth;

      const colA = getTeamColor(a.teamId);
      const colB = getTeamColor(b.teamId);
      const phase = i * 1.13;

      positions.push(
        ax + px, y, az + pz,
        ax - px, y, az - pz,
        bx + px, y, bz + pz,
        bx - px, y, bz - pz
      );
      uvs.push(
        0, 0,
        0, 1,
        len * 0.16, 0,
        len * 0.16, 1
      );
      colors.push(
        colA.r, colA.g, colA.b,
        colA.r, colA.g, colA.b,
        colB.r, colB.g, colB.b,
        colB.r, colB.g, colB.b
      );
      phases.push(phase, phase, phase, phase);
      indices.push(
        vCursor, vCursor + 2, vCursor + 1,
        vCursor + 1, vCursor + 2, vCursor + 3
      );

      this.conduitEdges.push({
        nodeA: a.id,
        nodeB: b.id,
        vertexStart: vCursor,
        vertexCount: 4,
      });
      vCursor += 4;
    }

    const geom = new THREE.BufferGeometry();
    geom.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geom.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geom.setAttribute('aColor', new THREE.Float32BufferAttribute(colors, 3));
    geom.setAttribute('aPhase', new THREE.Float32BufferAttribute(phases, 1));
    geom.setIndex(indices);

    const mat = createConduitMaterial(shared);
    const mesh = new THREE.Mesh(geom, mat);
    mesh.frustumCulled = false;
    this.group.add(mesh);

    this.conduitGeom = geom;
    this.disposables.push(geom, mat);
  }

  private createTwinBarrelTurretGeometry(): THREE.BufferGeometry {
    // Simple merged non-indexed BufferGeometry: armored turret housing + twin forward barrels
    const parts: Array<{ geom: THREE.BufferGeometry; pos: [number, number, number] }> = [
      { geom: new THREE.BoxGeometry(0.95, 0.55, 0.95), pos: [0, 0, 0] },
      { geom: new THREE.BoxGeometry(0.16, 0.16, 1.15), pos: [-0.24, 0.06, 0.72] },
      { geom: new THREE.BoxGeometry(0.16, 0.16, 1.15), pos: [0.24, 0.06, 0.72] },
    ];
    return mergeStaticParts(parts);
  }

  private createGatePylonGeometry(): THREE.BufferGeometry {
    const parts: Array<{ geom: THREE.BufferGeometry; pos: [number, number, number] }> = [
      { geom: new THREE.BoxGeometry(0.55, 1.9, 0.55), pos: [0, 0.95, -1.35] },
      { geom: new THREE.BoxGeometry(0.55, 1.9, 0.55), pos: [0, 0.95, 1.35] },
    ];
    return mergeStaticParts(parts);
  }

  /** Sync dynamic node visuals (ownership, upgrades, turret aim, gate status, Vault exfil). */
  public updateFromState(state: SimState, elapsedSec: number): void {
    let monolithIdx = 0;
    let turretIdx = 0;
    let gateIdx = 0;
    let fwIdx = 0;
    let idsIdx = 0;
    let beaconIdx = 0;

    const nodeById = new Map<number, MapNode>();

    for (let i = 0; i < state.nodes.length; i++) {
      const node = state.nodes[i];
      nodeById.set(node.id, node);

      simToWorld(node.x, node.y, this.gridWidth, this.gridHeight, TEMP_VEC, 0);
      const teamCol = getTeamColor(node.teamId);

      // Tint node color if stunned/ransomware/isolated
      TEMP_COL.copy(teamCol);
      if (node.stunTicks > 0) {
        TEMP_COL.lerp(TEMP_COL_B.setHex(0x66e0ff), 0.55);
      } else if (node.ransomwareTicks > 0) {
        TEMP_COL.lerp(TEMP_COL_B.setHex(0xffd000), 0.65);
      } else if (node.isolatedTicks > 0) {
        TEMP_COL.lerp(TEMP_COL_B.setHex(0xffffff), 0.5);
      }

      if ((node.type === 'ROOT_CORE' || node.type === 'SERVER') && monolithIdx < this.maxNodes) {
        const isRoot = node.type === 'ROOT_CORE';
        const scaleY = isRoot ? 1.65 : 1.0;
        const scaleXZ = isRoot ? 1.45 : 1.0;

        TEMP_OBJ.position.set(TEMP_VEC.x, 1.3 * scaleY, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, isRoot ? Math.PI * 0.25 : 0, 0);
        TEMP_OBJ.scale.set(scaleXZ, scaleY, scaleXZ);
        TEMP_OBJ.updateMatrix();
        this.monolithBodies.setMatrixAt(monolithIdx, TEMP_OBJ.matrix);
        this.monolithBodies.setColorAt(monolithIdx, TEMP_COL);

        // Floating rotating core crystal above monolith
        const bob = Math.sin(elapsedSec * 2.6 + node.id) * 0.18;
        TEMP_OBJ.position.set(TEMP_VEC.x, 2.85 * scaleY + bob, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(elapsedSec * 0.7, elapsedSec * 1.3 + node.id, 0);
        const coreScale = isRoot ? 1.55 : 0.95;
        TEMP_OBJ.scale.set(coreScale, coreScale, coreScale);
        TEMP_OBJ.updateMatrix();
        this.monolithCores.setMatrixAt(monolithIdx, TEMP_OBJ.matrix);
        this.monolithCores.setColorAt(monolithIdx, TEMP_COL);
        monolithIdx++;
      } else if (node.type === 'TURRET' && turretIdx < this.maxNodes) {
        TEMP_OBJ.position.set(TEMP_VEC.x, 0.42, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, 0, 0);
        TEMP_OBJ.scale.set(1, 1, 1);
        TEMP_OBJ.updateMatrix();
        this.turretBases.setMatrixAt(turretIdx, TEMP_OBJ.matrix);

        // Rotate turret head toward nearest visible enemy operative in range, or slow radar scan
        let targetYaw = this.turretYaw.get(node.id) ?? (node.teamId === 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
        if (node.stunTicks === 0 && node.hp > 0) {
          let bestDistSq = (node.attackRange / SCALE) ** 2;
          let found = false;
          for (let j = 0; j < state.operatives.length; j++) {
            const op = state.operatives[j];
            if (op.teamId === node.teamId || op.hp <= 0) continue;
            if (!isOperativeVisibleToTeam(state, op, node.teamId)) continue;
            const ox = op.x / SCALE - this.gridWidth * 0.5;
            const oz = op.y / SCALE - this.gridHeight * 0.5;
            const dx = ox - TEMP_VEC.x;
            const dz = oz - TEMP_VEC.z;
            const dSq = dx * dx + dz * dz;
            if (dSq < bestDistSq) {
              bestDistSq = dSq;
              targetYaw = Math.atan2(dx, dz);
              found = true;
            }
          }
          if (!found) {
            targetYaw = Math.sin(elapsedSec * 0.8 + node.id) * 0.9 + (node.teamId === 0 ? Math.PI * 0.5 : -Math.PI * 0.5);
          }
        }
        this.turretYaw.set(node.id, targetYaw);

        TEMP_OBJ.position.set(TEMP_VEC.x, 1.08, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, targetYaw, 0);
        TEMP_OBJ.scale.set(1, 1, 1);
        TEMP_OBJ.updateMatrix();
        this.turretHeads.setMatrixAt(turretIdx, TEMP_OBJ.matrix);
        this.turretHeads.setColorAt(turretIdx, TEMP_COL);
        turretIdx++;
      } else if (node.type === 'GATE' && gateIdx < this.maxNodes) {
        TEMP_OBJ.position.set(TEMP_VEC.x, 0, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, 0, 0);
        TEMP_OBJ.scale.set(1, 1, 1);
        TEMP_OBJ.updateMatrix();
        this.gatePylons.setMatrixAt(gateIdx, TEMP_OBJ.matrix);

        const active = node.hp > 0 && node.stunTicks === 0;
        TEMP_OBJ.position.set(TEMP_VEC.x, 0.95, TEMP_VEC.z);
        TEMP_OBJ.scale.set(active ? 1 : 0.001, active ? 1 : 0.001, active ? 1 : 0.001);
        TEMP_OBJ.updateMatrix();
        this.gateBeams.setMatrixAt(gateIdx, TEMP_OBJ.matrix);
        this.gateBeams.setColorAt(gateIdx, TEMP_COL);
        gateIdx++;
      } else if (node.type === 'AIRGAP_VAULT') {
        this.vaultCore.position.set(
          TEMP_VEC.x,
          2.1 + Math.sin(elapsedSec * 2.0) * 0.25,
          TEMP_VEC.z
        );
        this.vaultCore.rotation.y = elapsedSec * 0.95;
        this.vaultCore.rotation.x = Math.sin(elapsedSec * 0.7) * 0.25;
      }

      // Upgrade visual cues (Firewall shield ring, IDS radar cone, Honeypot/Fab beacon)
      if ((node.upgrade === 'FIREWALL' || node.isolatedTicks > 0) && fwIdx < this.maxNodes) {
        TEMP_OBJ.position.set(TEMP_VEC.x, 0.95 + Math.sin(elapsedSec * 3.0 + node.id) * 0.12, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, elapsedSec * 0.8 + node.id, 0);
        TEMP_OBJ.scale.set(1, 1, 1);
        TEMP_OBJ.updateMatrix();
        this.firewallRings.setMatrixAt(fwIdx, TEMP_OBJ.matrix);
        this.firewallRings.setColorAt(
          fwIdx,
          node.isolatedTicks > 0 ? TEMP_COL_B.setHex(0xffffff) : TEMP_COL
        );
        fwIdx++;
      } else if (node.upgrade === 'IDS' && idsIdx < this.maxNodes) {
        const radius = Math.max(4, node.visionRange / SCALE);
        TEMP_OBJ.position.set(TEMP_VEC.x, 0.14, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, -elapsedSec * 1.45 + node.id, 0);
        TEMP_OBJ.scale.set(radius, 1, radius);
        TEMP_OBJ.updateMatrix();
        this.idsCones.setMatrixAt(idsIdx, TEMP_OBJ.matrix);
        this.idsCones.setColorAt(idsIdx, TEMP_COL);
        idsIdx++;
      } else if ((node.upgrade === 'HONEYPOT' || node.upgrade === 'FAB') && beaconIdx < this.maxNodes) {
        const isFab = node.upgrade === 'FAB';
        const pulse = 0.85 + 0.2 * Math.sin(elapsedSec * 4.0 + node.id);
        TEMP_OBJ.position.set(TEMP_VEC.x, 1.4, TEMP_VEC.z);
        TEMP_OBJ.rotation.set(0, elapsedSec * 1.2, 0);
        TEMP_OBJ.scale.set(pulse, isFab ? 1.35 : 0.75, pulse);
        TEMP_OBJ.updateMatrix();
        this.upgradeBeacons.setMatrixAt(beaconIdx, TEMP_OBJ.matrix);
        this.upgradeBeacons.setColorAt(
          beaconIdx,
          isFab ? TEMP_COL_B.setHex(0x00ff9d) : TEMP_COL_B.setHex(0xffb800)
        );
        beaconIdx++;
      }
    }

    // Finalize instanced mesh counts & dirty flags
    this.finalizeInstanced(this.monolithBodies, monolithIdx, true);
    this.finalizeInstanced(this.monolithCores, monolithIdx, true);
    this.finalizeInstanced(this.turretBases, turretIdx, false);
    this.finalizeInstanced(this.turretHeads, turretIdx, true);
    this.finalizeInstanced(this.gatePylons, gateIdx, false);
    this.finalizeInstanced(this.gateBeams, gateIdx, true);
    this.finalizeInstanced(this.firewallRings, fwIdx, true);
    this.finalizeInstanced(this.idsCones, idsIdx, true);
    this.finalizeInstanced(this.upgradeBeacons, beaconIdx, true);

    // Update Vault exfiltration progress ring (leading team)
    let bestTeam = -1;
    let bestExfil = 0;
    for (const [teamKey, val] of Object.entries(state.vaultExfil)) {
      if (val > bestExfil) {
        bestExfil = val;
        bestTeam = Number(teamKey);
      }
    }
    this.vaultExfilMat.uniforms.uProgress.value = Math.min(
      1,
      bestExfil / VAULT_EXFIL_MAX
    );
    const exfilCol = bestTeam >= 0 ? getTeamColor(bestTeam) : TEMP_COL_B.setHex(0xffb800);
    (this.vaultExfilMat.uniforms.uColor.value as THREE.Color).copy(exfilCol);

    // Sync conduit vertex colors with live node ownership
    if (this.conduitGeom) {
      const colorAttr = this.conduitGeom.getAttribute('aColor') as THREE.BufferAttribute;
      const arr = colorAttr.array as Float32Array;
      for (let i = 0; i < this.conduitEdges.length; i++) {
        const edge = this.conduitEdges[i];
        const a = nodeById.get(edge.nodeA);
        const b = nodeById.get(edge.nodeB);
        if (!a || !b) continue;
        const cA = getTeamColor(a.teamId);
        const cB = getTeamColor(b.teamId);
        const base = edge.vertexStart * 3;
        arr[base] = cA.r;
        arr[base + 1] = cA.g;
        arr[base + 2] = cA.b;
        arr[base + 3] = cA.r;
        arr[base + 4] = cA.g;
        arr[base + 5] = cA.b;
        arr[base + 6] = cB.r;
        arr[base + 7] = cB.g;
        arr[base + 8] = cB.b;
        arr[base + 9] = cB.r;
        arr[base + 10] = cB.g;
        arr[base + 11] = cB.b;
      }
      colorAttr.needsUpdate = true;
    }
  }

  private finalizeInstanced(
    mesh: THREE.InstancedMesh,
    count: number,
    hasColor: boolean
  ): void {
    mesh.count = count;
    mesh.instanceMatrix.needsUpdate = true;
    if (hasColor && mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }
  }

  public dispose(): void {
    for (let i = 0; i < this.disposables.length; i++) {
      this.disposables[i].dispose();
    }
    this.disposables.length = 0;
    this.group.clear();
  }
}

/** Merge simple primitive BufferGeometries into a single non-indexed BufferGeometry. */
function mergeStaticParts(
  parts: Array<{ geom: THREE.BufferGeometry; pos: [number, number, number] }>
): THREE.BufferGeometry {
  const nonIndexedParts = parts.map(({ geom, pos }) => {
    const g = geom.index ? geom.toNonIndexed() : geom.clone();
    g.translate(pos[0], pos[1], pos[2]);
    geom.dispose();
    return g;
  });

  let totalVerts = 0;
  for (const g of nonIndexedParts) {
    totalVerts += g.getAttribute('position').count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  let offset = 0;

  for (const g of nonIndexedParts) {
    const pos = g.getAttribute('position');
    const norm = g.getAttribute('normal');
    positions.set(pos.array as Float32Array, offset * 3);
    normals.set(norm.array as Float32Array, offset * 3);
    offset += pos.count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  return merged;
}
