/**
 * Custom GLSL Shaders & Shared Visual Uniforms for ZERO DAY BREACH.
 *
 * Provides:
 * - Unified Meatspace <-> Cyberspace holographic scanline dissolve (uCyberBlend 0..1)
 * - Wet-asphalt reflective neon grid deck + animated rain ripples
 * - Pulsing fiber-optic conduit packet beams
 * - Expanding 3D EMP / Hijack / Packet Sniffer / Isolate shockwave rings
 * - Holographic Vault Exfiltration / Firewall / IDS radar ring shaders
 * - Instanced 3D billboard health + firewall/shield bar shader
 */

import * as THREE from 'three';
import { SCALE } from '@zdb/sim';

export interface CyberSharedUniforms {
  uTime: { value: number };
  uCyberBlend: { value: number };
  uMeltdown: { value: number };
  uScanWavePos: { value: number };
}

export function createSharedCyberUniforms(): CyberSharedUniforms {
  return {
    uTime: { value: 0 },
    uCyberBlend: { value: 0 },
    uMeltdown: { value: 0 },
    uScanWavePos: { value: -40 },
  };
}

/** Shared team color palette (Team 0 = Cyan, Team 1 = Magenta, Neutral = Slate/Amber). */
export const TEAM_COLORS: Record<number, THREE.Color> = {
  [-1]: new THREE.Color(0x6b7c96),
  0: new THREE.Color(0x00f0ff),
  1: new THREE.Color(0xff2a85),
  2: new THREE.Color(0x00ff9d),
  3: new THREE.Color(0xffb800),
};

export function getTeamColor(teamId: number): THREE.Color {
  return TEAM_COLORS[teamId] ?? TEAM_COLORS[-1];
}

/** Convert fixed-point simulation coordinates to Three.js world XZ (centered on 0,0). */
export function simToWorld(
  fixedX: number,
  fixedY: number,
  gridWidth: number,
  gridHeight: number,
  out: THREE.Vector3,
  worldY = 0
): THREE.Vector3 {
  out.set(
    fixedX / SCALE - gridWidth * 0.5,
    worldY,
    fixedY / SCALE - gridHeight * 0.5
  );
  return out;
}

/** Convert Three.js world XZ back to fixed-point simulation coordinates. */
export function worldToSim(
  worldX: number,
  worldZ: number,
  gridWidth: number,
  gridHeight: number
): { x: number; y: number } {
  return {
    x: Math.round((worldX + gridWidth * 0.5) * SCALE),
    y: Math.round((worldZ + gridHeight * 0.5) * SCALE),
  };
}

/**
 * 1. Wet-Asphalt Reflective Neon Grid Deck + Animated Rain Ripples + Cyberspace Dissolve.
 */
export function createGroundMaterial(
  shared: CyberSharedUniforms,
  gridWidth: number,
  gridHeight: number
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uCyberBlend: shared.uCyberBlend,
      uMeltdown: shared.uMeltdown,
      uScanWavePos: shared.uScanWavePos,
      uGridSize: { value: new THREE.Vector2(gridWidth, gridHeight) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      void main() {
        vUv = uv;
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vWorldPos = worldPos.xyz;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uCyberBlend;
      uniform float uMeltdown;
      uniform float uScanWavePos;
      uniform vec2 uGridSize;

      varying vec2 vUv;
      varying vec3 vWorldPos;

      float hash21(vec2 p) {
        p = fract(p * vec2(123.34, 456.21));
        p += dot(p, p + 45.32);
        return fract(p.x * p.y);
      }

      float rainRipple(vec2 p, float t) {
        vec2 cell = floor(p);
        vec2 local = fract(p) - 0.5;
        float rnd = hash21(cell);
        float phase = fract(t * (0.45 + rnd * 0.35) + rnd);
        float radius = phase * 0.48;
        float dist = length(local);
        float ring = smoothstep(0.05, 0.0, abs(dist - radius));
        float fade = (1.0 - phase) * (1.0 - phase);
        return ring * fade * step(0.38, rnd);
      }

      void main() {
        vec2 tilePos = vUv * uGridSize;
        vec2 cellFrac = abs(fract(tilePos - 0.5) - 0.5);
        float minorLine = 1.0 - smoothstep(0.025, 0.065, min(cellFrac.x, cellFrac.y));

        vec2 majorFrac = abs(fract(tilePos * 0.25 - 0.5) - 0.5);
        float majorLine = 1.0 - smoothstep(0.015, 0.04, min(majorFrac.x, majorFrac.y));

        // Wet-asphalt procedural puddles & diagonal neon sheen
        float puddleNoise = sin(vWorldPos.x * 0.23 + cos(vWorldPos.z * 0.19)) *
                            cos(vWorldPos.z * 0.27 - sin(vWorldPos.x * 0.17));
        float wetness = smoothstep(-0.15, 0.65, puddleNoise);

        // Animated rain ripples across wet deck
        float ripple = rainRipple(vWorldPos.xz * 0.55, uTime) +
                       rainRipple(vWorldPos.xz * 0.95 + 17.3, uTime * 1.15) * 0.6;

        // Meatspace base: dark wet obsidian asphalt with cyan/magenta edge reflections
        vec3 cyanCol = vec3(0.0, 0.94, 1.0);
        vec3 magentaCol = vec3(1.0, 0.16, 0.52);
        vec3 meltdownCol = vec3(1.0, 0.24, 0.08);
        vec3 teamGrad = mix(cyanCol, magentaCol, smoothstep(-28.0, 28.0, vWorldPos.x));
        vec3 accent = mix(teamGrad, meltdownCol, uMeltdown * 0.72);

        vec3 asphalt = vec3(0.024, 0.032, 0.052) + wetness * vec3(0.012, 0.02, 0.036);
        vec3 meatColor = asphalt;
        meatColor += accent * minorLine * (0.06 + wetness * 0.05);
        meatColor += accent * majorLine * (0.18 + wetness * 0.12);
        meatColor += accent * ripple * (0.28 + wetness * 0.25);

        // Central Vault plaza highlight ring on deck
        float centerDist = length(vWorldPos.xz);
        float vaultRing = smoothstep(0.18, 0.0, abs(centerDist - 4.2));
        meatColor += mix(vec3(1.0, 0.76, 0.15), meltdownCol, uMeltdown) * vaultRing * 0.45;

        // Cyberspace layer: deep void + crisp neon holographic matrix + data pulse
        vec3 cyberBase = vec3(0.008, 0.014, 0.03);
        float dataPulse = 0.5 + 0.5 * sin(vWorldPos.x * 0.35 - uTime * 3.0 + vWorldPos.z * 0.15);
        vec3 cyberColor = cyberBase;
        cyberColor += accent * minorLine * 0.26;
        cyberColor += accent * majorLine * (0.58 + 0.22 * dataPulse);
        cyberColor += vec3(0.0, 1.0, 0.85) * vaultRing * 0.55;

        // Sweeping holographic scanline wave during Meatspace <-> Cyberspace transition
        float waveDist = abs(vWorldPos.x - uScanWavePos);
        float transitionActive = sin(uCyberBlend * 3.14159265);
        float scanWave = smoothstep(3.2, 0.0, waveDist) * transitionActive;
        float scanBand = 0.5 + 0.5 * sin(vWorldPos.z * 14.0 + uTime * 22.0);

        vec3 finalCol = mix(meatColor, cyberColor, uCyberBlend);
        finalCol += mix(cyanCol, vec3(1.0), 0.45) * scanWave * (0.85 + 0.35 * scanBand);

        // Subtle outer vignette near arena perimeter
        vec2 edge = abs(vUv - 0.5) * 2.0;
        float borderGlow = smoothstep(0.94, 1.0, max(edge.x, edge.y));
        finalCol += accent * borderGlow * 0.45;

        gl_FragColor = vec4(finalCol, 1.0);
      }
    `,
    depthWrite: true,
  });
}

/**
 * 2. Unified Meatspace <-> Cyberspace Building / Structure Shader (InstancedMesh compatible).
 */
export function createCyberStructureMaterial(
  shared: CyberSharedUniforms
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uCyberBlend: shared.uCyberBlend,
      uMeltdown: shared.uMeltdown,
      uScanWavePos: shared.uScanWavePos,
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec3 vColor;

      void main() {
        vUv = uv;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(0.0, 0.94, 1.0);
        #endif

        vec4 localPos = vec4(position, 1.0);
        vec3 transformedNormal = normal;
        #ifdef USE_INSTANCING
          localPos = instanceMatrix * localPos;
          transformedNormal = mat3(instanceMatrix) * transformedNormal;
        #endif

        vec4 worldPos = modelMatrix * localPos;
        vWorldPos = worldPos.xyz;
        vNormal = normalize(mat3(modelMatrix) * transformedNormal);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uCyberBlend;
      uniform float uMeltdown;
      uniform float uScanWavePos;

      varying vec3 vWorldPos;
      varying vec3 vNormal;
      varying vec2 vUv;
      varying vec3 vColor;

      void main() {
        vec3 n = normalize(vNormal);
        vec3 lightDir = normalize(vec3(0.45, 0.85, 0.35));
        float ndotl = max(dot(n, lightDir), 0.0);

        vec3 meltdownTint = vec3(1.0, 0.25, 0.08);
        vec3 accent = mix(vColor, meltdownTint, uMeltdown * 0.65);

        // Meatspace obsidian architectural facade with procedural lit window strips
        vec3 obsidian = vec3(0.045, 0.058, 0.088) * (0.45 + 0.55 * ndotl);
        float isSide = 1.0 - abs(n.y);
        float floorBand = step(0.62, fract(vWorldPos.y * 1.15));
        float windowCol = step(0.32, fract((vWorldPos.x + vWorldPos.z) * 0.9));
        float windowMask = isSide * floorBand * windowCol * step(0.45, vWorldPos.y);

        // Edge highlight along UV borders (bevel / architectural neon trim)
        vec2 edgeDist = min(vUv, 1.0 - vUv);
        float edge = 1.0 - smoothstep(0.02, 0.075, min(edgeDist.x, edgeDist.y));

        vec3 meatColor = obsidian;
        meatColor += accent * windowMask * 0.32;
        meatColor += accent * edge * (0.28 + 0.25 * n.y);

        // Cyberspace translucent holographic wireframe with scrolling data lines
        float wire = 1.0 - smoothstep(0.02, 0.06, min(edgeDist.x, edgeDist.y));
        float scanLine = 0.5 + 0.5 * sin(vWorldPos.y * 12.0 - uTime * 6.0);
        vec3 cyberColor = vec3(0.015, 0.03, 0.06) + accent * (wire * 0.95 + scanLine * 0.16);

        // Holographic scanline dissolve wave
        float waveDist = abs(vWorldPos.x - uScanWavePos);
        float transitionActive = sin(uCyberBlend * 3.14159265);
        float waveGlow = smoothstep(2.6, 0.0, waveDist) * transitionActive;

        vec3 finalCol = mix(meatColor, cyberColor, uCyberBlend);
        finalCol += vec3(0.4, 0.98, 1.0) * waveGlow * 1.25;

        float alpha = mix(1.0, 0.42 + wire * 0.52, uCyberBlend);
        gl_FragColor = vec4(finalCol, alpha);
      }
    `,
    transparent: true,
    depthWrite: true,
  });
}

/**
 * 3. Pulsing Fiber-Optic Conduit Packet Beam Shader (Single merged BufferGeometry draw call).
 */
export function createConduitMaterial(
  shared: CyberSharedUniforms
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uCyberBlend: shared.uCyberBlend,
      uMeltdown: shared.uMeltdown,
    },
    vertexShader: /* glsl */ `
      attribute vec3 aColor;
      attribute float aPhase;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vPhase;

      void main() {
        vUv = uv;
        vColor = aColor;
        vPhase = aPhase;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uCyberBlend;
      uniform float uMeltdown;

      varying vec2 vUv;
      varying vec3 vColor;
      varying float vPhase;

      void main() {
        // Cross-section core glow (vUv.y in 0..1 across ribbon width)
        float center = 1.0 - abs(vUv.y * 2.0 - 1.0);
        float core = pow(max(center, 1e-4), 1.8);

        // Bidirectional pulsing packet trains along conduit length (vUv.x)
        float speed = mix(0.85, 2.2, uCyberBlend);
        float pulseA = smoothstep(0.65, 1.0, sin((vUv.x * 18.0 - uTime * speed * 4.0) + vPhase));
        float pulseB = smoothstep(0.75, 1.0, sin((-vUv.x * 12.0 - uTime * speed * 3.0) + vPhase * 1.7));
        float packets = max(pulseA, pulseB * 0.7);

        vec3 baseCol = mix(vColor, vec3(1.0, 0.35, 0.1), uMeltdown * 0.45);
        float intensity = mix(0.32, 1.15, uCyberBlend);
        vec3 col = baseCol * core * (intensity + packets * 1.35);

        float alpha = core * mix(0.38, 0.92, uCyberBlend) + packets * 0.35;
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/**
 * 4. Expanding 3D Shockwave Ring Shader (EMP Overload / Zero-Day Hijack / Packet Sniffer).
 */
export function createShockwaveMaterial(
  shared: CyberSharedUniforms
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
    },
    vertexShader: /* glsl */ `
      attribute float aProgress;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vProgress;

      void main() {
        vUv = uv;
        vProgress = aProgress;
        #ifdef USE_INSTANCING_COLOR
          vColor = instanceColor;
        #else
          vColor = vec3(0.0, 0.94, 1.0);
        #endif

        vec4 localPos = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          localPos = instanceMatrix * localPos;
        #endif
        gl_Position = projectionMatrix * modelViewMatrix * localPos;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      varying vec2 vUv;
      varying vec3 vColor;
      varying float vProgress;

      void main() {
        vec2 centered = vUv * 2.0 - 1.0;
        float r = length(centered);
        if (r > 1.0) discard;

        float ringPos = vProgress;
        float thickness = mix(0.16, 0.04, vProgress);
        float ring = smoothstep(thickness, 0.0, abs(r - ringPos));
        float innerGlow = smoothstep(ringPos, ringPos * 0.55, r) * 0.22 * (1.0 - vProgress);

        float angle = atan(centered.y, centered.x);
        float glitch = 0.8 + 0.2 * sin(angle * 16.0 + uTime * 18.0);

        float fade = (1.0 - vProgress) * (1.0 - vProgress * 0.35);
        float alpha = (ring * glitch + innerGlow) * fade;
        if (alpha < 0.01) discard;

        vec3 col = vColor * (1.2 + ring * 0.8);
        gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/**
 * 5. Vault Exfiltration Progress Ring Shader (live uProgress 0..1 + team color).
 */
export function createVaultExfilRingMaterial(
  shared: CyberSharedUniforms
): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: shared.uTime,
      uProgress: { value: 0 },
      uColor: { value: new THREE.Color(0xffb800) },
    },
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() {
        vUv = uv;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      uniform float uTime;
      uniform float uProgress;
      uniform vec3 uColor;
      varying vec2 vUv;

      void main() {
        vec2 c = vUv * 2.0 - 1.0;
        float r = length(c);
        float ringMask = smoothstep(0.98, 0.92, r) * smoothstep(0.68, 0.74, r);
        if (ringMask < 0.01) discard;

        // Angle normalized [0..1] starting at top
        float angle = fract((atan(c.y, c.x) / 6.2831853) + 0.25);
        float filled = step(angle, max(uProgress, 0.001));
        float pulse = 0.75 + 0.25 * sin(uTime * 5.0 - r * 10.0);

        vec3 trackCol = vec3(0.18, 0.24, 0.34);
        vec3 col = mix(trackCol, uColor * (1.25 * pulse), filled);
        float alpha = ringMask * mix(0.32, 0.92, filled);
        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });
}

/**
 * 6. Instanced 3D Billboard Health & Firewall/Shield Bar Shader (1 draw call for all bars).
 */
export function createHealthBarMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      attribute vec3 aOffset;
      attribute vec2 aBarSize;
      attribute float aHpRatio;
      attribute float aShieldRatio;
      attribute vec3 aTeamColor;

      varying vec2 vUv;
      varying float vHpRatio;
      varying float vShieldRatio;
      varying vec3 vTeamColor;

      void main() {
        vUv = uv;
        vHpRatio = aHpRatio;
        vShieldRatio = aShieldRatio;
        vTeamColor = aTeamColor;

        // Camera-facing billboard in view space
        vec4 mvCenter = modelViewMatrix * vec4(aOffset, 1.0);
        mvCenter.xy += position.xy * aBarSize;
        gl_Position = projectionMatrix * mvCenter;
      }
    `,
    fragmentShader: /* glsl */ `
      precision highp float;
      varying vec2 vUv;
      varying float vHpRatio;
      varying float vShieldRatio;
      varying vec3 vTeamColor;

      void main() {
        // Hide unused slots cleanly
        if (vHpRatio < 0.0) discard;

        // Top 35% = Firewall / Shield bar, Bottom 65% = HP bar
        bool isShieldRow = vUv.y > 0.65;
        vec3 bg = vec3(0.05, 0.07, 0.12);
        vec3 col = bg;
        float alpha = 0.75;

        if (isShieldRow) {
          if (vShieldRatio > 0.001 && vUv.x <= vShieldRatio) {
            col = vec3(0.35, 0.85, 1.0);
            alpha = 0.95;
          } else if (vShieldRatio <= 0.001) {
            discard;
          }
        } else {
          if (vUv.x <= vHpRatio) {
            col = vTeamColor;
            alpha = 0.96;
          }
        }

        // Crisp 1px-like border
        float border = step(0.95, max(abs(vUv.x * 2.0 - 1.0), abs(vUv.y * 2.0 - 1.0)));
        col = mix(col, vec3(0.25, 0.35, 0.48), border * 0.5);

        gl_FragColor = vec4(col, alpha);
      }
    `,
    transparent: true,
    depthWrite: false,
    depthTest: true,
  });
}
