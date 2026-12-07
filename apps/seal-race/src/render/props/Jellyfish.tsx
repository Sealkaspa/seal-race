/**
 * Glowing jellyfish over the underwater tube, in the water above its glass arc (where the in-tube
 * camera sees them), always OUTSIDE the glass.
 * Procedural: a bell (half sphere, 24 x 12, wavy rim) and 6 thin tentacle
 * ribbons (10 segments each), one shared geometry in one InstancedMesh
 * (~700 tris each). See-through and glowing: additive, no depth write, a
 * fresnel rim and an inner core glow; mostly teal #5FFBF1, a few soft pink
 * #FF9AD5 and pale gold #FFC56B. All motion is in the vertex shader: the bell
 * pulses (squash and stretch, 1.5-2.5 s), the tentacles trail with a delayed
 * sine, and each drifts slowly round its home. Within 6 m of the player's
 * seal a jellyfish glows brighter for about a second.
 */
import { useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, BufferGeometry, Color, DoubleSide, Float32BufferAttribute, InstancedBufferAttribute, InstancedMesh, Matrix4, Quaternion,
  ShaderMaterial, Vector3,
} from 'three';
import { LOOK_TIME } from '../look/materials';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';

const SEG_U = 24, SEG_V = 12, TENTACLES = 6, TSEG = 10;

/** Bell of radius 1 (rim at y = 0, top at y = 1) plus tentacle ribbons hanging to y = -2.2. */
function jellyGeometry(): BufferGeometry {
  const pos: number[] = [], part: number[] = [], idx: number[] = [];
  // bell: aPart.x = 0, aPart.y = 1 - polar (0 at the rim, 1 at the top)
  for (let j = 0; j <= SEG_V; j++) {
    const v = j / SEG_V;
    const th = (v * Math.PI) / 2;
    for (let i = 0; i <= SEG_U; i++) {
      const ph = (i / SEG_U) * Math.PI * 2;
      // wavy rim: scallops near the rim only
      const wave = 1 + Math.sin(ph * 8) * 0.06 * (1 - v);
      const r = Math.cos(th) * wave;
      pos.push(Math.cos(ph) * r, Math.sin(th) * 0.85 - (1 - v) * Math.sin(ph * 8) * 0.04, Math.sin(ph) * r);
      part.push(0, v);
    }
  }
  for (let j = 0; j < SEG_V; j++) {
    for (let i = 0; i < SEG_U; i++) {
      const a = j * (SEG_U + 1) + i, b = a + SEG_U + 1;
      idx.push(a, b, a + 1, a + 1, b, b + 1);
    }
  }
  // tentacles: aPart.x = 1, aPart.y = 0 at the rim .. 1 at the tip; ribbons facing out
  for (let t = 0; t < TENTACLES; t++) {
    const ph = (t / TENTACLES) * Math.PI * 2 + 0.3;
    const cx = Math.cos(ph) * 0.55, cz = Math.sin(ph) * 0.55;
    const tx = -Math.sin(ph) * 0.045, tz = Math.cos(ph) * 0.045;
    const base = pos.length / 3;
    for (let k = 0; k <= TSEG; k++) {
      const v = k / TSEG;
      const w = 1 - v * 0.7;
      const y = -v * 2.2;
      pos.push(cx - tx * w, y, cz - tz * w, cx + tx * w, y, cz + tz * w);
      part.push(1, v, 1, v);
    }
    for (let k = 0; k < TSEG; k++) {
      const a = base + k * 2;
      idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new Float32BufferAttribute(pos, 3));
  g.setAttribute('aPart', new Float32BufferAttribute(part, 2));
  g.setIndex(idx);
  return g;
}

const VERT = /* glsl */ `
attribute vec2 aPart;
attribute vec4 iJelly;   // phase, pulse period, glow boost, size
attribute vec3 iColor;
uniform float uTime;
varying vec2 vPart;
varying vec3 vColor;
varying float vGlow;
varying vec3 vN;
varying vec3 vV;
varying float vFade;
void main() {
  float ph = iJelly.x;
  float per = iJelly.y;
  float pulse = sin(uTime * 6.2832 / per + ph * 6.2832);
  vec3 p = position;
  if (aPart.x < 0.5) {
    // bell: squash and stretch
    p.xz *= 1.0 + 0.12 * pulse;
    p.y *= 1.0 - 0.14 * pulse;
  } else {
    // tentacles trail the bell with a delayed sine, more at the tips
    float t = aPart.y;
    float lag = sin(uTime * 6.2832 / per + ph * 6.2832 - t * 2.6);
    p.x += lag * 0.22 * t + sin(uTime * 0.7 + ph * 9.0 + t * 3.0) * 0.1 * t;
    p.z += cos(uTime * 6.2832 / per + ph * 4.0 - t * 2.2) * 0.18 * t;
    p.y *= 1.0 + 0.08 * pulse;
  }
  // slow drift round the home position (local units are scaled by the instance matrix)
  // small, so a jellyfish over the tube never sinks into the glass
  vec3 drift = vec3(sin(uTime * 0.11 + ph * 6.0) * 0.8, sin(uTime * 0.17 + ph * 3.0) * 0.25, cos(uTime * 0.09 + ph * 5.0) * 0.8);
  vec4 wp = modelMatrix * instanceMatrix * vec4(p, 1.0);
  wp.xyz += drift;
  vec4 mv = viewMatrix * wp;
  gl_Position = projectionMatrix * mv;
  vPart = aPart;
  vColor = iColor;
  vGlow = iJelly.z;
  vN = normalize(mat3(viewMatrix) * mat3(modelMatrix) * mat3(instanceMatrix) * normalize(position + vec3(0.0, 0.2, 0.0)));
  vV = normalize(-mv.xyz);
  vFade = exp(-length(mv.xyz) * 0.02);
}`;

const FRAG = /* glsl */ `
varying vec2 vPart;
varying vec3 vColor;
varying float vGlow;
varying vec3 vN;
varying vec3 vV;
varying float vFade;
void main() {
  float a;
  if (vPart.x < 0.5) {
    // clamp: interpolated normals can give |dot| a hair over 1, and pow() of a negative is NaN (black bloom blocks)
    float fres = pow(clamp(1.0 - abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0), 2.2);
    // inner core glow toward the top of the bell, a bright rim, faint body
    float core = smoothstep(0.3, 1.0, vPart.y) * 0.55;
    a = 0.12 + fres * 0.9 + core;
  } else {
    a = 0.55 * (1.0 - vPart.y);
  }
  vec3 c = vColor * a * (1.0 + vGlow * 1.6) * vFade;
  gl_FragColor = vec4(c, 1.0);
}`;

export interface JellySpot { pos: Vector3; size: number }

export function Jellyfish({ spots, seed = 5 }: { spots: JellySpot[]; seed?: number }) {
  const setup = useMemo(() => {
    const geo = jellyGeometry();
    const n = Math.max(1, spots.length);
    const jelly = new Float32Array(n * 4), color = new Float32Array(n * 3);
    let a = seed;
    const r = () => { a = (a * 16807) % 2147483647; return a / 2147483647; };
    const teal = new Color('#5ffbf1'), pink = new Color('#ff9ad5'), gold = new Color('#ffc56b');
    spots.forEach((s, i) => {
      jelly.set([r(), 1.5 + r(), 0, s.size], i * 4);
      const v = r();
      const c = (v < 0.72 ? teal : v < 0.88 ? pink : gold).clone().multiplyScalar(1.4);
      color.set([c.r, c.g, c.b], i * 3);
    });
    geo.setAttribute('iJelly', new InstancedBufferAttribute(jelly, 4));
    geo.setAttribute('iColor', new InstancedBufferAttribute(color, 3));
    const mat = new ShaderMaterial({
      vertexShader: VERT, fragmentShader: FRAG, uniforms: { uTime: LOOK_TIME },
      transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide,
    });
    mat.name = 'jellyfish';
    const mesh = new InstancedMesh(geo, mat, n);
    mesh.count = spots.length;
    const q = new Quaternion();
    spots.forEach((s, i) => mesh.setMatrixAt(i, new Matrix4().compose(s.pos, q.setFromAxisAngle(new Vector3(0, 1, 0), r() * 6.28), new Vector3(s.size, s.size, s.size))));
    mesh.computeBoundingSphere();
    if (mesh.boundingSphere) mesh.boundingSphere.radius += 4;
    mesh.renderOrder = 6;
    mesh.name = 'jellyfish';
    return { mesh, jelly, glow: new Float32Array(n) };
  }, [spots, seed]);

  useFrame((_, dt) => {
    // a jellyfish near the player's seal glows brighter for about a second
    const o = PLAYER_SEAT * 3;
    const px = frameShared.pos[o]!, py = frameShared.pos[o + 1]!, pz = frameShared.pos[o + 2]!;
    let dirty = false;
    spots.forEach((s, i) => {
      const near = (s.pos.x - px) ** 2 + (s.pos.y - py) ** 2 + (s.pos.z - pz) ** 2 < 36;
      const g = near ? 1 : Math.max(0, setup.glow[i]! - dt);
      if (g !== setup.glow[i]) { setup.glow[i] = g; setup.jelly[i * 4 + 2] = g; dirty = true; }
    });
    if (dirty) (setup.mesh.geometry.getAttribute('iJelly') as InstancedBufferAttribute).needsUpdate = true;
  });
  return <primitive object={setup.mesh} />;
}
