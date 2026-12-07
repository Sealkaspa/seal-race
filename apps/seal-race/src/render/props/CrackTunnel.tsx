/**
 * The cracked ice wall (a secret shortcut: boost into the cracked wall and it shatters into a short hidden
 * passage). For each 'crack' branch: an ice tunnel along the branch's own frames (an arch over a snow floor, lit
 * from inside) and a cracked slab across its mouth. A seal boosting through (the sim's 'shortcut' enter event on that
 * route) shatters the slab: it vanishes with a burst of shards and grows back a few seconds later (every racer
 * has to break in for itself; the sim decides who gets in, this is only the picture).
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { BufferGeometry, CanvasTexture, Color, DoubleSide, Float32BufferAttribute, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, PlaneGeometry, Quaternion, SRGBColorSpace, Vector3, BoxGeometry } from 'three';
import type { RaceEvent } from '@kasseal/seal-race-sim';
import type { RaceRunner } from '../../game/loop';
import { frameAt, lateralOfLane, makeFrame, ROUTE_BASE } from '../trackPath';
import type { BranchPath, TrackPath } from '../trackPath';

const ARCH_R = 2.6; // m, radius of the ice tube round the passage
const SEG = 20; // around the ring
const STEP = 0.75; // m along the passage
const SHARDS = 18;
const REFORM = 3.2; // s until the slab grows back

/** The arch and floor of one passage, in world space. */
function tunnelGeometry(path: TrackPath, b: BranchPath): { arch: BufferGeometry; floor: BufferGeometry } {
  const f = makeFrame();
  const c = new Vector3();
  const pos: number[] = [], nor: number[] = [], uv: number[] = [], idx: number[] = [];
  const fpos: number[] = [], fidx: number[] = [];
  const lat = lateralOfLane(b.def.lanes[0] ?? 0);
  const rows = Math.max(2, Math.ceil(b.length / STEP) + 1);
  for (let i = 0; i < rows; i++) {
    const s = Math.min(b.length, i * STEP);
    frameAt(path, b.id * ROUTE_BASE + s, f);
    c.copy(f.p).addScaledVector(f.r, lat);
    for (let k = 0; k <= SEG; k++) {
      const a = (k / SEG) * Math.PI * 2 - Math.PI / 2; // a full ring, seam under the floor
      const x = Math.cos(a) * ARCH_R * 1.05, y = Math.sin(a) * ARCH_R;
      const p = c.clone().addScaledVector(f.r, x).addScaledVector(f.u, y + ARCH_R * 0.55);
      pos.push(p.x, p.y, p.z);
      const n = f.r.clone().multiplyScalar(-Math.cos(a)).addScaledVector(f.u, -Math.sin(a)).normalize(); // facing in
      nor.push(n.x, n.y, n.z);
      uv.push(k / SEG, s / 4);
    }
    for (const side of [-1, 1]) {
      const p = c.clone().addScaledVector(f.r, side * ARCH_R * 0.85).addScaledVector(f.u, 0.02);
      fpos.push(p.x, p.y, p.z);
    }
    if (i > 0) {
      const r0 = (i - 1) * (SEG + 1), r1 = i * (SEG + 1);
      for (let k = 0; k < SEG; k++) idx.push(r0 + k, r1 + k, r0 + k + 1, r0 + k + 1, r1 + k, r1 + k + 1);
      const f0 = (i - 1) * 2, f1 = i * 2;
      fidx.push(f0, f1, f0 + 1, f0 + 1, f1, f1 + 1);
    }
  }
  const arch = new BufferGeometry();
  arch.setAttribute('position', new Float32BufferAttribute(pos, 3));
  arch.setAttribute('normal', new Float32BufferAttribute(nor, 3));
  arch.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  arch.setIndex(idx);
  const floor = new BufferGeometry();
  floor.setAttribute('position', new Float32BufferAttribute(fpos, 3));
  floor.setIndex(fidx);
  floor.computeVertexNormals();
  return { arch, floor };
}

/** Ice with soft vertical streaks (the arch). */
function iceTexture(): CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 128; cv.height = 128;
  const g = cv.getContext('2d')!;
  const grad = g.createLinearGradient(0, 0, 128, 0);
  grad.addColorStop(0, '#9fdcef'); grad.addColorStop(0.5, '#d9f6ff'); grad.addColorStop(1, '#9fdcef');
  g.fillStyle = grad; g.fillRect(0, 0, 128, 128);
  g.globalAlpha = 0.35; g.strokeStyle = '#ffffff';
  for (let i = 0; i < 26; i++) { const x = (i * 37) % 128; g.lineWidth = 1 + (i % 3); g.beginPath(); g.moveTo(x, 0); g.lineTo(x + ((i * 13) % 9) - 4, 128); g.stroke(); }
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  t.wrapS = t.wrapT = 1000; // RepeatWrapping
  return t;
}

/** The cracked slab: pale ice with a bright crack web from the middle. */
function crackTexture(): CanvasTexture {
  const cv = document.createElement('canvas');
  cv.width = 256; cv.height = 256;
  const g = cv.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 10, 128, 128, 180);
  grad.addColorStop(0, '#e9fbff'); grad.addColorStop(1, '#8fcfe6');
  g.fillStyle = grad; g.fillRect(0, 0, 256, 256);
  g.strokeStyle = '#ffffff'; g.lineCap = 'round';
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 11; i++) {
    const ang = (i / 11) * Math.PI * 2 + rnd() * 0.4;
    let x = 128, y = 128;
    g.lineWidth = 3.5;
    g.beginPath(); g.moveTo(x, y);
    for (let k = 0; k < 6; k++) { x += Math.cos(ang + (rnd() - 0.5) * 0.9) * 24; y += Math.sin(ang + (rnd() - 0.5) * 0.9) * 24; g.lineTo(x, y); g.lineWidth = Math.max(1, 3.5 - k * 0.5); }
    g.stroke();
  }
  g.strokeStyle = 'rgba(70,170,200,0.55)'; g.lineWidth = 2;
  for (let r = 40; r < 130; r += 34) { g.beginPath(); g.arc(128, 128, r, 0, Math.PI * 2); g.stroke(); }
  const t = new CanvasTexture(cv);
  t.colorSpace = SRGBColorSpace;
  return t;
}

interface Wall { route: number; slab: Mesh; at: Vector3; fwd: Vector3; up: Vector3; right: Vector3; broken: number }

export function CrackTunnels({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const branches = useMemo(() => path.branches.filter((b) => b.kind === 'crack'), [path]);
  const built = useMemo(() => {
    if (branches.length === 0) return null;
    const archMat = new MeshStandardMaterial({ map: iceTexture(), color: '#ffffff', roughness: 0.25, metalness: 0, side: DoubleSide, emissive: new Color('#5fc8e0'), emissiveIntensity: 0.55 });
    const floorMat = new MeshStandardMaterial({ color: '#f4fbff', roughness: 0.8 });
    const slabMat = new MeshBasicMaterial({ map: crackTexture(), transparent: true, opacity: 0.94, side: DoubleSide, toneMapped: false });
    const f = makeFrame();
    const walls: Wall[] = [];
    const meshes: Object3D[] = [];
    for (const b of branches) {
      const g = tunnelGeometry(path, b);
      const arch = new Mesh(g.arch, archMat); arch.name = 'crack-tunnel'; arch.receiveShadow = true;
      const floor = new Mesh(g.floor, floorMat); floor.name = 'crack-tunnel-floor'; floor.receiveShadow = true;
      // the slab across the mouth, 1.2 m into the passage, facing the oncoming seals
      frameAt(path, b.id * ROUTE_BASE + 0.4, f);
      const at = f.p.clone().addScaledVector(f.r, lateralOfLane(b.def.lanes[0] ?? 0)).addScaledVector(f.u, ARCH_R * 0.55);
      const slab = new Mesh(new PlaneGeometry(ARCH_R * 2.2, ARCH_R * 2.1), slabMat);
      slab.name = 'crack-slab';
      slab.position.copy(at);
      slab.quaternion.setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone(), f.u.clone(), f.t.clone().negate()));
      meshes.push(arch, floor, slab);
      walls.push({ route: b.id, slab, at, fwd: f.t.clone(), up: f.u.clone(), right: f.r.clone(), broken: -1 });
    }
    // flying shards: one instanced box set, reused by whichever wall broke last
    const shards = new InstancedMesh(new BoxGeometry(0.35, 0.35, 0.08), new MeshStandardMaterial({ color: '#dff7ff', roughness: 0.15, emissive: new Color('#7fdcf0'), emissiveIntensity: 0.4 }), SHARDS);
    shards.name = 'crack-shards';
    shards.frustumCulled = false;
    shards.count = 0;
    meshes.push(shards);
    return { meshes, walls, shards, mats: [archMat, floorMat, slabMat] };
  }, [path, branches]);

  const burst = useRef<{ t: number; at: Vector3; vel: Vector3[]; spin: Vector3[] } | null>(null);
  useEffect(() => {
    if (!built) return;
    return runner.onEvents((events: readonly RaceEvent[]) => {
      for (const ev of events) {
        if (ev.type !== 'shortcut' || !ev.enter) continue;
        const w = built.walls.find((x) => x.route === ev.route);
        if (!w) continue;
        w.broken = 0;
        const vel: Vector3[] = [], spin: Vector3[] = [];
        for (let i = 0; i < SHARDS; i++) {
          const a = (i / SHARDS) * Math.PI * 2;
          vel.push(w.fwd.clone().multiplyScalar(5 + (i % 5)).addScaledVector(w.right, Math.cos(a) * 3.2).addScaledVector(w.up, 2 + Math.sin(a) * 2.6));
          spin.push(new Vector3((i % 3) - 1, ((i + 1) % 3) - 1, 1).multiplyScalar(6));
        }
        burst.current = { t: 0, at: w.at.clone(), vel, spin };
      }
    });
  }, [built, runner]);

  const m = useMemo(() => ({ mat: new Matrix4(), q: new Quaternion(), p: new Vector3(), e: new Vector3(), one: new Vector3(1, 1, 1) }), []);
  useFrame((_, dtRaw) => {
    if (!built) return;
    const dt = Math.min(dtRaw, 0.1);
    for (const w of built.walls) {
      if (w.broken < 0) continue;
      w.broken += dt;
      // gone, then it grows back from the middle
      const grow = Math.max(0, Math.min(1, (w.broken - REFORM) / 0.6));
      w.slab.visible = w.broken < 0.02 || grow > 0;
      w.slab.scale.setScalar(w.broken < 0.02 ? 1 : 0.05 + 0.95 * grow);
      if (grow >= 1) { w.broken = -1; w.slab.scale.setScalar(1); w.slab.visible = true; }
    }
    const b = burst.current;
    const sh = built.shards;
    if (!b) { sh.count = 0; return; }
    b.t += dt;
    if (b.t > 1.4) { burst.current = null; sh.count = 0; return; }
    for (let i = 0; i < SHARDS; i++) {
      const v = b.vel[i]!;
      m.p.copy(b.at).addScaledVector(v, b.t).addScaledVector(new Vector3(0, -1, 0), 4.9 * b.t * b.t);
      m.e.copy(b.spin[i]!).multiplyScalar(b.t);
      m.q.setFromAxisAngle(m.e.clone().normalize(), m.e.length());
      const s = 1 - b.t / 1.4;
      m.mat.compose(m.p, m.q, m.one.clone().multiplyScalar(0.6 + s));
      sh.setMatrixAt(i, m.mat);
    }
    sh.count = SHARDS;
    sh.instanceMatrix.needsUpdate = true;
  });

  useEffect(() => () => { if (built) { for (const o of built.meshes) { const mm = o as Mesh; mm.geometry?.dispose(); } for (const mt of built.mats) { mt.map?.dispose(); mt.dispose(); } } }, [built]);
  if (!built) return null;
  return <group name="crack-tunnels">{built.meshes.map((o, i) => <primitive key={i} object={o} />)}</group>;
}
