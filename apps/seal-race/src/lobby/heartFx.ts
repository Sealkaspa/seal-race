/**
 * The lobby "Kaspa Love" heart. A seal in its Wave pose tosses the heart (1 unit wide, centred,
 * the K facing +Z; never recoloured) from its raised flipper tip: it pops in (scale 0 to 0.3 units in 0.15 s with a
 * little overshoot), rises ~1.2 units and drifts ~0.6 units toward the camera on a soft arc, turning gently (±20°) so
 * the K keeps facing the camera, with two heartbeat pulses; at the top it pops (1.3x and fading over 0.25 s) into a
 * burst of tiny red / teal / gold heart sparkles that drift up and fade over 0.6 s. Up to POOL hearts at once
 * (reused); the sparkles are one instanced mesh. Units are the reference seal units (cosmetics fitOf).
 */
import { CanvasTexture, Color, DoubleSide, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Object3D, PlaneGeometry, Quaternion, SRGBColorSpace, Vector3 } from 'three';
import type { Camera, Group, Material, MeshStandardMaterial } from 'three';
import { itemScene } from '../render/seal/cosmetics';
import data from '../render/seal/fit/cosmetics.json';

const POOL = 6;
const SPARKS = 72; // 6 hearts x up to 12 sparkles
/** The Wave pose's raised flipper tip, reference seal units (spec). */
export const FLIPPER_TIP = new Vector3(-0.3, 1.4, 0.07);
/** Seconds after the throw starts that the heart appears (the pose swap comes first). */
const SPAWN_AT = 0.25;
const POP_IN = 0.15, FLIGHT = 0.95, POP_OUT = 0.25, SPARK_LIFE = 0.6;
/** Total length of the throw (the seal holds the Wave pose this long), seconds. */
export const LOVE_SECONDS = 1.8;

const HEART_FILES = (data as unknown as { hearts: { red: string; teal: string } }).hearts;

interface Heart { obj: Object3D; mats: Material[]; t: number; start: Vector3; up: Vector3; fwd: Vector3; unit: number; popped: boolean }
interface Spark { t: number; p: Vector3; v: Vector3; s: number }

function heartTexture(): CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 64;
  const g = cv.getContext('2d')!;
  g.fillStyle = '#ffffff';
  g.beginPath();
  g.moveTo(32, 56);
  g.bezierCurveTo(4, 36, 6, 10, 22, 10);
  g.bezierCurveTo(28, 10, 31, 14, 32, 18);
  g.bezierCurveTo(33, 14, 36, 10, 42, 10);
  g.bezierCurveTo(58, 10, 60, 36, 32, 56);
  g.fill();
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  return t;
}

const COLORS = [new Color('#ff5a7a'), new Color('#4ff3df'), new Color('#ffc56b')];

export class HeartFx {
  readonly group: Object3D = new Object3D();
  private hearts: Heart[] = [];
  private template: Group | null = null;
  private sparks: Spark[] = [];
  private sparkMesh: InstancedMesh;
  private onPop: (() => void) | null;
  private m = new Matrix4();
  private q = new Quaternion();
  private v = new Vector3();
  private s = new Vector3();

  constructor(onPop?: () => void) {
    this.group.name = 'lobby-hearts';
    this.onPop = onPop ?? null;
    // one pass (forceSinglePass): the sparks always face the camera, and three's back-then-front passes for a
    // transparent double-sided material flipped its program twice per draw
    const mat = new MeshBasicMaterial({ map: heartTexture(), transparent: true, depthWrite: false, side: DoubleSide, toneMapped: false, forceSinglePass: true });
    this.sparkMesh = new InstancedMesh(new PlaneGeometry(1, 1), mat, SPARKS);
    this.sparkMesh.count = 0;
    this.sparkMesh.frustumCulled = false;
    this.sparkMesh.name = 'lobby-heart-sparks';
    for (let i = 0; i < SPARKS; i++) this.sparkMesh.setColorAt(i, COLORS[i % COLORS.length]!);
    this.group.add(this.sparkMesh);
    void itemScene(HEART_FILES.red).then((g) => { this.template = g; });
  }

  /** Throw a heart from a seal: its world matrix and the reference-to-game fit of its model. */
  spawn(sealWorld: Matrix4, fit: { scale: number; offset: Vector3 }): void {
    if (!this.template) return;
    let h = this.hearts.find((x) => x.t < 0);
    if (!h) {
      if (this.hearts.length >= POOL) h = this.hearts.reduce((a, b) => (a.t > b.t ? a : b));
      else {
        const obj = this.template.clone(true);
        const mats: Material[] = [];
        obj.traverse((o) => {
          const mesh = o as Mesh;
          if (!mesh.isMesh) return;
          // a soft glow for the bloom (emissive ~0.15); the colours and the K stay as delivered
          const src = (Array.isArray(mesh.material) ? mesh.material[0]! : mesh.material) as MeshStandardMaterial;
          const mat = src.clone();
          if (mat.emissive) { mat.emissive.copy(mat.color ?? new Color('#ffffff')); mat.emissiveIntensity = 0.15; if (mat.map) mat.emissiveMap = mat.map; }
          mat.transparent = true;
          mesh.material = mat;
          mats.push(mat);
        });
        this.group.add(obj);
        h = { obj, mats, t: -1, start: new Vector3(), up: new Vector3(), fwd: new Vector3(), unit: 1, popped: false };
        this.hearts.push(h);
      }
    }
    // the flipper tip in the game seal's space, then in the world
    h.start.copy(FLIPPER_TIP).multiplyScalar(fit.scale).add(fit.offset).applyMatrix4(sealWorld);
    sealWorld.decompose(this.v, this.q, this.s);
    h.unit = fit.scale * this.s.y;
    h.up.set(0, 1, 0);
    h.fwd.set(0, 0, 1).applyQuaternion(this.q).setY(0).normalize();
    h.t = -SPAWN_AT;
    h.popped = false;
    h.obj.visible = false;
  }

  update(dt: number, camera: Camera): void {
    for (const h of this.hearts) {
      if (h.t === -1 && !h.obj.visible) continue;
      h.t += dt;
      if (h.t < 0) { h.obj.visible = false; continue; }
      const t = h.t;
      if (t > POP_IN + FLIGHT + POP_OUT) { h.t = -1; h.obj.visible = false; continue; }
      h.obj.visible = true;
      // the arc: up 1.2 units (eased out) and 0.6 units toward the camera
      const k = Math.min(1, t / (POP_IN + FLIGHT));
      const rise = 1 - (1 - k) * (1 - k);
      this.v.copy(h.start).addScaledVector(h.up, 1.2 * h.unit * rise).addScaledVector(h.fwd, 0.6 * h.unit * k);
      h.obj.position.copy(this.v);
      // the K faces the camera, turning gently +-20 degrees
      h.obj.lookAt(camera.position);
      h.obj.rotateY(Math.sin(t * 5) * 0.35);
      let scale: number;
      let alpha = 1;
      if (t < POP_IN) {
        const u = t / POP_IN; // 0 -> ~1.12 -> 1: a little overshoot
        scale = Math.sin(u * Math.PI * 0.62) / Math.sin(Math.PI * 0.62) * (1 + 0.12 * Math.sin(u * Math.PI));
      } else if (t < POP_IN + FLIGHT) {
        const u = (t - POP_IN) / FLIGHT; // two heartbeats
        scale = 1 + 0.12 * Math.max(0, Math.sin(u * Math.PI * 4)) * (u < 0.5 ? 1 : 0.9);
      } else {
        const u = (t - POP_IN - FLIGHT) / POP_OUT;
        scale = 1 + 0.3 * u;
        alpha = 1 - u;
        if (!h.popped) { h.popped = true; this.burst(this.v, h.unit); this.onPop?.(); }
      }
      h.obj.scale.setScalar(0.3 * h.unit * scale);
      for (const m of h.mats) m.opacity = alpha;
    }
    // sparkles: drift up, shrink away, always facing the camera
    let n = 0;
    for (const s of this.sparks) {
      if (s.t < 0) continue;
      s.t += dt;
      if (s.t > SPARK_LIFE) { s.t = -1; continue; }
      s.p.addScaledVector(s.v, dt);
      s.v.y += 0.6 * dt;
      const k = 1 - s.t / SPARK_LIFE;
      this.m.compose(s.p, camera.quaternion, this.s.setScalar(s.s * k));
      this.sparkMesh.setMatrixAt(n++, this.m);
    }
    this.sparkMesh.count = n;
    if (n) this.sparkMesh.instanceMatrix.needsUpdate = true;
  }

  private burst(p: Vector3, unit: number): void {
    const count = 8 + Math.floor(Math.random() * 5);
    for (let i = 0; i < count; i++) {
      let s = this.sparks.find((x) => x.t < 0);
      if (!s) {
        if (this.sparks.length >= SPARKS) break;
        s = { t: -1, p: new Vector3(), v: new Vector3(), s: 0 };
        this.sparks.push(s);
      }
      const a = (i / count) * Math.PI * 2;
      s.t = 0;
      s.p.copy(p);
      s.v.set(Math.cos(a) * 0.5, 0.35 + Math.random() * 0.4, Math.sin(a) * 0.5).multiplyScalar(unit);
      s.s = (0.06 + Math.random() * 0.05) * unit;
    }
  }

  dispose(): void {
    this.sparkMesh.geometry.dispose();
    (this.sparkMesh.material as MeshBasicMaterial).map?.dispose();
    (this.sparkMesh.material as MeshBasicMaterial).dispose();
    for (const h of this.hearts) for (const m of h.mats) m.dispose();
  }
}
