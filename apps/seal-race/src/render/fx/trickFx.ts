/**
 * Ramp trick VFX the particle pool cannot draw (one draw call each):
 *
 *  - SpinRibbons: glowing ribbons traced by a spinning seal's nose and tail. They stream back from the
 *    seal a little (seal-relative, so the chase camera never flies into them) and fade in about a third
 *    of a second, so a flip leaves a looping arc and a corkscrew a flat spiral. Colours come per sample
 *    (teal for the first trick, teal and gold for a x2, gold for a x3).
 *  - GroundRings: flat shockwave rings that race out over the snow from a landing (oriented to the
 *    surface, a soft inner flash), white for a plain landing, teal for a trick, gold for a perfect one.
 *
 * Cosmetic only. Both are pooled and fixed in size; nothing allocates per frame.
 */
import {
  BufferAttribute, BufferGeometry, Color, CustomBlending, DoubleSide, DynamicDrawUsage, InstancedBufferAttribute, InstancedMesh, Matrix4,
  Mesh, OneFactor, OneMinusSrcAlphaFactor, PlaneGeometry, Quaternion, ShaderMaterial, Vector3,
} from 'three';

const additive = {
  transparent: true, depthWrite: false, blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
  blendSrcAlpha: OneFactor, blendDstAlpha: OneMinusSrcAlphaFactor,
} as const;

// ---------------------------------------------------------------- spin ribbons

const SLOTS = 8;
const SAMPLES = 48;
/** Seconds a ribbon sample lives. */
export const RIBBON_LIFE = 0.34;
/** m/s a sample streams back from the seal (seal-relative). */
const DRIFT = 4.5;

const RIB_VERT = /* glsl */ `
attribute vec4 aC;
attribute float aV;
varying vec4 vC;
varying float vV;
void main() {
  vC = aC; vV = aV;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const RIB_FRAG = /* glsl */ `
varying vec4 vC;
varying float vV;
void main() {
  float edge = 1.0 - abs(vV * 2.0 - 1.0);
  float a = edge * edge * (3.0 - 2.0 * edge) * vC.a;
  if (a < 0.003) discard;
  float core = smoothstep(0.55, 1.0, edge);
  vec3 col = vC.rgb * (0.75 + core * 0.9);
  gl_FragColor = vec4(col * a, 0.0);
}
`;

interface Slot {
  seat: number; tip: number;
  /** Ring buffer: offset from the pivot (world axes), birth time, colour, width. */
  ox: Float32Array; oy: Float32Array; oz: Float32Array; dx: Float32Array; dy: Float32Array; dz: Float32Array; t: Float32Array; r: Float32Array; g: Float32Array; b: Float32Array; w: Float32Array;
  head: number; n: number; last: number;
}

export class SpinRibbons {
  readonly mesh: Mesh;
  private slots: Slot[] = [];
  private pos: Float32Array;
  private col: Float32Array;
  private pAttr: BufferAttribute;
  private cAttr: BufferAttribute;
  private a = new Vector3(); private b = new Vector3(); private c = new Vector3(); private tan = new Vector3(); private side = new Vector3(); private view = new Vector3();
  private pts = new Float32Array(SAMPLES * 3);

  constructor() {
    const nv = SLOTS * SAMPLES * 2;
    this.pos = new Float32Array(nv * 3);
    this.col = new Float32Array(nv * 4);
    const v = new Float32Array(nv);
    const idx: number[] = [];
    for (let s = 0; s < SLOTS; s++) {
      for (let j = 0; j < SAMPLES; j++) {
        const o = (s * SAMPLES + j) * 2;
        v[o] = 0; v[o + 1] = 1;
        if (j < SAMPLES - 1) idx.push(o, o + 1, o + 2, o + 1, o + 3, o + 2);
      }
    }
    const g = new BufferGeometry();
    this.pAttr = new BufferAttribute(this.pos, 3).setUsage(DynamicDrawUsage);
    this.cAttr = new BufferAttribute(this.col, 4).setUsage(DynamicDrawUsage);
    g.setAttribute('position', this.pAttr);
    g.setAttribute('aC', this.cAttr);
    g.setAttribute('aV', new BufferAttribute(v, 1));
    g.setIndex(idx);
    const m = new ShaderMaterial({ vertexShader: RIB_VERT, fragmentShader: RIB_FRAG, side: DoubleSide, ...additive });
    this.mesh = new Mesh(g, m);
    this.mesh.name = 'spin-ribbons';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 21;
    this.mesh.visible = false;
    for (let s = 0; s < SLOTS; s++) {
      const f = () => new Float32Array(SAMPLES);
      this.slots.push({ seat: -1, tip: 0, ox: f(), oy: f(), oz: f(), dx: f(), dy: f(), dz: f(), t: f(), r: f(), g: f(), b: f(), w: f(), head: 0, n: 0, last: -1 });
    }
  }

  /** Slots in use by other seats than `seat` (rivals get ribbons only while slots are free). */
  busy(): number { let k = 0; for (const s of this.slots) if (s.seat >= 0) k++; return k; }

  /**
   * Add one sample to a seat's ribbon `tip` (0 / 1): the tip's offset from the seal's pivot, its colour and width,
   * and a sideways drift (m/s, world) that fans the two ribbons apart as they age.
   */
  push(seat: number, tip: number, off: Vector3, drift: Vector3, color: Color, width: number, time: number): void {
    let s = this.slots.find((x) => x.seat === seat && x.tip === tip);
    if (!s) {
      s = this.slots.find((x) => x.seat < 0);
      if (!s) return;
      s.seat = seat; s.tip = tip; s.n = 0; s.head = 0;
    }
    const i = s.head;
    s.ox[i] = off.x; s.oy[i] = off.y; s.oz[i] = off.z; s.dx[i] = drift.x; s.dy[i] = drift.y; s.dz[i] = drift.z; s.t[i] = time;
    s.r[i] = color.r; s.g[i] = color.g; s.b[i] = color.b; s.w[i] = width;
    s.head = (i + 1) % SAMPLES;
    s.n = Math.min(SAMPLES, s.n + 1);
    s.last = time;
  }

  /** Rebuild the ribbons. pivot(seat) / fwd(seat) write the seal's current pivot and forward axis. */
  update(time: number, pivot: (seat: number, out: Vector3) => Vector3, fwd: (seat: number, out: Vector3) => Vector3, cam: Vector3): void {
    let any = false;
    for (let si = 0; si < SLOTS; si++) {
      const s = this.slots[si]!;
      const base = si * SAMPLES * 2;
      // drop expired samples from the tail
      while (s.n > 0 && time - s.t[(s.head - s.n + SAMPLES) % SAMPLES]! > RIBBON_LIFE) s.n--;
      if (s.seat >= 0 && s.n === 0 && time - s.last > 0.05) s.seat = -1;
      if (s.seat < 0 || s.n < 2) {
        for (let j = 0; j < SAMPLES * 2; j++) this.col[(base + j) * 4 + 3] = 0;
        for (let j = 0; j < SAMPLES * 2; j++) { const o = (base + j) * 3; this.pos[o] = this.pos[o + 1] = this.pos[o + 2] = 0; }
        continue;
      }
      any = true;
      pivot(s.seat, this.a);
      fwd(s.seat, this.b);
      // world points, newest first
      for (let j = 0; j < s.n; j++) {
        const i = (s.head - 1 - j + SAMPLES) % SAMPLES;
        const age = Math.max(0, time - s.t[i]!);
        const back = age * DRIFT;
        this.pts[j * 3] = this.a.x + s.ox[i]! - this.b.x * back + s.dx[i]! * age;
        this.pts[j * 3 + 1] = this.a.y + s.oy[i]! - this.b.y * back + s.dy[i]! * age;
        this.pts[j * 3 + 2] = this.a.z + s.oz[i]! - this.b.z * back + s.dz[i]! * age;
      }
      for (let j = 0; j < SAMPLES; j++) {
        const jj = Math.min(j, s.n - 1);
        const i = (s.head - 1 - jj + SAMPLES) % SAMPLES;
        const p = this.c.set(this.pts[jj * 3]!, this.pts[jj * 3 + 1]!, this.pts[jj * 3 + 2]!);
        const jp = Math.max(0, jj - 1), jn = Math.min(s.n - 1, jj + 1);
        this.tan.set(this.pts[jn * 3]! - this.pts[jp * 3]!, this.pts[jn * 3 + 1]! - this.pts[jp * 3 + 1]!, this.pts[jn * 3 + 2]! - this.pts[jp * 3 + 2]!);
        this.view.copy(cam).sub(p);
        this.side.crossVectors(this.tan, this.view);
        const len = this.side.length();
        if (len > 1e-6) this.side.multiplyScalar(1 / len); else this.side.set(0, 1, 0);
        const k = Math.min(1, Math.max(0, (time - s.t[i]!) / RIBBON_LIFE));
        // thin at the head (it grows in), widest just behind, tapering to nothing
        const w = s.w[i]! * Math.min(1, jj / 3 + 0.35) * (1 - k * 0.85) * 0.5;
        const o = (base + j * 2) * 3;
        this.pos[o] = p.x + this.side.x * w; this.pos[o + 1] = p.y + this.side.y * w; this.pos[o + 2] = p.z + this.side.z * w;
        this.pos[o + 3] = p.x - this.side.x * w; this.pos[o + 4] = p.y - this.side.y * w; this.pos[o + 5] = p.z - this.side.z * w;
        // white-hot at the head, its colour behind
        const hot = Math.max(0, 1 - jj / 4) * 0.35;
        const a = j < s.n ? Math.pow(1 - k, 1.4) : 0;
        const c = (base + j * 2) * 4;
        for (let e = 0; e < 2; e++) {
          this.col[c + e * 4] = s.r[i]! + hot; this.col[c + e * 4 + 1] = s.g[i]! + hot; this.col[c + e * 4 + 2] = s.b[i]! + hot;
          this.col[c + e * 4 + 3] = a;
        }
      }
    }
    this.mesh.visible = any;
    if (any) { this.pAttr.needsUpdate = true; this.cAttr.needsUpdate = true; }
  }

  dispose(): void { this.mesh.geometry.dispose(); (this.mesh.material as ShaderMaterial).dispose(); }
}

// ---------------------------------------------------------------- ground shockwave rings

const RINGS = 12;

const RING_VERT = /* glsl */ `
attribute vec4 aR;   // progress 0..1, alpha, ring width at birth, inner flash
attribute vec3 aCol;
varying vec2 vUv;
varying vec4 vR;
varying vec3 vCol;
void main() {
  vUv = uv; vR = aR; vCol = aCol;
  gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
}
`;
const RING_FRAG = /* glsl */ `
varying vec2 vUv;
varying vec4 vR;
varying vec3 vCol;
void main() {
  float r = length(vUv * 2.0 - 1.0);
  if (r > 1.0) discard;
  float p = vR.x;
  float w = mix(vR.z, 0.04, p);
  float ring = 1.0 - smoothstep(0.0, w, abs(r - (1.0 - w)));
  // a soft bright disc right at impact, gone in the first third
  float flash = (1.0 - smoothstep(0.0, 1.0, r)) * vR.w * (1.0 - smoothstep(0.0, 0.35, p));
  // a faint frost wash inside the ring
  float wash = smoothstep(0.2, 1.0 - w, r) * (1.0 - smoothstep(1.0 - w, 1.0, r)) * 0.18;
  float fade = pow(1.0 - p, 1.6);
  float a = (ring + wash) * fade * vR.y + flash;
  if (a < 0.003) discard;
  gl_FragColor = vec4(vCol * a, 0.0);
}
`;

interface Ring { t0: number; life: number; radius: number; alpha: number; width: number; flash: number; p: Vector3; up: Vector3; col: Color; delay: number }

export class GroundRings {
  readonly mesh: InstancedMesh;
  private rings: Ring[] = [];
  private next = 0;
  private aR: InstancedBufferAttribute;
  private aCol: InstancedBufferAttribute;
  private m = new Matrix4(); private q = new Quaternion(); private s = new Vector3(); private y = new Vector3(0, 1, 0); private p = new Vector3();
  private zero = new Matrix4().makeScale(0, 0, 0);

  constructor() {
    const g = new PlaneGeometry(2, 2);
    g.rotateX(-Math.PI / 2);
    this.aR = new InstancedBufferAttribute(new Float32Array(RINGS * 4), 4).setUsage(DynamicDrawUsage);
    this.aCol = new InstancedBufferAttribute(new Float32Array(RINGS * 3), 3).setUsage(DynamicDrawUsage);
    g.setAttribute('aR', this.aR);
    g.setAttribute('aCol', this.aCol);
    const mat = new ShaderMaterial({ vertexShader: RING_VERT, fragmentShader: RING_FRAG, ...additive, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
    this.mesh = new InstancedMesh(g, mat, RINGS);
    this.mesh.name = 'ground-rings';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 19;
    this.mesh.visible = false;
    for (let i = 0; i < RINGS; i++) {
      this.rings.push({ t0: -1, life: 1, radius: 1, alpha: 1, width: 0.3, flash: 0, p: new Vector3(), up: new Vector3(0, 1, 0), col: new Color(), delay: 0 });
      this.mesh.setMatrixAt(i, this.zero);
    }
  }

  /** A ring racing out over the surface at p (normal `up`) to `radius` metres over `life` seconds. */
  emit(p: Vector3, up: Vector3, color: Color, radius: number, life: number, opts: { alpha?: number; width?: number; flash?: number; delay?: number; time: number }): void {
    const r = this.rings[this.next]!;
    this.next = (this.next + 1) % RINGS;
    r.t0 = opts.time + (opts.delay ?? 0); r.life = life; r.radius = radius; r.alpha = opts.alpha ?? 1; r.width = opts.width ?? 0.3; r.flash = opts.flash ?? 0;
    r.p.copy(p); r.up.copy(up); r.col.copy(color);
  }

  update(time: number): void {
    let any = false;
    for (let i = 0; i < RINGS; i++) {
      const r = this.rings[i]!;
      const k = r.t0 < 0 ? 2 : (time - r.t0) / r.life;
      if (k < 0 || k >= 1) {
        if (k >= 1) r.t0 = -1;
        this.mesh.setMatrixAt(i, this.zero);
        this.aR.setXYZW(i, 1, 0, 0, 0);
        continue;
      }
      any = true;
      // fast out, slowing down (a shockwave)
      const e = 1 - Math.pow(1 - k, 3);
      const rad = r.radius * (0.12 + 0.88 * e);
      this.q.setFromUnitVectors(this.y, r.up);
      this.p.copy(r.p).addScaledVector(r.up, 0.06);
      this.m.compose(this.p, this.q, this.s.set(rad, 1, rad));
      this.mesh.setMatrixAt(i, this.m);
      this.aR.setXYZW(i, k, r.alpha, r.width, r.flash);
      this.aCol.setXYZ(i, r.col.r, r.col.g, r.col.b);
    }
    this.mesh.visible = any;
    if (any) {
      this.mesh.instanceMatrix.needsUpdate = true;
      this.aR.needsUpdate = true;
      this.aCol.needsUpdate = true;
    }
  }

  dispose(): void { this.mesh.geometry.dispose(); (this.mesh.material as ShaderMaterial).dispose(); this.mesh.dispose(); }
}
