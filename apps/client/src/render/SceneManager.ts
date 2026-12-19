/**
 * Three.js 3D SceneManager for ZERO DAY BREACH.
 *
 * Features:
 * - WebGLRenderer (antialias: false for mobile fill-rate safety)
 * - Half-resolution (0.5x) selective UnrealBloomPass on ULTRA / HIGH tiers
 * - 4-Tier Auto-Adaptive Performance Scaler (ULTRA / HIGH / MEDIUM / LOW)
 * - Smooth 60-120 FPS interpolation over 20 Hz simulation ticks
 * - Unified Meatspace <-> Cyberspace 0.35s scanline dissolve (uCyberBlend)
 * - Blackwall Meltdown crimson/amber overdrive lighting shift
 * - Responsive Landscape + Portrait camera framing with pan/zoom & ground raycast
 * - Explicit GPU .dispose() and live PerfTelemetry getter
 */

import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import type { MapId, SimEvent, SimState } from '@zdb/sim';
import { ArenaBuilder } from './ArenaBuilder.js';
import {
  CyberSharedUniforms,
  createSharedCyberUniforms,
  simToWorld,
  worldToSim,
} from './CyberShader.js';
import { UnitRenderer } from './UnitRenderer.js';

export type QualityTier = 'ULTRA' | 'HIGH' | 'MEDIUM' | 'LOW';
export type QualityMode = 'AUTO' | QualityTier;

export interface PerfTelemetry {
  fps: number;
  frameMs: number;
  drawCalls: number;
  triangles: number;
  qualityTier: QualityTier;
  qualityMode: QualityMode;
  cyberBlend: number;
}

interface TierConfig {
  maxDpr: number;
  bloom: boolean;
  bloomStrength: number;
  bloomRadius: number;
  bloomThreshold: number;
  rainCount: number;
}

const TIER_ORDER: readonly QualityTier[] = ['LOW', 'MEDIUM', 'HIGH', 'ULTRA'];

const TIER_CONFIGS: Record<QualityTier, TierConfig> = {
  ULTRA: {
    maxDpr: 2.0,
    bloom: true,
    bloomStrength: 0.72,
    bloomRadius: 0.42,
    bloomThreshold: 0.62,
    rainCount: 260,
  },
  HIGH: {
    maxDpr: 1.5,
    bloom: true,
    bloomStrength: 0.56,
    bloomRadius: 0.36,
    bloomThreshold: 0.68,
    rainCount: 180,
  },
  MEDIUM: {
    maxDpr: 1.25,
    bloom: false,
    bloomStrength: 0,
    bloomRadius: 0,
    bloomThreshold: 1,
    rainCount: 90,
  },
  LOW: {
    maxDpr: 1.0,
    bloom: false,
    bloomStrength: 0,
    bloomRadius: 0,
    bloomThreshold: 1,
    rainCount: 0,
  },
};

const NORMAL_FOG_COLOR = new THREE.Color(0x050812);
const CYBER_FOG_COLOR = new THREE.Color(0x020610);
const MELTDOWN_FOG_COLOR = new THREE.Color(0x1c070a);

const NORMAL_KEY_COLOR = new THREE.Color(0x9edcff);
const MELTDOWN_KEY_COLOR = new THREE.Color(0xff5226);

const NORMAL_HEMI_SKY = new THREE.Color(0x2d6d9e);
const MELTDOWN_HEMI_SKY = new THREE.Color(0xff3d1f);

const GROUND_PLANE = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);

export class SceneManager {
  private readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly sharedUniforms: CyberSharedUniforms;

  // Lighting
  private readonly fog: THREE.FogExp2;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly keyLight: THREE.DirectionalLight;
  private readonly rimLight: THREE.DirectionalLight;

  // Post-processing (half-res selective bloom)
  private readonly composer: EffectComposer;
  private readonly bloomPass: UnrealBloomPass;

  // Arena & dynamic units
  private arena: ArenaBuilder | null = null;
  private activeMapId: MapId | null = null;
  private readonly units: UnitRenderer;
  private gridWidth = 64;
  private gridHeight = 40;

  // Visual transition state
  private targetCyberLens = false;
  private cyberBlend = 0;
  private meltdownBlend = 0;
  private elapsedSec = 0;

  // Responsive camera pan/zoom state
  private cameraTarget = new THREE.Vector3(0, 0, 0);
  private zoomFactor = 1.0;
  private viewportWidth = 1;
  private viewportHeight = 1;
  private readonly raycaster = new THREE.Raycaster();
  private readonly pointerNdc = new THREE.Vector2();
  private readonly rayHit = new THREE.Vector3();
  private readonly projVec = new THREE.Vector3();

  // 4-Tier Auto-Adaptive Performance Scaler
  private qualityMode: QualityMode = 'AUTO';
  private qualityTier: QualityTier = 'HIGH';
  private readonly frameSamples = new Float32Array(60);
  private readonly renderSamples = new Float32Array(60);
  private sampleIndex = 0;
  private sampleCount = 0;
  private lastTierChangeSec = 0;
  private lastFrameMs = 16.67;
  private lastDrawCalls = 0;
  private lastTriangles = 0;

  private readonly resizeObserver: ResizeObserver;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement, initialState?: SimState) {
    this.canvas = canvas;
    this.sharedUniforms = createSharedCyberUniforms();

    // WebGLRenderer with antialias: false to prevent mobile MSAA fill-rate collapse
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: false,
      powerPreference: 'high-performance',
      alpha: false,
      stencil: false,
    });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.15;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.info.autoReset = false;

    this.scene = new THREE.Scene();
    this.scene.background = NORMAL_FOG_COLOR.clone();
    this.fog = new THREE.FogExp2(NORMAL_FOG_COLOR.getHex(), 0.0085);
    this.scene.fog = this.fog;

    this.camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.5, 220);

    // Cyberpunk 3-point neon lighting
    this.hemiLight = new THREE.HemisphereLight(
      NORMAL_HEMI_SKY.getHex(),
      0x13081a,
      0.95
    );
    this.scene.add(this.hemiLight);

    this.keyLight = new THREE.DirectionalLight(NORMAL_KEY_COLOR.getHex(), 1.35);
    this.keyLight.position.set(18, 38, 22);
    this.scene.add(this.keyLight);

    this.rimLight = new THREE.DirectionalLight(0xff2a85, 0.75);
    this.rimLight.position.set(-28, 22, -18);
    this.scene.add(this.rimLight);

    // Half-resolution selective bloom pipeline (used on ULTRA & HIGH tiers)
    this.composer = new EffectComposer(this.renderer);
    const renderPass = new RenderPass(this.scene, this.camera);
    this.composer.addPass(renderPass);

    this.bloomPass = new UnrealBloomPass(
      new THREE.Vector2(320, 180),
      TIER_CONFIGS.HIGH.bloomStrength,
      TIER_CONFIGS.HIGH.bloomRadius,
      TIER_CONFIGS.HIGH.bloomThreshold
    );
    this.composer.addPass(this.bloomPass);

    // Dynamic batched unit & VFX renderer
    this.units = new UnitRenderer(
      this.gridWidth,
      this.gridHeight,
      this.sharedUniforms
    );
    this.scene.add(this.units.group);

    // Pick sensible initial tier based on hardware hints
    const isMobileHint =
      typeof navigator !== 'undefined' &&
      /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
    this.qualityTier = isMobileHint ? 'HIGH' : 'ULTRA';

    this.resizeObserver = new ResizeObserver(() => this.handleResize());
    this.resizeObserver.observe(canvas);
    this.handleResize();
    this.applyQualityTier(this.qualityTier);

    if (initialState) {
      this.loadArena(initialState);
    }
  }

  /** Build or rebuild the 3D arena for the given SimState map. */
  public loadArena(state: SimState): void {
    if (this.arena) {
      this.scene.remove(this.arena.group);
      this.arena.dispose();
      this.arena = null;
    }
    this.gridWidth = state.gridWidth;
    this.gridHeight = state.gridHeight;
    this.activeMapId = state.mapId;
    this.units.setGridDimensions(this.gridWidth, this.gridHeight);
    this.units.clearTransientVfx();

    this.arena = new ArenaBuilder(state, this.sharedUniforms);
    this.scene.add(this.arena.group);
    this.cameraTarget.set(0, 0, 0);
    this.zoomFactor = 1.0;
    this.updateCameraTransform();
  }

  /** Toggle Meatspace <-> Cyberspace Net Lens (0.35s GLSL scanline dissolve). */
  public setCyberLens(active: boolean): void {
    this.targetCyberLens = active;
  }

  public isCyberLensActive(): boolean {
    return this.targetCyberLens;
  }

  public setQualityMode(mode: QualityMode): void {
    this.qualityMode = mode;
    if (mode !== 'AUTO') {
      this.applyQualityTier(mode);
    }
  }

  public getCanvas(): HTMLCanvasElement {
    return this.canvas;
  }

  /** Pan camera target in world XZ units (clamped to arena bounds). */
  public panBy(deltaWorldX: number, deltaWorldZ: number): void {
    const maxPanX = this.gridWidth * 0.42;
    const maxPanZ = this.gridHeight * 0.42;
    this.cameraTarget.x = THREE.MathUtils.clamp(
      this.cameraTarget.x + deltaWorldX,
      -maxPanX,
      maxPanX
    );
    this.cameraTarget.z = THREE.MathUtils.clamp(
      this.cameraTarget.z + deltaWorldZ,
      -maxPanZ,
      maxPanZ
    );
    this.updateCameraTransform();
  }

  /** Adjust camera zoom factor (0.55 = zoomed in close, 1.35 = zoomed out wide). */
  public zoomBy(delta: number): void {
    this.zoomFactor = THREE.MathUtils.clamp(this.zoomFactor + delta, 0.55, 1.35);
    this.updateCameraTransform();
  }

  public setCameraFocus(worldX: number, worldZ: number): void {
    this.cameraTarget.set(worldX, 0, worldZ);
    this.panBy(0, 0);
  }

  /** Raycast screen client coordinates onto the Y=0 arena deck, returning both world and sim coords. */
  public screenToWorld(
    clientX: number,
    clientY: number
  ): { worldX: number; worldZ: number; simX: number; simY: number } | null {
    const rect = this.canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    this.pointerNdc.set(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1
    );
    this.raycaster.setFromCamera(this.pointerNdc, this.camera);
    const hit = this.raycaster.ray.intersectPlane(GROUND_PLANE, this.rayHit);
    if (!hit) return null;
    const sim = worldToSim(hit.x, hit.z, this.gridWidth, this.gridHeight);
    return {
      worldX: hit.x,
      worldZ: hit.z,
      simX: sim.x,
      simY: sim.y,
    };
  }

  /** Highlight selected Operatives with pulsing Cyan ground rings. */
  public setSelectedOperativeIds(ids: readonly number[]): void {
    this.units.setSelectedOperativeIds(ids);
  }

  /** Spawn an expanding 3D command marker ring at the tapped sim coordinate. */
  public spawnCommandMarker(
    simX: number,
    simY: number,
    kind: 'MOVE' | 'ATTACK' | 'ABILITY'
  ): void {
    this.units.spawnCommandMarker(simX, simY, kind);
  }

  /** Project fixed-point sim coordinates + world Y height into viewport CSS pixels. */
  public projectWorldToScreen(
    simX: number,
    simY: number,
    heightWorld = 0
  ): { x: number; y: number; visible: boolean } {
    simToWorld(simX, simY, this.gridWidth, this.gridHeight, this.projVec, heightWorld);
    this.projVec.project(this.camera);
    const visible =
      this.projVec.z >= -1 &&
      this.projVec.z <= 1 &&
      Math.abs(this.projVec.x) <= 1.04 &&
      Math.abs(this.projVec.y) <= 1.04;
    return {
      x: (this.projVec.x * 0.5 + 0.5) * this.viewportWidth,
      y: (-this.projVec.y * 0.5 + 0.5) * this.viewportHeight,
      visible,
    };
  }

  /** Forward simulation events (tracers, EMP/Hijack shockwaves) into the renderer. */
  public ingestEvents(events: readonly SimEvent[]): void {
    this.units.ingestEvents(events);
  }

  /**
   * Render a single interpolated frame.
   * @param prevState Previous simulation tick snapshot (for 60-120 FPS interpolation)
   * @param currState Current simulation tick snapshot
   * @param alpha Interpolation factor [0..1] between prevState and currState
   * @param dtSec Frame delta time in seconds
   */
  public renderFrame(
    prevState: SimState | null,
    currState: SimState,
    alpha: number,
    dtSec: number
  ): void {
    if (this.disposed) return;

    const clampedDt = Math.min(Math.max(dtSec, 0.001), 0.1);
    this.elapsedSec += clampedDt;

    if (this.activeMapId !== currState.mapId || !this.arena) {
      this.loadArena(currState);
    }

    // 1. Update Meatspace <-> Cyberspace 0.35s GLSL scanline dissolve
    const blendStep = clampedDt / 0.35;
    if (this.targetCyberLens) {
      this.cyberBlend = Math.min(1, this.cyberBlend + blendStep);
    } else {
      this.cyberBlend = Math.max(0, this.cyberBlend - blendStep);
    }
    // Smoothstep easing for scanline dissolve
    const easedCyber =
      this.cyberBlend * this.cyberBlend * (3 - 2 * this.cyberBlend);
    this.sharedUniforms.uTime.value = this.elapsedSec;
    this.sharedUniforms.uCyberBlend.value = easedCyber;
    this.sharedUniforms.uScanWavePos.value = THREE.MathUtils.lerp(
      -this.gridWidth * 0.56,
      this.gridWidth * 0.56,
      this.cyberBlend
    );

    // 2. Update Blackwall Meltdown crimson/amber overdrive lighting
    const meltdownTarget = currState.meltdownActive ? 1 : 0;
    this.meltdownBlend += (meltdownTarget - this.meltdownBlend) * Math.min(1, clampedDt * 2.5);
    this.sharedUniforms.uMeltdown.value = this.meltdownBlend;

    const bgColor = this.scene.background as THREE.Color;
    bgColor.copy(NORMAL_FOG_COLOR).lerp(CYBER_FOG_COLOR, easedCyber);
    bgColor.lerp(MELTDOWN_FOG_COLOR, this.meltdownBlend * 0.85);
    this.fog.color.copy(bgColor);

    this.keyLight.color
      .copy(NORMAL_KEY_COLOR)
      .lerp(MELTDOWN_KEY_COLOR, this.meltdownBlend);
    this.keyLight.intensity = 1.35 + this.meltdownBlend * 0.55;
    this.hemiLight.color
      .copy(NORMAL_HEMI_SKY)
      .lerp(MELTDOWN_HEMI_SKY, this.meltdownBlend);

    // 3. Sync Arena & Dynamic Units
    this.arena?.updateFromState(currState, this.elapsedSec);
    this.units.update(prevState, currState, alpha, clampedDt, this.elapsedSec);

    // 4. Render via half-res selective bloom (ULTRA/HIGH) or direct path (MEDIUM/LOW)
    const startMs = performance.now();
    const tierCfg = TIER_CONFIGS[this.qualityTier];

    this.renderer.info.reset();
    if (tierCfg.bloom) {
      this.composer.render();
    } else {
      this.renderer.render(this.scene, this.camera);
    }

    // Record draw calls, triangles & frame/render timing for Auto-Adaptive Scaler
    this.lastDrawCalls = this.renderer.info.render.calls;
    this.lastTriangles = this.renderer.info.render.triangles;

    const renderMs = performance.now() - startMs;
    const frameMs = Math.max(clampedDt * 1000, renderMs);
    this.recordFrameTiming(frameMs, renderMs);
  }

  public getPerfTelemetry(): PerfTelemetry {
    const avgMs = this.getAverageFrameMs();
    return {
      fps: avgMs > 0 ? Math.min(240, Math.round(1000 / avgMs)) : 60,
      frameMs: Number(avgMs.toFixed(1)),
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      qualityTier: this.qualityTier,
      qualityMode: this.qualityMode,
      cyberBlend: Number(this.cyberBlend.toFixed(2)),
    };
  }

  private recordFrameTiming(frameMs: number, renderMs: number): void {
    this.lastFrameMs = frameMs;
    this.frameSamples[this.sampleIndex] = frameMs;
    this.renderSamples[this.sampleIndex] = renderMs;
    this.sampleIndex = (this.sampleIndex + 1) % this.frameSamples.length;
    if (this.sampleCount < this.frameSamples.length) {
      this.sampleCount++;
    }

    if (this.qualityMode !== 'AUTO') return;
    if (this.sampleCount < 45) return;
    if (this.elapsedSec - this.lastTierChangeSec < 3.5) return;

    const avgMs = this.getAverageFrameMs();
    const avgRenderMs = this.getAverageRenderMs();
    const tierIdx = TIER_ORDER.indexOf(this.qualityTier);

    if (avgMs > 21.5 && tierIdx > 0) {
      this.applyQualityTier(TIER_ORDER[tierIdx - 1]);
      this.lastTierChangeSec = this.elapsedSec;
    } else if (
      avgMs <= 17.5 &&
      avgRenderMs < 9.0 &&
      tierIdx < TIER_ORDER.length - 1
    ) {
      this.applyQualityTier(TIER_ORDER[tierIdx + 1]);
      this.lastTierChangeSec = this.elapsedSec;
    }
  }

  private getAverageFrameMs(): number {
    if (this.sampleCount === 0) return this.lastFrameMs;
    let sum = 0;
    for (let i = 0; i < this.sampleCount; i++) {
      sum += this.frameSamples[i];
    }
    return sum / this.sampleCount;
  }

  private getAverageRenderMs(): number {
    if (this.sampleCount === 0) return 0;
    let sum = 0;
    for (let i = 0; i < this.sampleCount; i++) {
      sum += this.renderSamples[i];
    }
    return sum / this.sampleCount;
  }

  private applyQualityTier(tier: QualityTier): void {
    this.qualityTier = tier;
    const cfg = TIER_CONFIGS[tier];
    const dpr = Math.min(window.devicePixelRatio || 1, cfg.maxDpr);
    this.renderer.setPixelRatio(dpr);
    this.composer.setPixelRatio(dpr);
    this.units.setRainDensity(cfg.rainCount);

    this.bloomPass.strength = cfg.bloomStrength;
    this.bloomPass.radius = cfg.bloomRadius;
    this.bloomPass.threshold = cfg.bloomThreshold;

    this.resizeTargets();
  }

  private handleResize(): void {
    const width = Math.max(1, this.canvas.clientWidth || window.innerWidth);
    const height = Math.max(1, this.canvas.clientHeight || window.innerHeight);
    this.viewportWidth = width;
    this.viewportHeight = height;

    this.camera.aspect = width / height;
    this.updateCameraTransform();
    this.resizeTargets();
  }

  private resizeTargets(): void {
    const w = this.viewportWidth;
    const h = this.viewportHeight;
    this.renderer.setSize(w, h, false);
    // EffectComposer.setSize passes DPR-scaled dimensions to UnrealBloomPass,
    // which internally halves them once for true half-resolution selective bloom.
    this.composer.setSize(w, h);
  }

  /** Responsive Landscape + Portrait framing so both orientations view the 64x40 arena cleanly. */
  private updateCameraTransform(): void {
    const aspect = this.viewportWidth / Math.max(1, this.viewportHeight);
    const isPortrait = aspect < 1.0;

    this.camera.fov = isPortrait ? 56 : 44;
    this.camera.updateProjectionMatrix();

    // Base distance scales inversely with narrow portrait aspect so horizontal lanes remain visible
    const baseHeight = isPortrait
      ? THREE.MathUtils.clamp(42 / Math.max(aspect, 0.44), 46, 76)
      : 36;
    const height = baseHeight * this.zoomFactor;
    const backOffset = height * (isPortrait ? 0.62 : 0.72);

    this.camera.position.set(
      this.cameraTarget.x,
      height,
      this.cameraTarget.z + backOffset
    );
    this.camera.lookAt(this.cameraTarget);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    this.resizeObserver.disconnect();
    if (this.arena) {
      this.scene.remove(this.arena.group);
      this.arena.dispose();
      this.arena = null;
    }
    this.scene.remove(this.units.group);
    this.units.dispose();

    this.bloomPass.dispose();
    this.composer.dispose();
    this.renderer.dispose();
  }
}
