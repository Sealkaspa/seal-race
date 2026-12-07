/**
 * The code sky: gradient, lavender horizon band, warm glow and crisp HDR sun
 * disc, slowly drifting wispy clouds and a slow daytime aurora. One draw, at
 * the far plane (depth 1.0, no depth write), after every other opaque object:
 * the depth test (LessEqual against the cleared 1.0) then skips the covered
 * pixels before shading, so the sky shades only where it shows instead of the
 * whole screen. The transparent layers (backdrop rings, mist) still draw over it.
 */
import { useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { BackSide, Color, ShaderMaterial, SphereGeometry, Vector3 } from 'three';
import { NOISE_GLSL, skyTime } from './common';
import { useSkyQuality } from './quality';
import { SKY_PRESETS } from './presets';
import type { SkyPreset } from './presets';

const COLOR_KEYS = ['zenith', 'horizon', 'band', 'glow', 'cloudLit', 'cloudShade', 'auroraA', 'auroraB'] as const;
const NUM_KEYS = ['bandAmt', 'glowAmt', 'disc', 'cloudCover', 'cloudOpacity', 'aurora'] as const;
const UNI: Record<string, string> = {
  zenith: 'uZenith', horizon: 'uHorizon', band: 'uBand', glow: 'uGlow', cloudLit: 'uCloudLit', cloudShade: 'uCloudShade', auroraA: 'uAuroraA', auroraB: 'uAuroraB',
  bandAmt: 'uBandAmt', glowAmt: 'uGlowAmt', disc: 'uDisc', cloudCover: 'uCover', cloudOpacity: 'uCloudOpacity', aurora: 'uAurora',
};
const cA = new Color(), cB = new Color(), cC = new Color();

/** After every opaque object (the opaque list sorts by renderOrder first; transparents are a later list). */
export const SKY_RENDER_ORDER = 1e6;

export function SkyDome({ preset }: { preset: SkyPreset }) {
  const q = useSkyQuality();
  const geo = useMemo(() => new SphereGeometry(2500, 48, 24), []);
  const mat = useMemo(() => new ShaderMaterial({
    name: 'sky-dome',
    side: BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uTime: skyTime,
      uSun: { value: preset.sun },
      uZenith: { value: new Color(preset.zenith) },
      uHorizon: { value: new Color(preset.horizon) },
      uBand: { value: new Color(preset.band) },
      uBandAmt: { value: preset.bandAmt },
      uGlow: { value: new Color(preset.glow) },
      uGlowAmt: { value: preset.glowAmt },
      uDisc: { value: preset.disc },
      uCloudLit: { value: new Color(preset.cloudLit) },
      uCloudShade: { value: new Color(preset.cloudShade) },
      uCover: { value: preset.cloudCover },
      uCloudOpacity: { value: preset.cloudOpacity },
      uCloudSpeed: { value: preset.cloudSpeed },
      uAurora: { value: preset.aurora },
      uAuroraA: { value: new Color(preset.auroraA) },
      uAuroraB: { value: new Color(preset.auroraB) },
      uOct: { value: q.cloudOctaves },
      uRays: { value: q.aurora ? 1 : 0 },
      // POLISH (touch-up, Glacier BONUS vista): 0..1 from fx/vista.tsx while the 'bonus' light zone is on
      uVista: { value: 0 },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        // direction from the eye, so the sun and the bands stay put as the camera moves
        vDir = (modelMatrix * vec4(position, 1.0)).xyz - cameraPosition;
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      uniform vec3 uSun, uZenith, uHorizon, uBand, uGlow, uCloudLit, uCloudShade, uAuroraA, uAuroraB;
      uniform float uBandAmt, uGlowAmt, uDisc, uCover, uCloudOpacity, uCloudSpeed, uAurora, uRays, uVista;
      uniform int uOct;
      varying vec3 vDir;
      ${NOISE_GLSL}
      void main() {
        vec3 d = normalize(vDir);
        float h = clamp(d.y, -0.2, 1.0);
        float sunAmt = max(dot(d, uSun), 0.0);
        vec3 col = mix(uHorizon, uZenith, smoothstep(0.0, 0.7, h));
        col = mix(col, uBand, (1.0 - smoothstep(0.0, 0.12, abs(h - 0.06))) * uBandAmt);
        col = mix(col, uGlow, pow(sunAmt, mix(7.0, 2.6, uVista)) * (1.0 - smoothstep(0.0, 0.5 + 0.35 * uVista, h)) * uGlowAmt);
        // POLISH (bonus vista): a golden-hour band along the whole horizon
        col = mix(col, uGlow, 0.32 * uVista * (1.0 - smoothstep(0.0, 0.3, h)));

        // aurora: slow curtains high in the sky, away from the sun, faint in daylight
        if (uAurora > 0.0 && d.y > 0.08) {
          float az = atan(d.x, -d.z);
          float t = uTime;
          // POLISH (bonus vista): the curtains come down into the race camera's view and burn brighter by day
          float e = 0.42 - 0.17 * uVista + 0.07 * sin(az * 2.0 + t * 0.035) + 0.05 * (skyNoise(vec2(az * 3.0 + t * 0.05, 1.7)) - 0.5);
          float dy = d.y - e;
          // sharp lower edge, long soft fade upward
          float curtain = exp(-dy * dy / (dy < 0.0 ? 0.0012 : 0.02 + 0.04 * uVista));
          float rays = 0.55 + 0.45 * mix(1.0, skyNoise(vec2(az * 38.0 + t * 0.25, 0.0)), uRays);
          float fold = 0.5 + 0.5 * sin(az * 5.0 + t * 0.06 + skyNoise(vec2(az * 6.0, t * 0.03)) * 3.0);
          vec3 ac = mix(uAuroraA, uAuroraB, smoothstep(-0.02, 0.18, dy));
          float away = mix(1.0 - smoothstep(0.2, 0.9, sunAmt), 1.0 - smoothstep(0.6, 0.98, sunAmt), uVista);
          float aur = curtain * rays * (0.35 + 0.65 * fold) * away * smoothstep(0.08, 0.2, d.y);
          col += ac * aur * uAurora;
          // POLISH (bonus vista): by day an additive glow washes out to white on the pale sky; the curtains
          // also tint it toward their own colour so they read as green-teal bands
          col = mix(col, ac * 1.15, clamp(aur * 0.85, 0.0, 0.75) * uVista);
        }

        // clouds: wispy streaks on a sky plane, drifting slowly
        if (d.y > 0.0) {
          vec2 p = d.xz / (d.y + 0.1);
          vec2 drift = vec2(uTime * 0.006, uTime * 0.0025) * uCloudSpeed;
          vec2 q = vec2(p.x * 0.55, p.y * 1.7) + drift;
          float n = skyFbm(q * 1.4, uOct);
          float n2 = skyFbm(q * 3.1 + 7.0 + drift * 0.5, max(uOct - 2, 1));
          float cov = smoothstep(1.0 - uCover, 1.0 - uCover + 0.32, n * 0.75 + n2 * 0.35);
          // thin near the horizon and overhead
          cov *= smoothstep(0.015, 0.12, d.y) * (1.0 - smoothstep(0.55, 0.95, d.y)) * (1.0 - 0.6 * uVista);
          vec3 cc = mix(uCloudShade, uCloudLit, smoothstep(0.35, 0.85, n2));
          // sun-lit edges glow gold near the sun
          cc = mix(cc, uGlow * 1.25, pow(sunAmt, 6.0) * 0.8 * (1.0 - cov * 0.5));
          col = mix(col, cc, cov * uCloudOpacity);
        }

        // crisp HDR sun disc (bloom gives it the glow) + tight halo + soft warm haze
        if (uDisc > 0.0) {
          col += vec3(1.0, 0.97, 0.88) * smoothstep(0.99955, 0.99975, sunAmt) * uDisc;
          col += vec3(1.0, 0.9, 0.7) * pow(sunAmt, 600.0) * 3.0;
          col += vec3(1.0, 0.86, 0.64) * pow(sunAmt, 40.0) * 0.6;
          col += vec3(1.0, 0.84, 0.6) * pow(sunAmt, 8.0) * 0.2;
        } else {
          col += uGlow * pow(sunAmt, 24.0) * 0.35;
        }
        gl_FragColor = vec4(col, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
  }), [preset, q]);
  return <mesh material={mat} geometry={geo} frustumCulled={false} renderOrder={SKY_RENDER_ORDER} />;
}
