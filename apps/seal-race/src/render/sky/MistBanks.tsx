/**
 * Drifting mist and fog banks: soft noise bands on open cylinders centred on
 * the camera (always 160–700 m away, so they can never sit in front of the
 * track close to the player). Each band sits between the backdrop rings by
 * radius and fades out inside tunnels.
 */
import { useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { BufferGeometry, Color, DoubleSide, Float32BufferAttribute, Group, ShaderMaterial } from 'three';
import { lookZone } from '../look/Lighting';
import { NOISE_GLSL, skyTime } from './common';
import type { TrackExtent } from './common';
import { useSkyQuality } from './quality';
import type { MistBand, SkyPreset } from './presets';

function bandGeometry(b: MistBand): BufferGeometry {
  const seg = 96;
  const pos: number[] = [], uv: number[] = [], idx: number[] = [];
  const circ = Math.PI * 2 * b.radius;
  for (let i = 0; i <= seg; i++) {
    const t = i / seg, a = t * Math.PI * 2;
    const x = Math.sin(a) * b.radius, z = -Math.cos(a) * b.radius;
    pos.push(x, 0, z, x, b.height, z);
    // u in metres round the band, wrapped at a whole number of noise periods (no seam)
    const u = t * Math.round(circ / 110);
    uv.push(u, 0, u, 1);
    if (i < seg) { const k = i * 2; idx.push(k, k + 2, k + 1, k + 1, k + 2, k + 3); }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

function Band({ band, preset, ext, order, seed }: { band: MistBand; preset: SkyPreset; ext: TrackExtent; order: number; seed: number }) {
  const ref = useRef<Group>(null);
  const { geo, mat } = useMemo(() => {
    const periods = Math.round((Math.PI * 2 * band.radius) / 110);
    const mat = new ShaderMaterial({
      name: 'sky-mist',
      transparent: true,
      depthWrite: false,
      fog: false,
      side: DoubleSide,
      uniforms: {
        uTime: skyTime,
        uColor: { value: new Color(preset.mistColor) },
        uGlow: { value: new Color(preset.glow) },
        uSun: { value: preset.sun },
        uOpacity: { value: band.opacity },
        uDrift: { value: band.drift / 110 },
        uSeed: { value: seed * 17.3 },
        uPeriods: { value: periods },
        uInside: { value: 0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv; varying vec3 vWorld;
        void main() {
          vUv = uv;
          vec4 w = modelMatrix * vec4(position, 1.0);
          vWorld = w.xyz;
          gl_Position = projectionMatrix * viewMatrix * w;
        }`,
      fragmentShader: /* glsl */ `
        uniform float uTime, uOpacity, uDrift, uSeed, uPeriods, uInside;
        uniform vec3 uColor, uGlow, uSun;
        varying vec2 vUv; varying vec3 vWorld;
        ${NOISE_GLSL}
        // noise that tiles every uPeriods units along u (the band closes on itself)
        float tileNoise(vec2 p) {
          vec2 i = floor(p), f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          float x0 = mod(i.x, uPeriods), x1 = mod(i.x + 1.0, uPeriods);
          return mix(mix(skyHash(vec2(x0, i.y) + uSeed), skyHash(vec2(x1, i.y) + uSeed), u.x),
                     mix(skyHash(vec2(x0, i.y + 1.0) + uSeed), skyHash(vec2(x1, i.y + 1.0) + uSeed), u.x), u.y);
        }
        void main() {
          float v = vUv.y;
          float x = vUv.x + uTime * uDrift;
          float n = tileNoise(vec2(x, v * 1.3 + uTime * 0.01)) * 0.6
                  + tileNoise(vec2(x * 2.0 + 3.1, v * 2.6 - uTime * 0.02)) * 0.3
                  + skyNoise(vec2(vUv.x * 4.0 + uTime * uDrift * 3.0, v * 4.0)) * 0.1;
          float profile = smoothstep(0.0, 0.4, v) * (1.0 - smoothstep(0.35, 1.0, v));
          float a = smoothstep(0.3, 0.75, n) * profile * uOpacity * (1.0 - uInside);
          if (a < 0.003) discard;
          vec3 dir = normalize(vWorld - cameraPosition);
          vec3 c = mix(uColor, uGlow, pow(max(dot(dir, uSun), 0.0), 4.0) * 0.45);
          // lit tops, slightly cooler undersides
          c *= 0.94 + 0.1 * v;
          gl_FragColor = vec4(c, a);
          #include <colorspace_fragment>
        }`,
    });
    return { geo: bandGeometry(band), mat };
  }, [band, preset, seed]);
  const baseY = (band.from === 'floor' ? ext.floor : ext.top) + band.y;
  useFrame(({ camera }) => {
    const g = ref.current;
    if (!g) return;
    g.position.set(camera.position.x, baseY, camera.position.z);
    mat.uniforms.uInside!.value = lookZone.inside;
  });
  return (
    <group ref={ref}>
      <mesh geometry={geo} material={mat} frustumCulled={false} renderOrder={order} />
    </group>
  );
}

export function MistBanks({ preset, ext }: { preset: SkyPreset; ext: TrackExtent }) {
  const q = useSkyQuality();
  const radii = preset.rings.map((r) => r.radius).sort((a, b) => a - b);
  const bands = preset.mist.slice(0, q.mistBands);
  return (
    <>
      {bands.map((b, i) => {
        // between the rings: behind a ring = drawn before it
        // (rings are listed far to near and drawn at -9, -7, ...)
        const farther = radii.filter((r) => r > b.radius).length;
        const order = -9.5 + 2 * farther + 0.01 * i;
        return <Band key={i} band={b} preset={preset} ext={ext} order={order} seed={i + 1} />;
      })}
    </>
  );
}
