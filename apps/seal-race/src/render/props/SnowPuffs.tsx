/**
 * <PineSnowPuffs>: now and then a clump of snow slides off a pine branch and
 * breaks into a soft falling puff. Pooled: one Points draw for every puff,
 * motion computed in the vertex shader from each particle's spawn time, so
 * the CPU only writes the few particles of a new puff (a sub-range upload).
 *
 * Give it the pines' world matrices (the same ones the instanced 'pine' or
 * 'pine-lod' trees use). Puffs only start on trees 12–110 m from the camera
 * and in front of it. Medium quality spawns half as many.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import {
  BufferAttribute, BufferGeometry, Color, NormalBlending, Points, ShaderMaterial, UniformsLib, UniformsUtils, Vector3,
} from 'three';
import type { Matrix4 } from 'three';
import { LOOK_TIME } from '../look/materials';
import { propQuality } from './materials';

const PER_PUFF = 30;
const POOL = 40;
const LIFE = 2.6;

const VERT = /* glsl */ `
uniform float uTime;
uniform float uPx;
uniform vec3 uFall;
attribute vec3 aVel;
attribute vec2 aInfo; // spawn time, size
varying float vA;
#include <fog_pars_vertex>
void main() {
  float t = uTime - aInfo.x;
  vec3 p = position;
  if (t < 0.0 || t > ${LIFE.toFixed(1)}) {
    vA = 0.0;
    gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
    gl_PointSize = 0.0;
    return;
  }
  // drag toward a slow terminal fall, plus a little flutter
  float k = 1.6;
  float e = (1.0 - exp(-k * t)) / k;
  vec3 term = uFall;
  p += aVel * e + term * (t - e);
  p.x += sin(t * 3.0 + aInfo.y * 40.0) * 0.08 * t;
  vec4 mvPosition = modelViewMatrix * vec4(p, 1.0);
  gl_Position = projectionMatrix * mvPosition;
  float grow = 0.55 + 0.9 * smoothstep(0.0, 1.2, t);
  gl_PointSize = aInfo.y * grow * uPx / max(0.5, -mvPosition.z);
  vA = smoothstep(0.0, 0.12, t) * (1.0 - smoothstep(${(LIFE * 0.45).toFixed(2)}, ${LIFE.toFixed(1)}, t));
  #include <fog_vertex>
}`;

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uRim;
uniform float uAlpha;
varying float vA;
#include <fog_pars_fragment>
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d);
  float a = smoothstep(0.5, 0.05, r) * vA * uAlpha;
  if (a < 0.01) discard;
  // a cool blue-grey rim so a puff still reads against the pale sky
  vec3 c = mix(uColor, uRim, smoothstep(0.12, 0.45, r));
  gl_FragColor = vec4(c, a);
  #include <fog_fragment>
}`;

export interface PuffLook {
  /** Terminal drift velocity (m/s): snow falls (default), steam rises. */
  fall?: Vector3;
  color?: string;
  rim?: string;
  alpha?: number;
}

/** One material per pool (pools are few): its own drift and colours, the shared prop clock. */
function puffMaterial(look: PuffLook = {}): ShaderMaterial {
  const m = new ShaderMaterial({
    uniforms: UniformsUtils.merge([UniformsLib.fog, {
      uPx: { value: 800 },
      uColor: { value: new Color(look.color ?? '#f4f8ff') },
      uRim: { value: new Color(look.rim ?? '#a8bcdb') },
      uAlpha: { value: look.alpha ?? 0.92 },
      uFall: { value: (look.fall ?? new Vector3(0.25, -1.1, 0.1)).clone() },
    }]),
    vertexShader: VERT, fragmentShader: FRAG,
    transparent: true, depthWrite: false, fog: true, blending: NormalBlending,
  });
  // the shared prop clock (not merged: keep the same object)
  m.uniforms.uTime = LOOK_TIME;
  return m;
}

function rnd(seed: number): number {
  const x = Math.sin(seed * 12.9898) * 43758.5453;
  return x - Math.floor(x);
}

export interface PuffOpts {
  /** Particles in this puff (at most the pool's per-puff size). */
  count?: number;
  /** Horizontal heading of the spray (radians, atan2(z, x)) and its spread. */
  heading?: number;
  spread?: number;
  /** Outward speed range and vertical speed range (m/s). */
  speed?: [number, number];
  vy?: [number, number];
  /** Particle size range (m). */
  size?: [number, number];
  /** Random start offset radius (m). */
  jitter?: number;
}

/**
 * A pool of soft snow puffs drawn as one Points object (add `pool.points` to
 * the scene). `emit(pos, opts)` reuses the oldest slot and uploads only that
 * puff's particles; motion runs in the shader on the shared prop clock.
 */
export class PuffPool {
  readonly points: Points;
  private pos: BufferAttribute;
  private vel: BufferAttribute;
  private info: BufferAttribute;
  private slot = 0;
  private seed = 1;
  readonly puffs: number;
  readonly perPuff: number;
  constructor(puffs = POOL, perPuff = PER_PUFF, look: PuffLook = {}) {
    this.puffs = puffs;
    this.perPuff = perPuff;
    const n = puffs * perPuff;
    const g = new BufferGeometry();
    this.pos = new BufferAttribute(new Float32Array(n * 3), 3);
    this.vel = new BufferAttribute(new Float32Array(n * 3), 3);
    this.info = new BufferAttribute(new Float32Array(n * 2).fill(-100), 2);
    g.setAttribute('position', this.pos);
    g.setAttribute('aVel', this.vel);
    g.setAttribute('aInfo', this.info);
    this.points = new Points(g, puffMaterial(look));
    this.points.frustumCulled = false;
    this.points.renderOrder = 4;
  }
  /** Keep the point size right for the viewport (call each frame or on resize). */
  setViewport(heightPx: number, dpr: number): void {
    (this.points.material as ShaderMaterial).uniforms.uPx!.value = heightPx * dpr * 0.9;
  }
  emit(o: Vector3, opts: PuffOpts = {}): void {
    const now = LOOK_TIME.value;
    const r = this.seed++;
    const n = Math.min(this.perPuff, opts.count ?? this.perPuff);
    const [s0, s1] = opts.speed ?? [0.25, 1.15];
    const [v0, v1] = opts.vy ?? [-2.0, -0.4];
    const [z0, z1] = opts.size ?? [0.22, 0.6];
    const head = opts.heading ?? rnd(r * 5.7) * Math.PI * 2;
    const spread = opts.spread ?? 1.6;
    const jit = opts.jitter ?? 0.35;
    const base = this.slot * this.perPuff;
    this.slot = (this.slot + 1) % this.puffs;
    const pa = this.pos.array as Float32Array, va = this.vel.array as Float32Array, ia = this.info.array as Float32Array;
    for (let j = 0; j < this.perPuff; j++) {
      const q = base + j;
      if (j >= n) { ia[q * 2] = -100; continue; }
      const s = r * 31 + j * 1.7;
      const sp = s0 + rnd(s) * (s1 - s0);
      const a2 = head + (rnd(s + 1) - 0.5) * spread;
      pa[q * 3] = o.x + (rnd(s + 2) - 0.5) * jit;
      pa[q * 3 + 1] = o.y + (rnd(s + 3) - 0.5) * jit * 0.5;
      pa[q * 3 + 2] = o.z + (rnd(s + 4) - 0.5) * jit;
      va[q * 3] = Math.cos(a2) * sp;
      va[q * 3 + 1] = v0 + rnd(s + 5) * (v1 - v0);
      va[q * 3 + 2] = Math.sin(a2) * sp;
      ia[q * 2] = now + rnd(s + 6) * 0.18;
      ia[q * 2 + 1] = z0 + rnd(s + 7) * (z1 - z0);
    }
    for (const [attr, w] of [[this.pos, 3], [this.vel, 3], [this.info, 2]] as const) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(base * w, this.perPuff * w);
      attr.needsUpdate = true;
    }
  }
  dispose(): void { this.points.geometry.dispose(); (this.points.material as ShaderMaterial).dispose(); }
}

export function PineSnowPuffs({ trees, treeHeight = 5.2, treeRadius = 1.5, rate = 1.6 }: { trees: Matrix4[]; treeHeight?: number; treeRadius?: number; rate?: number }) {
  const { camera, size, gl } = useThree();
  const setup = useMemo(() => {
    const pool = new PuffPool();
    const treePos = trees.map((m) => {
      const p = new Vector3().setFromMatrixPosition(m);
      const sc = new Vector3().setFromMatrixScale(m);
      return { p, s: sc.y };
    });
    return { pool, treePos, next: 0, seed: 1 };
  }, [trees]);

  useEffect(() => () => setup.pool.dispose(), [setup]);

  const tmp = useMemo(() => ({ v: new Vector3(), f: new Vector3(), o: new Vector3() }), []);
  useFrame(() => {
    setup.pool.setViewport(size.height, gl.getPixelRatio());
    const now = LOOK_TIME.value;
    if (!setup.treePos.length || now < setup.next) return;
    const r = setup.seed++;
    const scale = propQuality() === 'high' ? 1 : 0.5;
    setup.next = now + (0.25 + rnd(r) * 1.2) / (rate * scale);
    // a tree in front of the camera, 12..110 m away (a few tries)
    camera.getWorldDirection(tmp.f);
    let pick = -1;
    for (let k = 0; k < 10; k++) {
      const i = Math.floor(rnd(r * 7.1 + k) * setup.treePos.length);
      tmp.v.copy(setup.treePos[i]!.p).sub(camera.position);
      const d = tmp.v.length();
      if (d > 12 && d < 110 && tmp.v.dot(tmp.f) > d * 0.55) { pick = i; break; }
    }
    if (pick < 0) return;
    const tree = setup.treePos[pick]!;
    // a branch point on a tier edge: higher tiers are narrower; the clump slides off outward
    const h = 0.3 + rnd(r * 3.3) * 0.55;
    const ang = rnd(r * 5.7) * Math.PI * 2;
    const rad = (treeRadius * (1 - h * 0.75)) * tree.s * 0.85;
    tmp.o.set(Math.cos(ang) * rad, h * treeHeight * tree.s, Math.sin(ang) * rad).add(tree.p);
    setup.pool.emit(tmp.o, { heading: ang });
  });

  return <primitive object={setup.pool.points} />;
}
