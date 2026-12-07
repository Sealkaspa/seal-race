/**
 * Distant birds: small flocks gliding in wide loops over the valley, wings
 * flapping in bursts. One instanced draw; flight paths and flapping run in the
 * vertex shader (no per-frame CPU work).
 */
import { useMemo } from 'react';
import { BufferGeometry, Color, DoubleSide, Float32BufferAttribute, InstancedBufferAttribute, InstancedMesh, ShaderMaterial } from 'three';
import { FOG_GLSL, fogUniforms, skyTime } from '../sky/common';
import type { TrackExtent } from '../sky/common';
import { useSkyQuality } from '../sky/quality';
import type { TrackPath } from '../trackPath';

function birdGeometry(): BufferGeometry {
  // gull-like silhouette, nose +Z, span 2 m; aWing = 0 at the body, 1 at the wing tip
  const p = [
    // left wing (inner, outer)
    0, 0, 0.22, -0.45, 0.03, 0.02, 0, 0, -0.18,
    -0.45, 0.03, 0.02, -1.0, -0.02, -0.16, -0.42, 0.02, -0.12,
    // right wing
    0, 0, 0.22, 0, 0, -0.18, 0.45, 0.03, 0.02,
    0.45, 0.03, 0.02, 0.42, 0.02, -0.12, 1.0, -0.02, -0.16,
    // body + tail
    0, 0.02, 0.42, -0.07, 0, -0.1, 0.07, 0, -0.1,
    -0.07, 0, -0.1, -0.12, 0, -0.42, 0.12, 0, -0.42,
  ];
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(p, 3));
  const wing: number[] = [];
  for (let i = 0; i < p.length; i += 3) wing.push(Math.min(1, Math.abs(p[i]!)));
  g.setAttribute('aWing', new Float32BufferAttribute(wing, 1));
  return g;
}

export function Birds({ path, ext, amount, color = '#4a5878' }: { path: TrackPath; ext: TrackExtent; amount: number; color?: string }) {
  const q = useSkyQuality();
  const n = Math.max(0, Math.round(q.birds * amount));
  const mesh = useMemo(() => {
    if (n === 0) return null;
    const geo = birdGeometry();
    // flocks spread along the course, off to the sides of the track, well above it
    const flocks = Math.max(1, Math.round(n / 7));
    const fc = new Float32Array(n * 4); // flock centre xyz, loop radius
    const fp = new Float32Array(n * 4); // phase, angular speed, offset across, offset up
    for (let i = 0; i < n; i++) {
      const f = i % flocks;
      const s = path.s0 + ((f + 0.5) / flocks) * (path.n * path.step);
      const k = Math.min(path.n - 1, Math.max(0, Math.round((s - path.s0) / path.step)));
      const side = f % 2 === 0 ? 1 : -1;
      const px = path.pos[k * 3]!, py = path.pos[k * 3 + 1]!, pz = path.pos[k * 3 + 2]!;
      // away from the track, out toward the valley
      const ax = px - ext.center.x, az = pz - ext.center.z;
      const al = Math.hypot(ax, az) || 1;
      const out = 90 + (f * 37) % 70;
      fc[i * 4] = px + (ax / al) * out * side + (f % 3 - 1) * 40;
      fc[i * 4 + 1] = py + 32 + (f * 13) % 25;
      fc[i * 4 + 2] = pz + (az / al) * out * side;
      fc[i * 4 + 3] = 40 + (f * 17) % 35;
      const j = Math.floor(i / flocks);
      fp[i * 4] = f * 1.7 + j * 0.06;
      fp[i * 4 + 1] = (0.09 + (f % 3) * 0.02) * (f % 2 === 0 ? 1 : -1);
      fp[i * 4 + 2] = (j % 2 === 0 ? 1 : -1) * Math.ceil(j / 2) * 2.6;
      fp[i * 4 + 3] = Math.ceil(j / 2) * 0.9 + Math.random() * 1.2;
    }
    geo.setAttribute('aFlock', new InstancedBufferAttribute(fc, 4));
    geo.setAttribute('aPhase', new InstancedBufferAttribute(fp, 4));
    const mat = new ShaderMaterial({
      name: 'weather-birds',
      fog: false,
      uniforms: { uTime: skyTime, uColor: { value: new Color(color) }, ...fogUniforms() },
      vertexShader: /* glsl */ `
        attribute float aWing;
        attribute vec4 aFlock, aPhase;
        uniform float uTime;
        varying float vDist; varying float vShade;
        void main() {
          float t = uTime;
          float ang = aPhase.x + t * aPhase.y;
          vec3 c = aFlock.xyz;
          float r = aFlock.w;
          // loop path, a bit of up and down
          vec3 pos = c + vec3(sin(ang) * r, sin(t * 0.21 + aPhase.x) * 4.0, cos(ang) * r * 0.7);
          vec3 vel = normalize(vec3(cos(ang) * r, 0.0, -sin(ang) * r * 0.7) * sign(aPhase.y) + vec3(0.0, 0.0001, 0.0));
          vec3 side = normalize(cross(vec3(0.0, 1.0, 0.0), vel));
          // V formation: trail behind and beside the leader
          pos += side * aPhase.z - vel * abs(aPhase.z) * 1.1 + vec3(0.0, aPhase.w, 0.0);
          // flap in bursts, then glide
          float burst = smoothstep(0.2, 0.6, sin(t * 0.7 + aPhase.x * 3.0));
          float flap = sin(t * 9.0 + aPhase.x * 5.0) * burst;
          vec3 lp = position;
          lp.y += flap * aWing * 0.55 + aWing * 0.12;
          float sc = 1.6;
          vec3 w = pos + (side * -lp.x + vec3(0.0, lp.y, 0.0) + vel * lp.z) * sc;
          vec4 mv = viewMatrix * vec4(w, 1.0);
          vDist = -mv.z;
          vShade = 0.85 + 0.15 * flap * aWing;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vDist; varying float vShade;
        ${FOG_GLSL}
        void main() {
          vec3 col = mix(uColor * vShade, uFogColor, skyFogAmt(vDist) * 0.85);
          gl_FragColor = vec4(col, 1.0);
          #include <colorspace_fragment>
        }`,
      side: DoubleSide,
    });
    const m = new InstancedMesh(geo, mat, n);
    m.frustumCulled = false;
    return m;
  }, [n, path, ext, color]);
  return mesh ? <primitive object={mesh} /> : null;
}
