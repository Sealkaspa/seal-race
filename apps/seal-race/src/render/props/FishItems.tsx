/**
 * The fish collectibles. Every fish, gold and teal, is one shared
 * model ('fish': the GLB in public/models/fish.glb, or the procedural
 * fish if the file is missing), drawn as one InstancedMesh per part per kind.
 *  - gold fish: glossy metallic gold on the GLB texture (see goldFrom);
 *  - rare teal fish: LOOK's MAT.fishTeal crystal plus a MAT.fishHaloTeal
 *    sprite halo, a little bigger;
 *  - idle: bob up and down and spin slowly, each with its own phase;
 *  - respawn: when the sim gives a taken fish back, it pops in (0 -> 1 with a
 *    small overshoot over 0.3 s) with a little gold sparkle;
 *  - pickup: the sim's 'fish' event starts a squash-and-pop (a quick scale
 *    punch, then the fish shrinks away); a claimed fish with no event seen
 *    (e.g. after a seek) is simply hidden.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { Color, Group, InstancedMesh, Matrix4, MeshPhysicalMaterial, Quaternion, Sprite, Vector3 } from 'three';
import type { MeshStandardMaterial } from 'three';
import { MAT } from '../look/materials';
import type { Material } from 'three';
import { getModel } from '../models/ModelLibrary';
import { propMaterial, propQuality } from './materials';
import { PuffPool } from './SnowPuffs';
import type { RaceRunner } from '../../game/loop';
import type { TrackItem } from '../../game/sim';

/** Body length on the track, metres (the GLB is 1 unit long). */
const FISH_SHOW_DIST = 75;
/** Beyond this the fish use their far LOD (fish-lod1.glb, 2.5k tris, textured, looks the same at this size); Medium uses 22 m. */
export const FISH_LOD_DIST = 35;
const FAR_TMP = new Vector3();

export const FISH_SIZE_GOLD = 0.6;
export const FISH_SIZE_TEAL = 0.8;
/** Height of the fish centre above the snow. */
export const FISH_HOVER = 0.36;
const POP_S = 0.34;
/** Respawn pop-in time (s). */
const RESPAWN_S = 0.3;
const UP_TMP = new Vector3();
/** 0 -> 1 with a small overshoot (about 1.1 at the peak). */
function easeOutBack(x: number): number {
  const c1 = 1.2, c3 = c1 + 1;
  return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
}

const goldCache = new WeakMap<Material, Material>();
/**
 * Gold fish material: polished metallic gold #FFC56B carrying the GLB's
 * texture (painted eyes and fins) with a soft warm glow. Deliberately without
 * a bright fresnel rim: with bloom the rim read as a halo ring around every
 * gold fish (lead review); only the rare teal fish gets a halo.
 */
export function goldFrom(src: Material): Material {
  const hit = goldCache.get(src);
  if (hit) return hit;
  const s = src as MeshStandardMaterial;
  const m = new MeshPhysicalMaterial({
    name: 'fish-gold', map: s.map ?? null, color: new Color(s.map ? '#ffe2a0' : '#ffc56b'),
    metalness: 0.75, roughness: 0.24, clearcoat: 0.8, clearcoatRoughness: 0.1,
    emissive: new Color('#ffa83a'), emissiveMap: s.map ?? null, emissiveIntensity: 0.5,
    // the high-quality fish carries its scale relief in a normal map
    normalMap: s.normalMap ?? null,
  });
  if (s.normalMap) m.normalScale.copy(s.normalScale);
  goldCache.set(src, m);
  return m;
}

interface Placed { item: TrackItem; base: Matrix4; teal: boolean; idx: number; ph: number }

export function FishItems({ runner, placed }: { runner: RaceRunner; placed: { item: TrackItem; base: Matrix4 }[] }) {
  const setup = useMemo(() => {
    const model = getModel('fish');
    const glb = model.source === 'glb';
    const gold: Placed[] = [], teal: Placed[] = [];
    for (const p of placed) {
      const isTeal = p.item.kind === 'teal-fish';
      const list = isTeal ? teal : gold;
      list.push({ ...p, teal: isTeal, idx: list.length, ph: (p.item.id * 0.618) % 1 * Math.PI * 2 });
    }
    const group = new Group();
    // near: the full fish; far (beyond FISH_LOD_DIST): the 2.5k-tri LOD with the same textured material
    const lod = getModel('fish-lod1');
    const make = (list: Placed[], teal: boolean, far: boolean) => {
      const src = far && glb && lod.source === 'glb' ? lod.parts : model.parts;
      return src.map((part, i) => {
        const base = model.parts[i] ?? model.parts[0]!;
        const mat = teal ? (glb ? MAT.fishTeal : propMaterial('fishTeal')) : glb ? goldFrom(base.material) : base.material;
        const m = new InstancedMesh(part.geometry, mat, Math.max(1, list.length));
        m.count = 0;
        m.frustumCulled = true;
        group.add(m);
        return m;
      });
    };
    // the procedural fallback is ~0.62 m long: bring both to the same size
    const unit = glb ? 1 : 1 / 0.62;
    // soft additive halo behind each rare teal fish (LOOK's sprite material)
    const sparkle = new PuffPool(8, 16, { fall: new Vector3(0, -0.8, 0), color: '#fff4d6', rim: '#ffd27a', alpha: 1 });
    group.add(sparkle.points);
    const halos = teal.map(() => {
      const sp = new Sprite(MAT.fishHaloTeal);
      sp.renderOrder = 3;
      group.add(sp);
      return sp;
    });
    return { gold, teal, goldMeshes: make(gold, false, false), goldFar: make(gold, false, true), tealMeshes: make(teal, true, false), tealFar: make(teal, true, true), group, unit, halos, sparkle, wasTaken: new Map<number, boolean>(), respawnAt: new Map<number, number>() };
  }, [placed]);

  // squash-and-pop start time per item id (render clock seconds)
  const pops = useMemo(() => new Map<number, number>(), []);
  const clock = useMemo(() => ({ now: 0 }), []);
  useEffect(() => runner.onEvents((events) => {
    // a fish can be taken again after it respawns: start a new pop unless one is still running
    for (const ev of events) if (ev.type === 'fish' && !(clock.now - (pops.get(ev.item) ?? -99) < POP_S)) pops.set(ev.item, clock.now);
  }), [runner, pops, clock]);

  const tmp = useMemo(() => ({ m: new Matrix4(), off: new Vector3(), q: new Quaternion(), s: new Vector3(), up: new Vector3(0, 1, 0), local: new Matrix4(), zero: new Matrix4().makeScale(0, 0, 0) }), []);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    clock.now = t;
    setup.sparkle.setViewport(state.size.height, state.gl.getPixelRatio());
    const claimed = runner.state.claimed;
    for (const [list, meshes, farMeshes, size] of [[setup.gold, setup.goldMeshes, setup.goldFar, FISH_SIZE_GOLD], [setup.teal, setup.tealMeshes, setup.tealFar, FISH_SIZE_TEAL]] as const) {
      if (!list.length) continue;
      let nNear = 0, nFar = 0;
      for (const pl of list) {
        let m: Matrix4 = tmp.zero;
        const id = pl.item.id;
        const taken = (claimed[id] ?? -1) >= 0;
        // respawn (the sim gives a taken fish back after a second): a soft pop-in with a little overshoot and a sparkle
        const wasTaken = setup.wasTaken.get(id) ?? false;
        if (wasTaken && !taken) {
          setup.respawnAt.set(id, t);
          setup.sparkle.emit(FAR_TMP.setFromMatrixPosition(pl.base).addScaledVector(UP_TMP.setFromMatrixColumn(pl.base, 1).normalize(), FISH_HOVER), { count: 16, speed: [0.3, 1.2], vy: [0.2, 1.4], size: [0.04, 0.09], jitter: 0.4, spread: Math.PI * 2 });
        }
        setup.wasTaken.set(id, taken);
        const rk = (t - (setup.respawnAt.get(id) ?? -99)) / RESPAWN_S;
        const appear = rk >= 0 && rk < 1 ? easeOutBack(rk) : 1;
        // far fish (and their halos) stay hidden: their glow otherwise reads through the fog (TRACK)
        const far = state.camera.position.distanceToSquared(FAR_TMP.setFromMatrixPosition(pl.base)) > FISH_SHOW_DIST * FISH_SHOW_DIST;
        const popT = pops.get(id);
        const k = popT === undefined ? -1 : (t - popT) / POP_S;
        if (!far && (!taken || (k >= 0 && k < 1))) {
          const bob = Math.sin(t * 2.2 + pl.ph) * 0.06;
          const spin = t * 0.9 + pl.ph;
          let sx = 1, sy = 1;
          let lift = 0;
          if (k >= 0 && k < 1) {
            // punch: squash flat, stretch tall, then shrink away
            if (k < 0.3) { const a = Math.sin((k / 0.3) * Math.PI); sx = 1 + 0.35 * a; sy = 1 - 0.3 * a; }
            else if (k < 0.55) { const a = Math.sin(((k - 0.3) / 0.25) * Math.PI); sx = 1 - 0.15 * a; sy = 1 + 0.45 * a; }
            else { const a = 1 - (k - 0.55) / 0.45; sx = sy = 1.15 * a * a; }
            lift = k * 0.5;
          }
          const sc = size * setup.unit * appear;
          tmp.off.set(0, FISH_HOVER + bob + lift, 0);
          tmp.q.setFromAxisAngle(tmp.up, spin);
          tmp.s.set(sc * sx, sc * sy, sc * sx);
          tmp.local.compose(tmp.off, tmp.q, tmp.s);
          m = tmp.m.copy(pl.base).multiply(tmp.local);
        }
        if (m !== tmp.zero) {
          // only drawn fish take a slot: near ones the full model, far ones the LOD
          const lodD = propQuality() === 'high' ? FISH_LOD_DIST : 22;
          const near = state.camera.position.distanceToSquared(FAR_TMP.setFromMatrixPosition(m)) < lodD * lodD;
          if (near) { for (const mesh of meshes) mesh.setMatrixAt(nNear, m); nNear++; }
          else { for (const mesh of farMeshes) mesh.setMatrixAt(nFar, m); nFar++; }
        }
        if (pl.teal) {
          const h = setup.halos[pl.idx]!;
          if (m === tmp.zero) h.visible = false;
          else {
            h.visible = true;
            h.position.setFromMatrixPosition(m);
            const hs = size * 1.6 * Math.max(0.01, tmp.s.x / (size * setup.unit));
            h.scale.set(hs, hs, 1);
          }
        }
      }
      for (const [ms, n] of [[meshes, nNear], [farMeshes, nFar]] as const) {
        for (const mesh of ms) {
          mesh.count = n;
          mesh.instanceMatrix.needsUpdate = true;
          mesh.computeBoundingSphere();
        }
      }
    }
  });

  return <primitive object={setup.group} />;
}
