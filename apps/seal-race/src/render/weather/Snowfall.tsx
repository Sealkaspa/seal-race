/**
 * Falling snow in two layers that follow the camera: a near layer of bigger,
 * soft flakes and a far layer of fine ones. Each layer is one pooled GPU
 * points draw: flakes live in a box that wraps round the camera in the vertex
 * shader, so nothing is spawned or moved on the CPU. Snow stops inside tunnels.
 */
import { useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { AdditiveBlending, BufferGeometry, Color, Float32BufferAttribute, NormalBlending, Points, ShaderMaterial } from 'three';
import type { PerspectiveCamera } from 'three';
import { lookZone } from '../look/Lighting';
import { FOG_GLSL, fogUniforms, skyTime } from '../sky/common';
import { useSkyQuality } from '../sky/quality';
import type { SkyPreset } from '../sky/presets';

interface LayerDef { count: number; box: number; size: number; opacity: number; fall: number; sway: number; additive: boolean }

function snowLayer(def: LayerDef, preset: SkyPreset, seed: number): Points {
  const n = def.count;
  const seeds = new Float32Array(n * 4);
  let s = seed * 9301 + 49297;
  const rnd = () => { s = (s * 9301 + 49297) % 233280; return s / 233280; };
  for (let i = 0; i < n; i++) {
    seeds[i * 4] = rnd(); seeds[i * 4 + 1] = rnd(); seeds[i * 4 + 2] = rnd(); seeds[i * 4 + 3] = rnd();
  }
  const geo = new BufferGeometry();
  // three needs a position attribute; the shader only uses the seeds
  geo.setAttribute('position', new Float32BufferAttribute(new Float32Array(n * 3), 3));
  geo.setAttribute('aSeed', new Float32BufferAttribute(seeds, 4));
  const mat = new ShaderMaterial({
    name: 'weather-snow',
    transparent: true,
    depthWrite: false,
    fog: false,
    blending: def.additive ? AdditiveBlending : NormalBlending,
    uniforms: {
      uTime: skyTime,
      uBox: { value: def.box },
      uSize: { value: def.size },
      uPx: { value: 600 },
      uFall: { value: def.fall * preset.snow.fall },
      uWind: { value: preset.snow.wind },
      uSway: { value: def.sway },
      uOpacity: { value: def.opacity * preset.snow.opacity },
      uColor: { value: new Color('#f4f8ff') },
      ...fogUniforms(),
    },
    vertexShader: /* glsl */ `
      attribute vec4 aSeed;
      uniform float uTime, uBox, uSize, uPx, uFall, uSway;
      uniform vec2 uWind;
      varying float vFade; varying float vDist;
      void main() {
        float t = uTime;
        float sp = 0.7 + 0.6 * aSeed.w;
        vec3 p = aSeed.xyz * uBox;
        p.y -= t * uFall * sp;
        p.x += t * uWind.x * sp + sin(t * (0.6 + aSeed.w) + aSeed.x * 40.0) * uSway;
        p.z += t * uWind.y * sp + cos(t * (0.5 + aSeed.z) + aSeed.y * 40.0) * uSway;
        // wrap the flake into the box round the camera
        vec3 rel = mod(p - cameraPosition + uBox * 0.5, uBox) - uBox * 0.5;
        vec3 w = cameraPosition + rel;
        vec4 mv = viewMatrix * vec4(w, 1.0);
        gl_Position = projectionMatrix * mv;
        float d = -mv.z;
        vDist = d;
        // fade at the box edge (no popping) and right at the lens
        vFade = (1.0 - smoothstep(uBox * 0.36, uBox * 0.5, length(rel))) * smoothstep(0.6, 2.2, d);
        gl_PointSize = clamp(uSize * (0.6 + 0.8 * aSeed.w) * uPx / max(d, 0.1), 0.0, 48.0);
        if (d <= 0.0) vFade = 0.0;
      }`,
    fragmentShader: /* glsl */ `
      uniform float uOpacity;
      uniform vec3 uColor;
      varying float vFade; varying float vDist;
      ${FOG_GLSL}
      void main() {
        vec2 c = gl_PointCoord - 0.5;
        float r = length(c);
        float a = smoothstep(0.5, 0.08, r) * vFade * uOpacity;
        if (a < 0.004) discard;
        vec3 col = mix(uColor, uFogColor, skyFogAmt(vDist) * 0.6);
        gl_FragColor = vec4(col, a);
        #include <colorspace_fragment>
      }`,
  });
  const pts = new Points(geo, mat);
  pts.frustumCulled = false;
  pts.renderOrder = 1;
  return pts;
}

export function Snowfall({ preset }: { preset: SkyPreset }) {
  const q = useSkyQuality();
  const camera = useThree((s) => s.camera) as PerspectiveCamera;
  const size = useThree((s) => s.size);
  const dpr = useThree((s) => s.viewport.dpr);
  const layers = useMemo(() => {
    const dens = preset.snow.density;
    return [
      snowLayer({ count: Math.round(q.snowNear * dens), box: 26, size: 0.07, opacity: 0.9, fall: 1.4, sway: 0.5, additive: false }, preset, 1),
      snowLayer({ count: Math.round(q.snowFar * dens), box: 120, size: 0.16, opacity: 0.55, fall: 2.2, sway: 1.2, additive: false }, preset, 2),
    ];
  }, [q, preset]);
  useFrame(() => {
    // pixels per metre at 1 m: drawing-buffer height / (2 tan(fov/2))
    const px = (size.height * dpr) / (2 * Math.tan((camera.fov * Math.PI) / 360));
    const inside = 1 - lookZone.inside;
    for (const l of layers) {
      const m = l.material as ShaderMaterial;
      m.uniforms.uPx!.value = px;
      l.visible = inside > 0.02;
    }
  });
  return (
    <>
      {layers.map((l, i) => <primitive key={i} object={l} />)}
    </>
  );
}
