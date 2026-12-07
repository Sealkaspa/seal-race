/**
 * One pooled, GPU-animated particle system for every VFX in the race.
 *
 * Each particle is one instance of a quad. The CPU only writes a particle
 * once, when it is emitted (start position, velocity, birth time, life, size
 * curve, colour, shape); the vertex shader computes its position, size, spin
 * and fade for any time, so the per-frame CPU cost is zero. One draw call.
 *
 * Blending is premultiplied alpha with a per-particle "additive" amount, so
 * soft snow (normal blend) and glowing sparks (additive) share the draw.
 * Glowing kinds write HDR colours (> 1) so the bloom pass picks them up.
 */
import {
  Color, CustomBlending, DynamicDrawUsage, InstancedBufferAttribute, InstancedBufferGeometry, Mesh, OneFactor,
  OneMinusSrcAlphaFactor, PlaneGeometry, ShaderMaterial, Vector3,
} from 'three';


export const Kind = {
  /** Soft volumetric puff (snow spray, faceplant puff, mist). Normal blend. */
  Soft: 0,
  /** Four-point glint (sparkles in spray, fish twinkle, gold burst). */
  Glint: 1,
  /** Cartoon five-point star (bump, dizzy). */
  Star: 2,
  /** Velocity-aligned energy streak (boost, burst rays). */
  Streak: 3,
  /** Spinning confetti rectangle. */
  Confetti: 4,
  /** Bubble with rim and highlight (dive). */
  Bubble: 5,
  /** Expanding shock ring (bump, collect, hop). */
  Ring: 6,
  /** Soft glowing mote. */
  Mote: 7,
  /** Water droplet (splash): small, glossy, stretched by speed. */
  Drop: 8,
} as const;
export type Kind = (typeof Kind)[keyof typeof Kind];

export interface EmitSpec {
  x: number; y: number; z: number;
  vx?: number; vy?: number; vz?: number;
  life: number;
  /** Size at birth / at death, metres. */
  size0: number;
  size1?: number;
  /** Downward acceleration (m/s², negative floats up). */
  grav?: number;
  /** Linear drag (1/s). */
  drag?: number;
  /** Spin, rad/s (initial angle is random). */
  spin?: number;
  color: Color;
  /** Peak opacity (or brightness multiplier for glowing kinds). */
  alpha?: number;
  /** 0 = normal blend, 1 = fully additive. */
  add?: number;
  kind: Kind;
  /** Seconds to wait before appearing. */
  delay?: number;
  /** Seat whose seal carries the particle along (its motion is added each frame). */
  anchor?: number;
}

const VERT = /* glsl */ `
attribute vec3 aP0;
attribute vec3 aV0;
attribute vec4 aT;     // birth, life, grav, drag
attribute vec4 aS;     // size0, size1, spin, angle0
attribute vec4 aC;     // rgb, alpha
attribute vec3 aK;     // kind, additive, anchor seat + 1 (0 = world)
uniform float uTime;
uniform vec3 uAnchor[16];
varying vec2 vUv;
varying vec4 vC;
varying float vKind;
varying float vAdd;
varying float vX;
varying float vSpin;

void main() {
  float age = uTime - aT.x;
  float life = aT.y;
  vUv = uv;
  vC = aC;
  vKind = aK.x;
  vAdd = aK.y;
  if (age < 0.0 || age > life || life <= 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  float x = age / life;
  vX = x;
  float k = max(aT.w, 1e-3);
  float decay = exp(-k * age);
  vec3 base = aK.z > 0.5 ? uAnchor[int(aK.z - 0.5)] : vec3(0.0);
  vec3 p = base + aP0 + aV0 * (1.0 - decay) / k;
  p.y -= 0.5 * aT.z * age * age;
  vec3 v = aV0 * decay - vec3(0.0, aT.z * age, 0.0);

  float ease = 1.0 - (1.0 - x) * (1.0 - x);
  float size = mix(aS.x, aS.y, ease);
  float ang = aS.w + aS.z * age;
  vSpin = ang;

  vec4 mv = modelViewMatrix * vec4(p, 1.0);
  vec2 corner = (uv - 0.5);
  if (aK.x == 3.0 || aK.x == 8.0) {
    // streak / drop: stretch along the on-screen velocity
    vec2 vv = (modelViewMatrix * vec4(v, 0.0)).xy;
    float sp = length(vv);
    vec2 dir = sp > 1e-4 ? vv / sp : vec2(1.0, 0.0);
    vec2 nrm = vec2(-dir.y, dir.x);
    float len = size * (aK.x == 3.0 ? 1.0 + sp * 0.22 : 1.0 + sp * 0.06);
    mv.xy += dir * corner.x * len + nrm * corner.y * size * (aK.x == 3.0 ? 0.22 : 0.55);
  } else if (aK.x == 4.0) {
    // confetti flips: squash one axis by the spin
    float c = cos(ang), s = sin(ang);
    vec2 r = vec2(corner.x * size * abs(cos(ang * 1.7)) , corner.y * size * 0.6);
    mv.xy += vec2(c * r.x - s * r.y, s * r.x + c * r.y);
  } else {
    float c = cos(ang), s = sin(ang);
    mv.xy += vec2(c * corner.x - s * corner.y, s * corner.x + c * corner.y) * size;
  }
  gl_Position = projectionMatrix * mv;
}
`;

const FRAG = /* glsl */ `
varying vec2 vUv;
varying vec4 vC;
varying float vKind;
varying float vAdd;
varying float vX;
varying float vSpin;

float starSdf(vec2 p, float r, float rf) {
  // five-point star (Inigo Quilez)
  const vec2 k1 = vec2(0.809016994375, -0.587785252292);
  const vec2 k2 = vec2(-k1.x, k1.y);
  p.x = abs(p.x);
  p -= 2.0 * max(dot(k1, p), 0.0) * k1;
  p -= 2.0 * max(dot(k2, p), 0.0) * k2;
  p.x = abs(p.x);
  p.y -= r;
  vec2 ba = rf * vec2(-k1.y, k1.x) - vec2(0.0, 1.0);
  float h = clamp(dot(p, ba) / dot(ba, ba), 0.0, r);
  return length(p - ba * h) * sign(p.y * ba.x - p.x * ba.y);
}

void main() {
  vec2 q = vUv - 0.5;
  float r = length(q) * 2.0;
  float fadeIn = smoothstep(0.0, 0.06, vX);
  float fadeOut = 1.0 - smoothstep(0.55, 1.0, vX);
  float a = 0.0;
  vec3 col = vC.rgb;
  int kind = int(vKind + 0.5);
  if (kind == 0) {
    // soft puff: a lumpy cauliflower edge and fake sphere shading, lit
    // from the upper left with cool blue undersides, so snow reads on snow
    float cs = cos(vSpin), sn = sin(vSpin);
    vec2 qs = vec2(cs * q.x - sn * q.y, sn * q.x + cs * q.y); // back to screen orientation
    float ang = atan(q.y, q.x);
    float lobes = 0.07 * sin(ang * 5.0 + vSpin * 3.0) + 0.04 * sin(ang * 9.0 - vSpin * 2.0);
    float rr = r / (1.0 + lobes);
    // dense core, soft rim (a gaussian alone reads as a faint haze on bright snow)
    a = (1.0 - smoothstep(0.2, 1.0, rr)) * 0.95;
    vec3 n = normalize(vec3(qs * 2.0, sqrt(max(0.0, 1.0 - min(1.0, rr * rr)))));
    float lit = clamp(dot(n, normalize(vec3(-0.35, 0.8, 0.5))) * 0.85 + 0.15, 0.0, 1.0);
    col *= mix(vec3(0.58, 0.64, 0.84), vec3(1.1, 1.1, 1.08), lit);
    fadeOut = 1.0 - smoothstep(0.3, 1.0, vX);
  } else if (kind == 1) {
    // four-point glint with a hot core
    vec2 aq = abs(q) * 2.0;
    float cross = max(1.0 - smoothstep(0.0, 0.09, aq.y) , 0.0) * (1.0 - aq.x) + max(1.0 - smoothstep(0.0, 0.09, aq.x), 0.0) * (1.0 - aq.y);
    float core = 1.0 - smoothstep(0.0, 0.35, r);
    a = clamp(cross * 0.9 + core * core, 0.0, 1.0);
    col *= 1.0 + core * 0.8;
  } else if (kind == 2) {
    float d = starSdf(q * 2.0, 0.78, 0.48);
    float body = 1.0 - smoothstep(-0.02, 0.03, d);
    float glow = (1.0 - smoothstep(0.0, 0.35, d)) * 0.5;
    a = max(body, glow);
    col = mix(col * 1.6, col * 1.15, smoothstep(-0.25, 0.0, d)) ;
    col += vec3(1.0) * (1.0 - smoothstep(-0.5, -0.25, d)) * 0.35;
  } else if (kind == 3) {
    float ay = abs(q.y) * 2.0;
    float ax = abs(q.x) * 2.0;
    a = (1.0 - smoothstep(0.0, 1.0, ay)) * (1.0 - smoothstep(0.3, 1.0, ax));
    col *= 1.0 + (1.0 - smoothstep(0.0, 0.35, ay)) * 1.2;
  } else if (kind == 4) {
    vec2 aq = abs(q) * 2.0;
    a = 1.0 - smoothstep(0.85, 1.0, max(aq.x, aq.y));
    col *= 0.75 + 0.45 * abs(sin(vSpin * 1.7));
    fadeOut = 1.0 - smoothstep(0.8, 1.0, vX);
  } else if (kind == 5) {
    float rim = smoothstep(0.62, 0.86, r) * (1.0 - smoothstep(0.88, 1.0, r));
    float hl = 1.0 - smoothstep(0.0, 0.18, length(q - vec2(-0.16, 0.16)));
    a = rim * 0.8 + hl + (1.0 - smoothstep(0.0, 0.9, r)) * 0.08;
  } else if (kind == 6) {
    float rad = mix(0.55, 0.9, vX);
    float w = mix(0.22, 0.05, vX);
    a = 1.0 - smoothstep(0.0, w, abs(r - rad));
    fadeOut = 1.0 - smoothstep(0.2, 1.0, vX);
  } else if (kind == 7) {
    float d = 1.0 - smoothstep(0.0, 1.0, r);
    a = d * d;
    col *= 1.0 + d * 0.8;
  } else {
    float d = 1.0 - smoothstep(0.55, 1.0, r);
    float hl = 1.0 - smoothstep(0.0, 0.3, length(q - vec2(0.0, 0.15)));
    a = d;
    col = mix(col, vec3(1.6), hl * 0.6);
  }
  a *= fadeIn * fadeOut * vC.a;
  if (a < 0.003) discard;
  gl_FragColor = vec4(col * a, a * (1.0 - vAdd));
}
`;

export class ParticlePool {
  readonly mesh: Mesh<InstancedBufferGeometry, ShaderMaterial>;
  readonly max: number;
  /** Ring-buffer size in use (quality cap). */
  cap: number;
  time = 0;
  private next = 0;
  private dirty = false;
  private p0: Float32Array; private v0: Float32Array; private t: Float32Array; private s: Float32Array; private c: Float32Array; private k: Float32Array;
  private attrs: InstancedBufferAttribute[];
  /** Current anchor positions per seat (the shader reads the same array). */
  private anchors: Vector3[] = [];

  constructor(max: number) {
    this.max = max;
    this.cap = max;
    const base = new PlaneGeometry(1, 1);
    const g = new InstancedBufferGeometry();
    g.index = base.index;
    g.setAttribute('position', base.getAttribute('position'));
    g.setAttribute('uv', base.getAttribute('uv'));
    this.p0 = new Float32Array(max * 3);
    this.v0 = new Float32Array(max * 3);
    this.t = new Float32Array(max * 4).fill(-1);
    this.s = new Float32Array(max * 4);
    this.c = new Float32Array(max * 4);
    this.k = new Float32Array(max * 3);
    const mk = (arr: Float32Array, n: number, name: string) => {
      const a = new InstancedBufferAttribute(arr, n);
      a.setUsage(DynamicDrawUsage);
      g.setAttribute(name, a);
      return a;
    };
    this.attrs = [mk(this.p0, 3, 'aP0'), mk(this.v0, 3, 'aV0'), mk(this.t, 4, 'aT'), mk(this.s, 4, 'aS'), mk(this.c, 4, 'aC'), mk(this.k, 3, 'aK')];
    g.instanceCount = max;
    const m = new ShaderMaterial({
      vertexShader: VERT,
      fragmentShader: FRAG,
      uniforms: { uTime: { value: 0 }, uAnchor: { value: Array.from({ length: 16 }, () => new Vector3()) } },
      transparent: true,
      depthWrite: false,
      blending: CustomBlending,
      blendSrc: OneFactor,
      blendDst: OneMinusSrcAlphaFactor,
      blendSrcAlpha: OneFactor,
      blendDstAlpha: OneMinusSrcAlphaFactor,
    });
    this.mesh = new Mesh(g, m);
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 20;
    this.anchors = m.uniforms.uAnchor!.value as Vector3[];
  }

  emit(e: EmitSpec): void {
    const i = this.next;
    this.next = (this.next + 1) % this.cap;
    const o3 = i * 3, o4 = i * 4;
    const an = e.anchor !== undefined && e.anchor >= 0 && e.anchor < 16 ? this.anchors[e.anchor]! : null;
    this.p0[o3] = e.x - (an ? an.x : 0); this.p0[o3 + 1] = e.y - (an ? an.y : 0); this.p0[o3 + 2] = e.z - (an ? an.z : 0);
    this.v0[o3] = e.vx ?? 0; this.v0[o3 + 1] = e.vy ?? 0; this.v0[o3 + 2] = e.vz ?? 0;
    this.t[o4] = this.time + (e.delay ?? 0); this.t[o4 + 1] = e.life; this.t[o4 + 2] = e.grav ?? 0; this.t[o4 + 3] = e.drag ?? 0;
    this.s[o4] = e.size0; this.s[o4 + 1] = e.size1 ?? e.size0; this.s[o4 + 2] = e.spin ?? 0; this.s[o4 + 3] = Math.random() * Math.PI * 2;
    this.c[o4] = e.color.r; this.c[o4 + 1] = e.color.g; this.c[o4 + 2] = e.color.b; this.c[o4 + 3] = e.alpha ?? 1;
    this.k[o3] = e.kind; this.k[o3 + 1] = e.add ?? 0; this.k[o3 + 2] = an ? e.anchor! + 1 : 0;
    this.dirty = true;
  }

  /** Convenience: emit at a vector. */
  emitAt(p: Vector3, e: Omit<EmitSpec, 'x' | 'y' | 'z'>): void {
    this.emit({ ...e, x: p.x, y: p.y, z: p.z });
  }

  /** Move a seat's anchor (call every frame before emitting). */
  setAnchor(seat: number, x: number, y: number, z: number): void {
    this.anchors[seat]?.set(x, y, z);
  }

  setCap(cap: number): void {
    this.cap = Math.max(16, Math.min(this.max, cap));
    if (this.next >= this.cap) this.next = 0;
  }

  update(dt: number): void {
    this.time += dt;
    this.mesh.material.uniforms.uTime!.value = this.time;
    if (this.dirty) {
      for (const a of this.attrs) a.needsUpdate = true;
      this.dirty = false;
    }
    this.mesh.geometry.instanceCount = this.cap;
  }

  dispose(): void {
    this.mesh.geometry.dispose();
    this.mesh.material.dispose();
  }
}
