/**
 * Wind-blown snow streaks that whip past the player at speed: thin additive
 * ribbons in a slab round the player's seal, aligned with its direction of
 * travel and drifting a little across the track. One instanced draw; the CPU
 * only feeds the player's frame and speed (frameShared) and a travel counter.
 * Invisible below ~11 m/s, strongest at full boost.
 */
import { useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { AdditiveBlending, Color, InstancedBufferAttribute, InstancedMesh, PlaneGeometry, ShaderMaterial, Vector3 } from 'three';
import { lookZone } from '../look/Lighting';
import { frameShared } from '../shared';
import { useSkyQuality } from '../sky/quality';

const PLAYER = 0;
const SLAB = 46; // metres along travel

export function WindStreaks({ tint = '#ffffff' }: { tint?: string }) {
  const q = useSkyQuality();
  const { mesh, mat } = useMemo(() => {
    const n = q.windStreaks;
    // x runs along the streak (0 = head, 1 = tail), y across it
    const geo = new PlaneGeometry(1, 1, 1, 1).translate(0.5, 0, 0);
    const seeds = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) {
      seeds[i * 4] = Math.random(); seeds[i * 4 + 1] = Math.random(); seeds[i * 4 + 2] = Math.random(); seeds[i * 4 + 3] = Math.random();
    }
    geo.setAttribute('aSeed', new InstancedBufferAttribute(seeds, 4));
    const mat = new ShaderMaterial({
      name: 'weather-wind-streaks',
      transparent: true,
      depthWrite: false,
      fog: false,
      blending: AdditiveBlending,
      uniforms: {
        uOrigin: { value: new Vector3() },
        uFwd: { value: new Vector3(0, 0, 1) },
        uRight: { value: new Vector3(1, 0, 0) },
        uUp: { value: new Vector3(0, 1, 0) },
        uTravel: { value: 0 },
        uAmt: { value: 0 },
        uColor: { value: new Color(tint) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform vec3 uOrigin, uFwd, uRight, uUp;
        uniform float uTravel, uAmt;
        varying float vA; varying float vX; varying float vY;
        void main() {
          float L = ${SLAB.toFixed(1)};
          // streaks start ahead and rush back past the seal
          float along = mod(aSeed.x * L - uTravel * (0.8 + 0.5 * aSeed.w), L) - 8.0;
          float side = aSeed.y < 0.5 ? -1.0 : 1.0;
          float lat = side * (0.8 + fract(aSeed.y * 2.0) * 9.0);
          // gusts push them across the track
          lat += sin(along * 0.12 + aSeed.z * 20.0) * 0.8 - along * 0.06;
          float h = 0.15 + aSeed.z * aSeed.z * 3.2;
          vec3 center = uOrigin + uFwd * along + uRight * lat + uUp * h;
          vec3 dir = normalize(uFwd + uRight * 0.06);
          float len = (1.4 + aSeed.w * 3.2) * (0.6 + 0.6 * uAmt);
          vec3 toCam = normalize(cameraPosition - center);
          vec3 across = normalize(cross(dir, toCam));
          float width = 0.018 + aSeed.z * 0.03;
          vec3 w = center + dir * (position.x * len) + across * (position.y * width);
          gl_Position = projectionMatrix * viewMatrix * vec4(w, 1.0);
          vX = position.x;
          vY = position.y * 2.0;
          // fade in far ahead, out before they reach the camera (it rides behind the seal)
          vA = smoothstep(-6.0, -0.5, along) * (1.0 - smoothstep(L - 18.0, L - 8.0, along)) * uAmt * (0.4 + 0.6 * aSeed.z);
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        varying float vA; varying float vX; varying float vY;
        void main() {
          // bright head, long soft tail, soft edges
          float a = vA * (1.0 - vX) * (1.0 - vX) * smoothstep(1.0, 0.2, abs(vY));
          if (a < 0.003) discard;
          gl_FragColor = vec4(uColor * a * 0.9, a);
          #include <colorspace_fragment>
        }`,
    });
    const mesh = new InstancedMesh(geo, mat, n);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    return { mesh, mat };
  }, [q, tint]);

  const tmp = useMemo(() => ({ travel: 0 }), []);
  useFrame((_, dt) => {
    const speed = frameShared.speed[PLAYER] ?? 0;
    const u = mat.uniforms;
    const amt = Math.min(1, Math.max(0, (speed - 11) / 13)) * (1 - lookZone.inside);
    u.uAmt!.value += (amt - u.uAmt!.value) * Math.min(1, dt * 4);
    tmp.travel += speed * Math.min(dt, 0.05) * 1.5;
    if (tmp.travel > 1e5) tmp.travel -= 1e5;
    u.uTravel!.value = tmp.travel;
    const p = frameShared.pos, f = frameShared.fwd, r = frameShared.right, up = frameShared.up;
    (u.uOrigin!.value as Vector3).set(p[0]!, p[1]!, p[2]!);
    (u.uFwd!.value as Vector3).set(f[0]!, f[1]!, f[2]!).normalize();
    (u.uRight!.value as Vector3).set(r[0]!, r[1]!, r[2]!).normalize();
    (u.uUp!.value as Vector3).set(up[0]!, up[1]!, up[2]!).normalize();
    mesh.visible = u.uAmt!.value > 0.01;
  });
  return <primitive object={mesh} />;
}
