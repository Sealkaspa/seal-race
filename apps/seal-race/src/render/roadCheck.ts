/**
 * Road-corridor intrusion check (debug, `window.__sealRoadCheck()`): finds
 * anything wall-like standing inside the driven corridor of ANOTHER part of
 * the course (a spiral level, the next switchback, a wall chord across a
 * tight turn).
 *
 * The corridor at every 1 m of the main track: |lateral| < road half width +
 * `pad`, height 0.35..3.2 m above the surface, ±0.6 m along. Tested:
 *  - every vertex of every mesh in the scene (instanced meshes per instance,
 *    vertices subsampled), except the road surfaces, the racers, fish, items
 *    and effects;
 *  - every EdgeKit segment as the bend shader draws it (sampled along its
 *    length and across its depth and height on the track frames).
 * Points whose own course distance is within `own` metres of the corridor
 * sample are skipped (a wall beside its own road is not an intrusion).
 */
import { AdditiveBlending, InstancedMesh, Matrix4, Mesh, Vector3 } from 'three';
import type { BufferGeometry, Object3D, Scene } from 'three';
import { frameAt, halfWidthAt, makeFrame } from './trackPath';
import type { TrackPath } from './trackPath';
import { edgeKitLayout, EDGE_MODELS } from './walls/EdgeKit';

export interface Intrusion { what: string; s: number; lat: number; h: number; x: number; y: number; z: number }

interface Sample { s: number; p: Vector3; t: Vector3; r: Vector3; u: Vector3; w: number }

const SKIP = /seal|fish|dag|fx|particle|trail|item|obstacle|road|curb|snow-bank|label|shadow|stand-in|confetti|bubble|jelly|light-shaft|shaft|sky|backdrop|cloud|weather|halo|glint|spray|ice-look\/snowball|ice-look\/ice-block|ice-chunk|ice-look\/log|ice-patch|mirror|start-pod|trophy|prop-iceCells|ramp|dive-hole|pickup|interactions|dash-panels/i;

function course(path: TrackPath): { samples: Sample[]; grid: Map<string, Sample[]> } {
  const samples: Sample[] = [];
  const grid = new Map<string, Sample[]>();
  const f = makeFrame();
  for (let s = 0; s <= path.length; s += 1) {
    frameAt(path, s, f);
    const sm: Sample = { s, p: f.p.clone(), t: f.t.clone(), r: f.r.clone(), u: f.u.clone(), w: halfWidthAt(s) };
    samples.push(sm);
    const k = `${Math.floor(sm.p.x / 8)},${Math.floor(sm.p.z / 8)}`;
    const l = grid.get(k) ?? [];
    l.push(sm);
    grid.set(k, l);
  }
  return { samples, grid };
}

export function roadCheck(scene: Scene, path: TrackPath, pad = 0.15, own = 12, step = 5): Intrusion[] {
  const { grid } = course(path);
  const out: Intrusion[] = [];
  const seen = new Set<string>();
  const d = new Vector3();
  const test = (p: Vector3, what: string, ownS: number | null) => {
    const cx = Math.floor(p.x / 8), cz = Math.floor(p.z / 8);
    for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
      for (const sm of grid.get(`${cx + i},${cz + j}`) ?? []) {
        if (ownS !== null && Math.abs(sm.s - ownS) < own) continue;
        // the course's two ends: the start pads and the wall closing the road behind the grid are by design
        if (sm.s < 1 || sm.s > path.length - 1) continue;
        d.subVectors(p, sm.p);
        const along = d.dot(sm.t);
        if (Math.abs(along) > 0.6) continue;
        const lat = d.dot(sm.r), h = d.dot(sm.u);
        if (Math.abs(lat) < sm.w + pad && h > 0.35 && h < 3.2) {
          const key = `${what}@${Math.round(sm.s)}`;
          if (!seen.has(key)) { seen.add(key); out.push({ what, s: Math.round(sm.s), lat: +lat.toFixed(1), h: +h.toFixed(1), x: +p.x.toFixed(1), y: +p.y.toFixed(1), z: +p.z.toFixed(1) }); }
          return;
        }
      }
    }
  };

  // ---- scene meshes (their own s is unknown: a wall beside its own road is outside |lat| < w anyway)
  const v = new Vector3(), m = new Matrix4();
  scene.updateMatrixWorld(true);
  scene.traverse((o: Object3D) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    let name = o.name || o.type;
    for (let q = o.parent; q && q !== scene; q = q.parent) name = `${q.name || q.type}/${name}`;
    const mat0 = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
    const matName = mat0?.name || `${mat0?.type ?? ''}:${(mesh.geometry as BufferGeometry).getAttribute('position')?.count ?? 0}v`;
    name = `${name} [${matName}]${o.userData.from !== undefined ? ` chunk@${Math.round(o.userData.from)}` : ''}`;
    if (SKIP.test(name)) return;
    if ((mesh as unknown as { isSkinnedMesh?: boolean }).isSkinnedMesh) return;
    // hidden (the results trophy parked at the origin), opted out (in-lane by design: seal ropes), or not solid: additive / no-depth-write shells are glows, auras,
    // halos, puffs and decals a seal passes through (the boost aura round every seal, for one)
    for (let q: Object3D | null = o; q && q !== scene; q = q.parent) if (q.userData.roadCheckSkip || !q.visible) return;
    if (mat0 && (mat0.blending === AdditiveBlending || (mat0.transparent && !mat0.depthWrite))) return;
    const pos = (mesh.geometry as BufferGeometry).getAttribute('position');
    // cards and quads (light pools, sprites, sheets of effects) are not walls
    if (!pos || pos.count <= 4) return;
    const inst = (mesh as InstancedMesh).isInstancedMesh ? (mesh as InstancedMesh) : null;
    const n = inst ? inst.count : 1;
    const vs = Math.max(1, Math.floor(pos.count / (inst ? 400 : 6000)));
    for (let k = 0; k < n; k++) {
      if (inst) { inst.getMatrixAt(k, m); m.premultiply(mesh.matrixWorld); } else m.copy(mesh.matrixWorld);
      for (let i = 0; i < pos.count; i += vs) {
        v.fromBufferAttribute(pos, i).applyMatrix4(m);
        test(v, name, null);
      }
    }
  });

  // ---- EdgeKit segments, mapped like the bend shader (model x along the track, z outward, y up)
  const f = makeFrame();
  const lay = edgeKitLayout(path);
  for (const kind of Object.keys(lay) as (keyof typeof lay)[]) {
    if (kind === 'snow') continue; // the curb band is outside the road by design
    const size = EDGE_MODELS[kind as keyof typeof EDGE_MODELS]?.size ?? [1, 1, 1];
    for (const seg of lay[kind]) {
      for (let a = -seg.len / 2; a <= seg.len / 2; a += 1) {
        const s = seg.s + a;
        frameAt(path, s, f);
        const w = halfWidthAt(s);
        for (const dz of [-0.5, 0, 0.5]) {
          const lat = seg.side * (w + seg.d + dz * size[2]! * seg.sz);
          for (const hy of [0.4, 1.5, 3]) {
            if (hy > size[1]! * seg.sy) continue;
            v.copy(f.p).addScaledVector(f.r, lat).addScaledVector(f.u, seg.h + hy);
            test(v, `edgekit-${kind}`, s);
          }
        }
      }
    }
  }
  void step;
  return out.sort((a, b) => a.s - b.s);
}
