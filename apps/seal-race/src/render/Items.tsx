/**
 * Track items from the sim's item list, drawn as instanced library models
 * (ice-block, snowball, log, ramp, ice-patch, Ice Canyon kinds). Fish are
 * drawn by props/FishItems.tsx (bob, spin, squash-and-pop on pickup). Rolling items (the sim's
 * `movers`) are drawn at the mover's interpolated lane position, rolling as
 * they go; the sim collides against that same position.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { Group, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three';
import { LANE_W, frameAt, lateralOfLane, makeFrame, routeS } from './trackPath';
import type { TrackPath } from './trackPath';
import { hash01 } from './trackGeometry';
import { getModel } from './models/ModelLibrary';
import { FISH_HOVER, FishItems } from './props/FishItems';
import { ObstacleItems } from './props/ObstacleItems';
import { CanyonPillars } from './props/CanyonPillars';
import { SeatPickups } from './props/SeatPickups';
import { StormFx } from './StormFx';
import { TrickCallouts } from './TrickCallouts';
import { MEGA_RAMP } from './props/megaRamp';
import { MegaRamps } from './props/MegaRamps';
import { DashPanels } from './props/DashPanels';
import { logGlbParts, logGlbScale } from './props/logGlb';
import type { RaceRunner } from '../game/loop';
import type { ItemKind, TrackItem } from '../game/sim';

/** Item kind -> model name; kinds not listed use their own name (e.g. Ice Canyon 'icicle', 'boulder'). */
const MODEL_OF: Partial<Record<ItemKind, string>> = {
  fish: 'fish',
  'teal-fish': 'teal-fish',
  'ice-block': 'ice-block',
  snowball: 'snowball',
  log: 'log',
  ramp: 'ramp',
  'mega-ramp': 'mega-ramp',
  'mirror-ice': 'ice-patch',
  // 90 s tracks: a jagged lump of glacier ice (icefield, bonus) and the ice cathedral's columns
  'ice-chunk': 'ice-chunk-boulder',
  pillar: 'canyon-ice-pillar',
};

interface Placed {
  item: TrackItem;
  base: Matrix4;
  mover: number;
}

/** Draw distance of an item: on a branch (item.route) its route-virtual s, so it sits on the branch. */
export function itemS(item: TrackItem): number {
  return routeS(item.route ?? 0, item.s / 1000);
}

export function itemLateral(item: TrackItem): number {
  // laneOffset (presentation): nudge inside the lane, in lane units x 1000 (the Ice Canyon teal fish at the far edge)
  return item.lanes.reduce((a, l) => a + lateralOfLane(l), 0) / Math.max(1, item.lanes.length) + ((item.laneOffset ?? 0) / 1000) * LANE_W;
}

function baseMatrix(path: TrackPath, sM: number, lat: number, item: TrackItem): Matrix4 {
  const f = frameAt(path, sM, makeFrame());
  const p = f.p.clone().addScaledVector(f.r, lat);
  const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
  const jitter = item.kind === 'ice-block' ? (hash01(item.id) - 0.5) * 0.5 : 0;
  q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), jitter));
  if (item.kind === 'log' && getModel('log').source === 'glb') {
    // the log GLB is 1 m long: span its lanes plus a little overhang (props/logGlb.ts)
    return new Matrix4().compose(p, q, logGlbScale(item.lanes.length));
  }
  if (item.kind === 'pillar') {
    // a tall ice column filling one lane (the canyon pillar is 1 x 1.367 x 1.032 units)
    return new Matrix4().compose(p, q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), hash01(item.id, 3) * 6.28)), new Vector3(1.5, 1.5 * 3.2, 1.5));
  }
  if (item.kind === 'mega-ramp') {
    // the mega ramp (1 unit long, run-up from z = -1 to the lip at z = 0): its lip on the item's s (where the
    // sim lifts off), MEGA_RAMP.len long, MEGA_RAMP.w wide over its two lanes, MEGA_RAMP.lip high
    return new Matrix4().compose(p, q, new Vector3(MEGA_RAMP.w / MEGA_RAMP.unitW, MEGA_RAMP.lip / MEGA_RAMP.unitH, MEGA_RAMP.len));
  }
  // the upright crystal spikes (every third chunk, ObstacleItems' CHUNK_VARIANTS) stand taller on the same footprint;
  // the boulder rises into a clear mound
  if (item.kind === 'ice-chunk') {
    const v = item.id % 3;
    const k = 0.9 + hash01(item.id, 5) * 0.25;
    return new Matrix4().compose(p, q, new Vector3(1.45, v === 1 ? 2.1 : v === 0 ? 1.6 : 1.3, 1.45).multiplyScalar(k));
  }
  const span = item.kind === 'log' ? Math.max(1, item.lanes.length) / 2 : item.kind === 'ramp' || item.kind === 'mirror-ice' ? 1 : 1;
  return new Matrix4().compose(p, q, new Vector3(span, 1, 1));
}

/** A mega ramp's lip (route-virtual s, metres) and centre lateral. */
const rampAt = (item: TrackItem) => ({ s: itemS(item), lat: itemLateral(item) });

export function Items({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const items = runner.config.track.items;
  const setup = useMemo(() => {
    const byKind = new Map<ItemKind, Placed[]>();
    const fish: { item: TrackItem; base: Matrix4 }[] = [];
    // the ice cathedral's 'pillar' obstacles: drawn by CanyonPillars (LOD, culled, the ice look)
    const pillars: Matrix4[] = [];
    const dashes: Matrix4[] = [];
    const megaRamps: TrackItem[] = [];
    for (const item of items) {
      if (item.kind === 'mega-ramp') { megaRamps.push(item); continue; } // drawn by props/MegaRamps (bent to the road)
      if (item.kind === 'fish' || item.kind === 'teal-fish') {
        // fish are drawn by FishItems (one shared model, bob/spin, squash-and-pop)
        fish.push({ item, base: baseMatrix(path, itemS(item), itemLateral(item), item) });
        continue;
      }
      if (item.kind === 'pillar') { pillars.push(baseMatrix(path, itemS(item), itemLateral(item), item)); continue; }
      if (item.kind === 'dash') { dashes.push(baseMatrix(path, itemS(item), itemLateral(item), item)); continue; }
      if (item.kind === 'snowball' || item.kind === 'ice-block' || item.kind === 'ice-chunk') continue; // drawn by props/ObstacleItems (GLBs, rolling, hit FX)
      if ((item.kind as string) === 'snowball-pickup') continue; // drawn by props/Interactions (pedestal, pulse, respawn)
      const mover = runner.moverIndex(item.id);
      // a rolling item's lanes list every lane it sweeps: start it at its mover position
      const lat = mover >= 0 ? lateralOfLane(runner.moverLane(mover, 1)) : itemLateral(item);
      const list = byKind.get(item.kind) ?? [];
      list.push({ item, base: baseMatrix(path, itemS(item), lat, item), mover });
      byKind.set(item.kind, list);
    }
    const group = new Group();
    group.name = 'items';
    const meshes = new Map<ItemKind, InstancedMesh[]>();
    for (const [kind, list] of byKind) {
      const model = getModel(MODEL_OF[kind] ?? kind);
      const src = kind === 'log' && model.source === 'glb' ? logGlbParts(model.parts) : model.parts;
      const parts = src.map((part) => {
        const m = new InstancedMesh(part.geometry, part.material, list.length);
        list.forEach((pl, i) => m.setMatrixAt(i, pl.base));
        m.computeBoundingSphere();
        m.frustumCulled = false;
        group.add(m);
        return m;
      });
      meshes.set(kind, parts);
    }
    return { byKind, meshes, group, fish, pillars, dashes, megaRamps };
  }, [path, items, runner]);
  // instance buffers are per race (the geometries are the library's): free them when the race unmounts
  useEffect(() => () => { for (const ms of setup.meshes.values()) for (const m of ms) m.dispose(); }, [setup]);

  const tmp = useMemo(() => ({ m: new Matrix4(), r: new Matrix4(), t: new Matrix4(), zero: new Matrix4().makeScale(0, 0, 0), f: makeFrame(), q: new Quaternion(), v: new Vector3(), one: new Vector3(1, 1, 1) }), []);

  useFrame((state) => {
    const t = state.clock.elapsedTime;
    const claimed = runner.state.claimed;
    const alpha = runner.alphaHint;
    for (const [kind, list] of setup.byKind) {
      const isFish = kind === 'fish' || kind === 'teal-fish';
      const anyMover = list.some((p) => p.mover >= 0);
      if (!isFish && !anyMover) continue;
      const parts = setup.meshes.get(kind)!;
      list.forEach((pl, i) => {
        let m: Matrix4;
        if (isFish) {
          if ((claimed[pl.item.id] ?? -1) >= 0) m = tmp.zero;
          else {
            const ph = pl.item.id * 0.7;
            tmp.t.makeTranslation(0, 0.75 + Math.sin(t * 3 + ph) * 0.15, 0);
            tmp.r.makeRotationY(t * 2.4 + ph);
            m = tmp.m.copy(pl.base).multiply(tmp.t).multiply(tmp.r);
            if (kind === 'teal-fish') m.multiply(tmp.t.makeScale(1.4, 1.4, 1.4));
          }
        } else if (pl.mover >= 0) {
          // rolling across lanes: position from the sim, spin from the distance covered
          const laneF = runner.moverLane(pl.mover, alpha);
          const lat = lateralOfLane(laneF);
          frameAt(path, pl.item.s / 1000, tmp.f);
          tmp.v.copy(tmp.f.p).addScaledVector(tmp.f.r, lat);
          tmp.q.setFromRotationMatrix(tmp.r.makeBasis(tmp.f.r.clone().negate(), tmp.f.u, tmp.f.t));
          tmp.m.compose(tmp.v, tmp.q, tmp.one);
          const roll = (lat / 0.72) * (LANE_W / LANE_W);
          tmp.t.makeTranslation(0, 0.66, 0).multiply(tmp.r.makeRotationZ(roll)).multiply(new Matrix4().makeTranslation(0, -0.66, 0));
          m = tmp.m.multiply(tmp.t);
        } else return;
        for (const p of parts) p.setMatrixAt(i, m);
      });
      for (const p of parts) p.instanceMatrix.needsUpdate = true;
    }
  });

  return (
    <>
      <primitive object={setup.group} />
      <FishItems runner={runner} placed={setup.fish} />
      <DashPanels matrices={setup.dashes} />
      <MegaRamps path={path} ramps={setup.megaRamps} at={rampAt} />
      <TrickCallouts runner={runner} />
      {setup.pillars.length > 0 && <group name="item-pillars"><CanyonPillars matrices={setup.pillars} glow /></group>}
      <ObstacleItems path={path} runner={runner} />
      {/* catch-up fish and Kaspa coins: the player's own, per seat */}
      <SeatPickups path={path} runner={runner} />
      {/* the final sprint DAG storm: trails, sparks, the receiver's charge orb, HUD state */}
      <StormFx runner={runner} />
    </>
  );
}

export function itemWorldPos(path: TrackPath, item: TrackItem, out: Vector3): Vector3 {
  const f = frameAt(path, itemS(item), makeFrame());
  const h = item.kind === 'fish' || item.kind === 'teal-fish' ? FISH_HOVER : 0.75;
  return out.copy(f.p).addScaledVector(f.r, itemLateral(item)).addScaledVector(f.u, h);
}
