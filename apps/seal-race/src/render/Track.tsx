/**
 * Glacier Run environment, four layers:
 *  1. track path   - the spline (trackPath.ts, data in src/tracks/*.json)
 *  2. snow road    - one cross-section swept along the spline: flat 5-lane
 *                    surface, low rounded berms, then per-section terrain
 *                    (ice ledge with a cliff to the valley floor, glowing ice
 *                    wall, frozen river, inner shoulder of the hairpin)
 *  3. sections + props - rule-driven placement from the track data (berm,
 *                    shoulder, lane), every repeated prop instanced, all
 *                    models fetched by name through the ModelLibrary
 *  4. backdrop     - Backdrop.tsx (sky dome, flat mountain/cliff cards, fog, sun)
 * No lane lines anywhere; the checkered finish strip is the only marking.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  BufferGeometry, CanvasTexture, Color, Group, InstancedMesh, Matrix4, Mesh, MeshBasicMaterial, Object3D,
  PlaneGeometry, Quaternion, Vector3,
} from 'three';
import { HALF_W, curvAt, frameAt, frameMatrix, halfWidthAt, lateralOfLane, mainSOf, makeFrame, spansOf } from './trackPath';
import type { PropRule, TrackPath } from './trackPath';
import { checkerTexture, extrude, hash01, ownedTexture } from './trackGeometry';
import type { ProfilePoint } from './trackGeometry';
import { getModel } from './models/ModelLibrary';
import { iceLook } from './props/iceLook';
import { BUNTING_TOP_Y, STAND_LEN, buildBuntingSpan, crowdSlots } from './props';
import { TrackArch } from './props/TrackArch';
import { PineSnowPuffs } from './props/SnowPuffs';
import { PineForest } from './props/PineForest';
import { GlacierCliffs } from './props/GlacierCliffs';
import { CanyonPillars } from './props/CanyonPillars';
import { FrozenSurprises, frozenWallSpots } from './props/FrozenSurprises';
import { IceChunks } from './props/IceChunks';
import { LodProp } from './props/LodProp';
import { softCliffLook } from './props/softMap';
import { KaspaBanners } from './props/KaspaBanners';
import { SnowClumps } from './props/SnowClumps';
import { freezeStatic } from './props/freezeStatic';
import { GlacierFinish } from './props/GlacierFinish';
import { GlacierLandmarks, logoDecals, placementMatrix } from './props/GlacierLandmarks';
import { glacierLayout } from './props/glacierLayout';
import { GlacierDressing } from './props/GlacierDressing';

const NO_MATS: Matrix4[] = [];
import { Igloos, glacierIglooAnchors, iglooLayout } from './props/Igloos';
import { CanyonEnv, spiralPillarStack } from './CanyonEnv';
import { ChunkStreamer, VIEW_STEP_M, chunkView, disposeTrackObjects, standIns, tinyLike, viewWindow } from './chunks';
import { batchGeometry, buildBuntingBatch, buildTerrainBatch } from './terrain/batch';
import type { BatchJob, BuntingBatch, BuntingJob, TerrainBatch } from './terrain/batch';
import { propMaterial } from './props/materials';
import { workerBatch } from './terrain/client';
import { BERM_OUT, BERM_SAMPLES, SNOW, groundH, roadProfile, sideTerrainAt, terrainSide } from './terrain/glacier';
export { BERM_H, BERM_OUT, BERM_SAMPLES, bermShape, groundH, kindAt, sideTerrainAt } from './terrain/glacier';
import { EDGE_VISIBLE, EdgeKit, FLUTE_GLACIER, fluteWall } from './walls';
import { CanyonIce } from './props/CanyonIce';
import { CanyonLandmarks, hasCrystalArch } from './props/CanyonLandmarks';
import { Tunnels } from './props/Tunnels';
import { Trophy } from './props/Trophy';
import { useUi } from '../store';
import { RockScatter } from './props/RockScatter';
import { StartPods } from './props/StartPods';
import type { ModelPart } from './models/ModelLibrary';
import { MAT, variant } from './look/materials';
import { ROAD_LOOK } from './look/surfaces';
import { useLookQuality } from './look/quality';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { Material } from 'three';
import { compileAll, frameShared, startLayoutLateral } from './shared';
import { PLAYER_SEAT } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import type { SectionKind } from '../game/sim';
import { lineupTrophySpot } from './FinishLineup';

const C = (h: string) => new Color(h);

/** Chunk windows (metres from the player): the road/terrain reaches further than the props so the course never ends in view. */
export const TERRAIN_WINDOW = { prebuild: 360, ahead: 340, behind: 40, dispose: 80 };
/** Road/terrain batch length (m): built in the chunk worker, one mesh per material per batch. */
export const TERRAIN_CHUNK_M = 90;
/** Bunting chunk length (m): one rope and one flag mesh per chunk (the instanced rule props are windowed, not chunked). */
export const PROP_CHUNK_M = 90;
export const PROP_WINDOW = { prebuild: 200, ahead: 160, behind: 30, dispose: 60 };
const TUNNEL_R = 8.9;
const TUNNEL_FLAT = 0.82;

// ------------------------------------------------------------------ helpers

// frameMatrix lives in trackPath.ts (the lobby's igloos use it without pulling in the race scene)
export { frameMatrix };

/** Per-post variety for fence posts: yaw about the post, a lean of up to ~3 degrees, 0.92-1.08 width, 0.97-1.04 height. */
function varyPosts(mats: Matrix4[], seed: number): Matrix4[] {
  const q = new Quaternion(), e = new Matrix4(), axis = new Vector3();
  return mats.map((m, i) => {
    const a = hash01(i * 3.7, seed), b = hash01(i * 1.3, seed + 7), c = hash01(i * 5.1, seed + 3);
    q.setFromAxisAngle(axis.set(0, 1, 0), a * Math.PI * 2);
    e.makeRotationFromQuaternion(q);
    const lean = new Matrix4().makeRotationAxis(axis.set(Math.cos(b * 6.28), 0, Math.sin(b * 6.28)), (c - 0.5) * 0.1);
    const w = 0.92 + 0.16 * b, h = 0.97 + 0.07 * c;
    return m.clone().multiply(lean).multiply(e).scale(new Vector3(w, h, w));
  });
}

/** Glacier ice walls come from WALLS' EdgeKit, not the swept wall planes. */
const EDGE_KIT_WALLS = true;

/** Glacier: end of the start + downhill dressing (m), and where it is hidden from view (the obstacle stretch). */
const EARLY_END = 172;
const EARLY_HIDE = 258;

/** Draw a loaded model (all its parts) as instanced meshes. */
export function instanced(name: string, mats: Matrix4[]): Group {
  return instancedParts(getModel(name).parts, mats);
}

export function instancedParts(parts: ModelPart[], mats: Matrix4[]): Group {
  const g = new Group();
  if (!mats.length) return g;
  for (const part of parts) {
    const m = new InstancedMesh(part.geometry, part.material, mats.length);
    mats.forEach((mx, i) => m.setMatrixAt(i, mx));
    m.computeBoundingSphere();
    g.add(m);
  }
  return g;
}

interface SpanLike { from: number; to: number; turnDeg: number }

function ruleSpans(path: TrackPath, section: string): SpanLike[] {
  if (section === 'line') return [{ from: path.length, to: path.end, turnDeg: 0 }];
  return spansOf(path, section as SectionKind);
}

// ------------------------------------------------------------------ component

/**
 * Rule-driven props from the track data (berm, shoulder, inside/outside of a
 * turn, lane), each model instanced, plus PROPS' bunting between consecutive
 * poles of a rule with `bunting: true`. Shared by every track.
 */
/** The fence post's rope ring in its own units. */
const FENCE_RING = new Vector3(0.009, 0.669, 0.12);
/** Rule models drawn by their own components (LOD, shaders), not as a plain instanced group. */
const OWN_DRAW = new Set(['pine', 'canyon-ice-pillar', 'fence-post', 'kaspa-banner', ...['glacier-cliff-a', 'glacier-cliff-b', 'glacier-cliff-c', 'ice-chunk-boulder', 'ice-chunk-shard', 'ice-chunk-slab', 'ice-chunk-cluster']]);
/** Set pieces placed by rules (90 s sections): drawn with LOD and the ice look. */
const RULE_PROPS: Record<string, { near: number; far: number; look: (m: Material) => Material }> = {
  'glacier-cliff-a': { near: 120, far: 900, look: softCliffLook },
  'glacier-cliff-b': { near: 120, far: 900, look: softCliffLook },
  'glacier-cliff-c': { near: 120, far: 900, look: softCliffLook },
  'ice-chunk-boulder': { near: 35, far: 160, look: (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }) },
  'ice-chunk-shard': { near: 35, far: 160, look: (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }) },
  'ice-chunk-slab': { near: 35, far: 160, look: (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }) },
  'ice-chunk-cluster': { near: 35, far: 160, look: (m) => iceLook(m, { key: 'rule-ice-chunk', transmission: 0, rim: 0.5 }) },
};

/** The rule-placed owner set pieces of a rule-props build (glacier cliffs up close, ice chunks). */
function RulePropSet({ byModel }: { byModel: Map<string, Matrix4[]> }) {
  return (
    <>
      {Object.entries(RULE_PROPS).map(([name, o]) => {
        const m = byModel.get(name);
        return m && m.length ? <LodProp key={name} name={name} matrices={m} near={o.near} far={o.far} shadow={0} look={o.look} /> : null;
      })}
    </>
  );
}

export interface RuleInstancer {
  group: Group;
  /** Show the placements with behind < (s - player) ... ahead (metres). Cheap when nothing changed. */
  update: (s: number, behind: number, ahead: number) => void;
}

/**
 * The plain instanced rule props of a chunked track as ONE instanced mesh per model part:
 * the placements are sorted by distance; each frame the ones inside the draw window are copied to the front
 * of the instance buffer (only when the window's set changed) and `count` is set. Draws per part: 1, for any
 * window length (the 30 m chunks drew one per part per chunk in view).
 */
function ruleInstancer(list: { name: string; s: number; m: Matrix4 }[], from: number): RuleInstancer {
  const group = new Group();
  group.name = 'rule-props';
  const models: { s: Float64Array; m: Matrix4[]; meshes: InstancedMesh[]; lo: number; hi: number }[] = [];
  const byName = new Map<string, { s: number; m: Matrix4 }[]>();
  for (const e of list) { const l = byName.get(e.name) ?? []; l.push(e); byName.set(e.name, l); }
  for (const [name, l] of byName) {
    l.sort((a, b) => a.s - b.s);
    const meshes = getModel(name).parts.map((part) => {
      const im = new InstancedMesh(part.geometry, part.material, l.length);
      im.count = 0;
      // an empty instanced mesh still costs a draw: hidden until its model has placements in the window
      im.visible = false;
      // the instances change with the window: no stale bounds (the window is around the camera anyway)
      im.frustumCulled = false;
      im.matrixAutoUpdate = false;
      im.name = `rule-${name}`;
      group.add(im);
      return im;
    });
    models.push({ s: Float64Array.from(l.map((e) => e.s)), m: l.map((e) => e.m), meshes, lo: -1, hi: -1 });
  }
  const lower = (a: Float64Array, x: number) => { let lo = 0, hi = a.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (a[mid]! < x) lo = mid + 1; else hi = mid; } return lo; };
  const update = (s: number, behind: number, ahead: number) => {
    // the window of the old 30 m prop chunks, exactly (a placement shows with the chunk it was in)
    const [wlo, whi] = viewWindow(s, from, behind, ahead, VIEW_STEP_M);
    for (const md of models) {
      const lo = lower(md.s, wlo), hi = lower(md.s, whi);
      if (lo === md.lo && hi === md.hi) continue;
      md.lo = lo; md.hi = hi;
      for (const im of md.meshes) {
        for (let k = lo; k < hi; k++) im.setMatrixAt(k - lo, md.m[k]!);
        im.count = hi - lo;
        im.visible = hi > lo;
        if (hi > lo) { im.instanceMatrix.clearUpdateRanges(); im.instanceMatrix.addUpdateRange(0, (hi - lo) * 16); im.instanceMatrix.needsUpdate = true; }
      }
    }
  };
  return { group, update };
}

export interface RuleProps {
  props: Group;
  buntingGroup: Group;
  byModel: Map<string, Matrix4[]>;
  /** The bunting of [a, b) only (chunked rendering), on the main thread. */
  chunk: (a: number, b: number) => Object3D[];
  /** The same chunk built in the chunk worker: `request` it, then `make` the objects. */
  request: (a: number, b: number) => Promise<unknown>;
  make: (data: unknown) => Object3D[];
  /** The plain instanced rule props of chunked tracks: one instanced mesh per model part, filled per frame. */
  instancer: RuleInstancer;
  /** Hidden stand-ins for every program the chunks will use (shader warm-up). */
  standIns: () => Group;
}

export function buildRuleProps(path: TrackPath, extraPillars: Matrix4[] = [], extraByModel: Record<string, Matrix4[]> = {}, keep: (s: number) => boolean = () => true, whole = true): RuleProps {
    const data = path.data;
    const extra: Record<string, Matrix4[]> = { ...extraByModel, ...(extraPillars.length ? { pillar: extraPillars } : {}) };
    // ---- rule-driven props ----
    const byModel = new Map<string, Matrix4[]>();
    // every placement with its distance, so the plain instanced ones can be built per chunk
    const entries: { name: string; s: number; m: Matrix4 }[] = [];
    let curS = 0;
    const push = (name: string, m: Matrix4) => { const l = byModel.get(name) ?? []; l.push(m); byModel.set(name, l); entries.push({ name, s: curS, m }); };
    const bunting: Vector3[][] = [];
    const buntingS: number[][] = [];
    for (const rule of data.props as PropRule[]) {
      for (const sp of ruleSpans(path, rule.section)) {
        const len = sp.to - sp.from;
        const rel = (x: number) => (x >= 0 ? sp.from + x : sp.to + x);
        const list: number[] = [];
        if (rule.at) list.push(...rule.at.map(rel));
        else if (rule.every) {
          const a = rule.from !== undefined ? rel(rule.from) : sp.from + rule.every / 2;
          const b = rule.to !== undefined ? rel(rule.to) : sp.from + len;
          for (let s = a; s <= b; s += rule.every) list.push(s);
        }
        const turn = Math.sign(sp.turnDeg) || 1;
        const sides: number[] =
          rule.side === 'left' || rule.side === 'shoulder-left' ? [-1]
            : rule.side === 'right' || rule.side === 'shoulder-right' ? [1]
              : rule.side === 'inside' ? [turn]
                : rule.side === 'outside' ? [-turn]
                  : rule.side === 'lane' ? [0] : [-1, 1];
        for (const sgn of sides) {
          const tops: Vector3[] = [];
          const topsS: number[] = [];
          for (const s0 of list) {
            if (!keep(s0)) continue;
            curS = s0;
            const jit = rule.jitter ? (hash01(s0, sgn + 1) - 0.5) * 2 * rule.jitter : 0;
            const s = s0 + jit * 0.5;
            const w = halfWidthAt(s);
            const shoulder = rule.side.startsWith('shoulder');
            const d = shoulder ? BERM_OUT + rule.offset + Math.abs(jit) : rule.offset;
            const lat = sgn === 0 ? lateralOfLane(rule.lane ?? 2) + rule.offset : sgn * (w + d);
            const terr = sideTerrainAt(path, s, sgn < 0 ? -1 : 1);
            const h = rule.h ?? (sgn === 0 ? 0 : groundH(d, terr?.berm ?? 1.0));
            const sc = (rule.scale ?? 1) * (rule.jitter ? 0.8 + hash01(s0, 7) * 0.5 : 1);
            const spin = rule.spin || rule.model === 'pine' || rule.model === 'rock';
            const yaw = spin ? hash01(s0, 3) * 6.28 : rule.yaw !== undefined ? rule.yaw * (sgn || 1) : rule.model === 'crate' ? (hash01(s0, 5) - 0.5) * 0.6 : rule.model === 'ice-bench' ? sgn * Math.PI / 2 : 0;
            const m = frameMatrix(path, s, lat, h - (rule.model === 'pine' || rule.model === 'rock' ? 0.15 : 0), new Vector3(sc, sc * (rule.sy ?? 1), sc), yaw);
            push(rule.model, m);
            // the rope hangs from the pole top, or from the fence post's gold ring (its +Z face, which the
            // rule's yaw 0 turns along the road, so the ring faces the rope run)
            if (rule.bunting) { tops.push(rule.model === 'fence-post' ? FENCE_RING.clone().applyMatrix4(m) : new Vector3().setFromMatrixPosition(m).add(new Vector3(0, BUNTING_TOP_Y * sc, 0).applyQuaternion(new Quaternion().setFromRotationMatrix(m)))); topsS.push(s0); }
          }
          if (tops.length > 1) { bunting.push(tops); buntingS.push(topsS); }
        }
      }
    }
    // extra instances placed by code (the hairpin pillar is a library model too)
    for (const [name, mats] of Object.entries(extra)) if (mats.length) byModel.set(name, [...(byModel.get(name) ?? []), ...mats]);
    const props = new Group();
    // pines: PROPS' PineForest; the canyon pillars: CanyonPillars (LOD), both outside this group
    // the whole-track group only when asked (chunked tracks build per chunk instead)
    if (whole) for (const [name, mats] of byModel) if (!OWN_DRAW.has(name)) props.add(instanced(name, mats));

    // ---- bunting between consecutive poles: PROPS' spans (flags sway in the shader), merged per material ----
    const spanParts = new Map<Material, BufferGeometry[]>();
    for (const tops of whole ? bunting : []) {
      for (let i = 0; i < tops.length - 1; i++) {
        const a = tops[i]!, b = tops[i + 1]!;
        if (a.distanceTo(b) > 30) continue;
        for (const part of buildBuntingSpan(a, b, { seed: i + tops.length * 7 })) {
          const l = spanParts.get(part.material) ?? [];
          l.push(part.geometry);
          spanParts.set(part.material, l);
        }
      }
    }
    const buntingGroup = new Group();
    for (const [mat, geos] of spanParts) {
      const merged = mergeGeometries(geos);
      if (merged) buntingGroup.add(new Mesh(merged, mat));
    }

    // chunked tracks: every plain instanced rule prop is drawn by ONE instanced mesh per model
    // part for the whole draw window (their matrices are made here, at mount); each frame only the placements
    // inside the window are copied in. Only the bunting is chunked (its geometry is built in the chunk worker).
    const instancer = ruleInstancer(entries.filter((e) => !OWN_DRAW.has(e.name)), path.s0);
    const buntingJob = (a: number, b: number): BuntingJob => {
      const spans: BuntingJob['spans'] = [];
      bunting.forEach((tops, k) => {
        const ss = buntingS[k]!;
        for (let i = 0; i < tops.length - 1; i++) {
          if (ss[i]! < a || ss[i]! >= b) continue;
          const p0 = tops[i]!, p1 = tops[i + 1]!;
          if (p0.distanceTo(p1) > 30) continue;
          spans.push({ s: ss[i]!, p0: [p0.x, p0.y, p0.z], p1: [p1.x, p1.y, p1.z], seed: i + tops.length * 7 });
        }
      });
      // in s order: the batch draws only the spans of the current window (draw range)
      spans.sort((x, y) => x.s - y.s);
      return { style: 'bunting', a, b, spans };
    };
    const makeBunting = (t: BuntingBatch | null): Object3D[] => {
      const out: Object3D[] = [];
      if (!t) return out;
      for (const [g, key] of [[t.rope, 'metal'], [t.flags, 'cloth']] as const) {
        if (!g) continue;
        const m = new Mesh(batchGeometry(g), propMaterial(key));
        m.userData.ownGeometry = true;
        m.matrixAutoUpdate = false;
        out.push(m);
      }
      return out;
    };
    const chunk = (a: number, b: number): Object3D[] => {
      const job = buntingJob(a, b);
      return makeBunting(job.spans.length ? buildBuntingBatch(job) : null);
    };
    const request = (a: number, b: number): Promise<unknown> => {
      const job = buntingJob(a, b);
      return job.spans.length ? workerBatch(path, job) : Promise.resolve(null);
    };
    const make = (data: unknown): Object3D[] => makeBunting(data as BuntingBatch | null);
    const standInsFn = (): Group => {
      const list: { geometry: BufferGeometry; material: Material; instanced?: boolean }[] = [];
      const names = new Set(entries.map((e) => e.name).filter((n) => !OWN_DRAW.has(n)));
      for (const n of names) for (const part of getModel(n).parts) list.push({ geometry: part.geometry, material: part.material, instanced: true });
      // the bunting's programs: one short span (the whole-track group is not built on chunked tracks)
      const t0 = bunting.find((t) => t.length > 1);
      if (t0) for (const part of buildBuntingSpan(t0[0]!, t0[1]!, { seed: 1 })) list.push({ geometry: part.geometry, material: part.material });
      return standIns(list);
    };
    return { props, buntingGroup, byModel, chunk, request, make, instancer, standIns: standInsFn };
}


export function Track({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  return path.data.style === 'canyon' ? <CanyonTrack path={path} runner={runner} /> : <GlacierTrack path={path} runner={runner} />;
}


/** Ice Canyon: the canyon environment plus the shared rule props, start and finish. */
function CanyonTrack({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const built = useMemo(() => buildRuleProps(path, [], {}, () => true, false), [path]);
  // chunked: the plain instanced rule props and bunting are built around the player
  const chunked = useMemo(() => {
    const st = new ChunkStreamer({ name: 'canyon-props', from: path.s0, to: path.end, size: PROP_CHUNK_M, viewStep: VIEW_STEP_M, build: (a, b) => built.chunk(a, b), request: built.request, make: built.make, ...PROP_WINDOW });
    st.prime(0);
    return { st, stand: built.standIns() };
  }, [built, path]);
  useEffect(() => () => { chunked.st.disposeAll(); disposeTrackObjects(chunked.stand); }, [chunked]);
  useEffect(() => () => disposeTrackObjects(built.instancer.group), [built]);
  useFrame(() => {
    const ps = mainSOf(path, Number.isNaN(frameShared.viewS) ? frameShared.s[PLAYER_SEAT] ?? 0 : frameShared.viewS);
    chunked.st.update(ps, runner.state.phase === 'countdown' ? 6 : 2);
    built.instancer.update(ps, PROP_WINDOW.behind, Math.min(PROP_WINDOW.prebuild, PROP_WINDOW.ahead * chunkView.aheadScale));
  });
  const pillars = useMemo(() => [...(built.byModel.get('canyon-ice-pillar') ?? []), ...spiralPillarStack(path)], [built, path]);
  const frozen = useMemo(() => frozenWallSpots(path, 29), [path]);
  return (
    <group>
      <CanyonEnv path={path} />
      <CanyonPillars matrices={pillars} />
      <LodProp name="fence-post" matrices={built.byModel.get('fence-post') ?? NO_MATS} near={40} far={220} shadow={20} />
      <RulePropSet byModel={built.byModel} />
      <KaspaBanners matrices={built.byModel.get('kaspa-banner') ?? NO_MATS} />
      <FrozenSurprises spots={frozen} />
      <IceChunks path={path} />
      <EdgeKit path={path} />
      <SnowClumps path={path} />
      <CanyonIce path={path} seed={23} />
      <CanyonLandmarks path={path} />
      <Tunnels path={path} />
      <RockScatter path={path} seed={23} />
      <primitive object={chunked.st.group} />
      <primitive object={built.instancer.group} />
      <primitive object={chunked.stand} />
      <StartArea path={path} runner={runner} />
      <FinishArea path={path} runner={runner} />
    </group>
  );
}

function GlacierTrack({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const frozen = useMemo(() => frozenWallSpots(path, 17), [path]);
  // PROPS' igloos round the start pad and before the finish stands (Glacier only)
  const igloos = useMemo(() => {
    const all = iglooLayout(path, glacierIglooAnchors(path, Math.max(...Array.from(runner.initialS))), 5);
    // the start igloos go with the hidden early dressing; the finish ones stay
    const finishS = path.length - 80;
    const f = makeFrame();
    const nearFinish = (m: Matrix4) => {
      const p = new Vector3().setFromMatrixPosition(m);
      frameAt(path, finishS, f);
      return p.distanceTo(f.p) < 90;
    };
    return { start: all.filter((m) => !nearFinish(m)), finish: all.filter(nearFinish) };
  }, [path, runner]);
  const built = useMemo(() => {
    const data = path.data;
    // double-sided so the underside of a ledge seen from a lower stretch is solid
    // LOOK's snow: blue-violet shadows and sparkle; vertex colours tint berms, cliffs and the tunnel floor
    // SURFACES: snowGround = world-space snow, rock (Snowy_Rock_Cliff) only on the steep cliff faces
    // plain snow (no rock on the steep faces): the kit's rock-cliff segments cover the upper cliff
    // the road: old belly grooves, ice patches, frozen fish (SF_ROAD, surfaces/index.ts)
    ROAD_LOOK.laneW.value = path.data.laneWidth;
    ROAD_LOOK.half.value = path.data.roadHalfWidth;
    const snowMat = variant(MAT.snow, { vertexColors: true, side: 'double', road: true });
    const profile = roadProfile(path);
    // chunked: the road and terrain are built lazily around the player (see chunks.ts)
    // 90 m batches of the road with its side terrain, built in the chunk worker
    const job = (a: number, b: number): BatchJob => ({ style: 'glacier', a, b });
    const make = (data: unknown, a: number): Mesh[] => {
      const mesh = new Mesh(batchGeometry((data as TerrainBatch).road), snowMat);
      mesh.receiveShadow = true;
      mesh.name = 'glacier-terrain';
      mesh.userData.from = a;
      mesh.userData.ownGeometry = true;
      mesh.matrixAutoUpdate = false;
      return [mesh];
    };
    const terrain = new ChunkStreamer({
      name: 'glacier-terrain', from: path.s0, to: path.end, size: TERRAIN_CHUNK_M, viewStep: VIEW_STEP_M, ...TERRAIN_WINDOW,
      build: (a, b) => make(buildTerrainBatch(path, job(a, b)), a),
      request: (a, b) => workerBatch(path, job(a, b)),
      make: (data, a) => make(data, a),
    });
    // the glowing parts of ice walls: a second pass with emissive ice
    const iceMat = variant(MAT.glacier, { vertexColors: true, side: 'double' });
    const walls: Mesh[] = [];
    for (const kind of Object.keys(data.terrain).filter((k) => !k.startsWith('$'))) {
      for (const side of ['left', 'right'] as const) {
        // the ice walls are the ice-wall segments now (WALLS' EdgeKit); the planes stay off
        if (data.terrain[kind]![side]?.type !== 'icewall' || EDGE_KIT_WALLS) continue;
        for (const sp of spansOf(path, kind as SectionKind)) {
          const sgn = side === 'left' ? -1 : 1;
          const wallMesh: Mesh = new Mesh(fluteWall(extrude(path, sp.from - 5, sp.to + 5, (s, f) => {
            const w = halfWidthAt(s);
            const prof = terrainSide(path, s, side, f);
            // columns of the wall (indices 5..8 of the side profile), nudged 2 cm out
            const B = BERM_SAMPLES.length + 1;
            const pts = [B, B + 1, B + 2, B + 3].map((i) => prof[i]!);
            // always in front of the rock face, so it reads as one continuous glowing ice wall, gently fluted
            // fluting is WALLS' fluteWall now (columns bulge toward the road); keep the face just in front of the rock
            const col = 0.05;
            const out = pts.map((p, j) => ({ lat: sgn * (w + p.d - 0.04 - (j > 0 ? col : 0)), h: p.h + 0.02, c: p.c }));
            return sgn < 0 ? out.reverse() : out;
          }, 0.75), { ...FLUTE_GLACIER, seed: sgn < 0 ? 1 : 2 }), iceMat);
          wallMesh.userData.span = [sp.from - 5, sp.to + 5];
          walls.push(wallMesh);
        }
      }
    }

    // ---- frozen river surface + fish shadows ----
    const riverMat = MAT.riverIce;
    const rivers: Mesh[] = [];
    const shadowSpots: { s: number; lat: number; ph: number }[] = [];
    for (const sp of spansOf(path, 'fish')) {
      for (const sgn of [-1, 1]) {
        rivers.push(new Mesh(extrude(path, sp.from - 4, sp.to + 4, (s, f) => {
          const w = halfWidthAt(s);
          const prof = terrainSide(path, s, sgn < 0 ? 'left' : 'right', f);
          const a = prof[BERM_SAMPLES.length + 2]!, b = prof[BERM_SAMPLES.length + 4]!;
          const h = -1.25;
          const pts = [{ lat: sgn * (w + a.d - 0.2), h, c: SNOW }, { lat: sgn * (w + b.d + 1.5), h, c: SNOW }];
          return sgn < 0 ? pts.reverse() : pts;
        }, 2), riverMat));
        for (let s = sp.from + 3; s < sp.to; s += 7) {
          shadowSpots.push({ s: s + hash01(s, sgn) * 5, lat: sgn * (HALF_W + BERM_OUT + 4 + hash01(s, sgn + 3) * 18), ph: hash01(s, 9) * 6.28 });
        }
      }
    }

    // ---- ice tunnel: deep blue tube, ribs, golden exit ----
    const tunnelInner = C('#2f86b0');
    const tunnelTop = C('#8fdaf0');
    const tunnelMat = variant(MAT.glacier, { vertexColors: true, side: 'double' });
    const tubeProfile = (rIn: number, rOut: number, colIn: Color, colTop: Color) => (): ProfilePoint[] => {
      const pts: ProfilePoint[] = [];
      const segs = 20;
      for (let i = 0; i <= segs; i++) {
        const a = Math.PI - (i / segs) * Math.PI;
        pts.push({ lat: Math.cos(a) * rOut, h: Math.sin(a) * rOut * TUNNEL_FLAT - 0.8, c: C('#f2f7fb') });
      }
      for (let i = 0; i <= segs; i++) {
        const a = (i / segs) * Math.PI;
        pts.push({ lat: Math.cos(a) * rIn, h: Math.sin(a) * rIn * TUNNEL_FLAT - 0.8, c: colIn.clone().lerp(colTop, Math.sin(a) ** 2) });
      }
      return pts;
    };
    const ribMat = tunnelMat;
    const tunnels: Mesh[] = [];
    const exits: Mesh[] = [];
    const exitTex = (() => {
      const c = document.createElement('canvas');
      c.width = c.height = 128;
      const g = c.getContext('2d')!;
      const gr = g.createRadialGradient(64, 64, 4, 64, 64, 64);
      gr.addColorStop(0, 'rgba(255,226,160,1)');
      gr.addColorStop(0.4, 'rgba(255,196,96,0.8)');
      gr.addColorStop(1, 'rgba(255,170,70,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, 128, 128);
      return ownedTexture(new CanvasTexture(c));
    })();
    for (const sp of spansOf(path, 'tunnel')) {
      // the tube, its mouths and ribs are PROPS' <Tunnels> (entrances + swept tube); only the exit glow stays here
      void tubeProfile; void tunnelMat; void ribMat; void tunnelInner; void tunnelTop;
      // (the golden exit-glow disc that stood across the road just past the exit is gone: it read as a
      // wall in the opening; the bright exit now comes from the daylight and LOOK's tunnel zone alone)
      void exitTex;
    }

    // ---- hairpin pillar ----
    const pillarMats: Matrix4[] = [];
    for (const sp of spansOf(path, 'hairpin')) {
      const mid = (sp.from + sp.to) / 2;
      const k = curvAt(path, mid);
      if (Math.abs(k) < 1e-3) continue;
      const r = 1 / Math.abs(k);
      const f = frameAt(path, mid, makeFrame());
      const c = f.p.clone().addScaledVector(f.r, Math.sign(k) * r);
      const rad = Math.min(9, Math.max(2.5, r - HALF_W - BERM_OUT - 1.5));
      pillarMats.push(new Matrix4().compose(c.setY(c.y - 4), new Quaternion(), new Vector3(rad, 24, rad)));
    }

    // the start pad stands on a rock massif: seen from the obstacle stretch below
    // it must read as a mountain, not a thin sheet in the sky
    const massif = new Mesh(extrude(path, path.s0, 70, (s, f) => {
      const floorRel = (data.floorY - f.p.y) / Math.max(0.5, f.u.y);
      const w = halfWidthAt(s) + BERM_OUT + 10;
      const rock = C('#8d97a8');
      const n = (k: number) => Math.sin(s * 0.21 + k) * 3 + Math.sin(s * 0.57 + k * 2) * 1.5;
      return [
        { lat: -w - 2, h: -1.2, c: rock }, { lat: -w - 8 + n(1), h: floorRel * 0.35, c: rock }, { lat: -w - 16 + n(2), h: floorRel * 0.75, c: rock },
        { lat: -w - 22, h: floorRel, c: rock }, { lat: w + 22, h: floorRel, c: rock },
        { lat: w + 16 + n(3), h: floorRel * 0.75, c: rock }, { lat: w + 8 + n(4), h: floorRel * 0.35, c: rock }, { lat: w + 2, h: -1.2, c: rock },
      ].reverse();
    }, 2), variant(MAT.snowGround, { vertexColors: true, side: 'double' }));
    massif.name = 'start-massif';

    // two sets: the start + downhill dressing (hidden once the player is down in the obstacle stretch,
    // where the ice-walls section looks out to open snow and mountains) and everything after
    const early = buildRuleProps(path, [], {}, (x) => x < EARLY_END);
    const lateRules = buildRuleProps(path, pillarMats, {}, (x) => x >= EARLY_END, false);
    const { props, buntingGroup, byModel } = lateRules;
    const earlyGroup = new Group();
    earlyGroup.add(early.props, early.buntingGroup);
    const earlyPines = early.byModel.get('pine') ?? [];
    const pines = [...earlyPines, ...(byModel.get('pine') ?? [])];

    // ---- valley floor + forest (everything grounded on the floor plane) ----
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const samples: Vector3[] = [];
    for (let i = 0; i < path.n; i += 8) {
      const v = new Vector3(path.pos[i * 3]!, path.pos[i * 3 + 1]!, path.pos[i * 3 + 2]!);
      samples.push(v);
      minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minZ = Math.min(minZ, v.z); maxZ = Math.max(maxZ, v.z);
    }
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    const floor = new Mesh(new PlaneGeometry(9000, 9000).rotateX(-Math.PI / 2), MAT.snowGround);
    floor.receiveShadow = true;
    floor.position.set(cx, data.floorY, cz);
    const forest: Matrix4[] = [];
    for (let i = 0; i < 900 && forest.length < 520; i++) {
      const x = cx + (hash01(i, 1) - 0.5) * 700;
      const z = cz + (hash01(i, 2) - 0.5) * 900;
      // clusters: skip some regions to leave open snowfields like the key art
      if (Math.sin(x * 0.02) * Math.cos(z * 0.017) < -0.2) continue;
      let clear = true;
      for (const q of samples) {
        const dx = q.x - x, dz = q.z - z;
        if (dx * dx + dz * dz < 30 * 30) { clear = false; break; }
      }
      if (!clear) continue;
      const sc = 0.7 + hash01(i, 3) * 0.9;
      forest.push(new Matrix4().compose(new Vector3(x, data.floorY - 0.2, z), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), hash01(i, 4) * 6), new Vector3(sc, sc, sc)));
    }
    const allPines = [...(byModel.get('pine') ?? []), ...forest];

    const propChunks = new ChunkStreamer({ name: 'glacier-props', from: path.s0, to: path.end, size: PROP_CHUNK_M, viewStep: VIEW_STEP_M, build: (a, b) => lateRules.chunk(a, b), request: lateRules.request, make: lateRules.make, ...PROP_WINDOW });
    terrain.prime(0);
    propChunks.prime(0);
    // one hidden stand-in per program the chunks will use, so the warm-up compiles them all at mount
    const stand = standIns([{ geometry: tinyLike(extrude(path, 0, 2, profile, 1)), material: snowMat }]);
    stand.add(lateRules.standIns());
    // the course's fixed pieces are placed once: no per-frame matrix compose (streamed chunks keep auto-updating)
    for (const o of [stand, floor, massif, earlyGroup, ...walls, ...rivers, ...tunnels, ...exits]) freezeStatic(o);
    return { instancer: lateRules.instancer, byModel, terrain, propChunks, stand, walls, rivers, shadowSpots, tunnels, exits, props, buntingGroup, floor, snowMat, pines, massif, allPines, earlyGroup, earlyPines, posts: byModel.get('fence-post') ?? [], earlyPosts: early.byModel.get('fence-post') ?? [], banners: [...(byModel.get('kaspa-banner') ?? []), ...(early.byModel.get('kaspa-banner') ?? [])] };
  }, [path]);
  // graphics pass: no two fence posts alike (a turn about their own axis, a slight lean and a little size); the
  // height stays within a few percent so the bunting still meets the post tops
  const variedPosts = useMemo(() => varyPosts(built.posts, 1), [built]);
  const variedEarly = useMemo(() => varyPosts(built.earlyPosts, 2), [built]);

  // free everything this track built (each race remounts the scene)
  useEffect(() => () => {
    built.terrain.disposeAll(); built.propChunks.disposeAll();
    disposeTrackObjects(built.instancer.group, built.stand, built.earlyGroup, built.floor, built.massif, ...built.walls, ...built.rivers, ...built.tunnels, ...built.exits);
  }, [built]);

  // warm-up: the first frame shows every chunk and compiles all programs (no stall the first time a section comes into view)
  const warm = useRef(false);
  const earlyRef = useRef<Group>(null);
  // EDGE_VISIBLE is module state: reset it when this track unmounts (track change)
  useEffect(() => () => { EDGE_VISIBLE.from = -Infinity; }, []);
  // stream: only road chunks near the player's stretch are drawn
  useFrame((state) => {
    if (!warm.current) {
      warm.current = true;
      compileAll(state.gl, state.scene, state.camera);
      return;
    }
    const ps = mainSOf(path, Number.isNaN(frameShared.viewS) ? frameShared.s[PLAYER_SEAT] ?? 0 : frameShared.viewS);
    // chunked track: build ahead within a frame budget (more while the countdown hides it), dispose behind
    const budget = runner.state.phase === 'countdown' ? 8 : 2.5;
    built.terrain.update(ps, budget);
    built.propChunks.update(ps, budget);
    built.instancer.update(ps, PROP_WINDOW.behind, Math.min(PROP_WINDOW.prebuild, PROP_WINDOW.ahead * chunkView.aheadScale));
    // chunks already passed stay drawn (the downhill ledge with its pines is seen again from the valley
    // below); only the start pad goes once the player is past the downhill (the ice-walls section shows no pad up there)
    // passed chunks stay drawn (the hairpin ledge seen from the valley), except the start and downhill
    // once the player is down in the obstacle stretch: from there the ice-walls section looks out to open snow and mountains
    const hideEarly = ps > EARLY_HIDE;
    if (earlyRef.current) earlyRef.current.visible = !hideEarly;
    // WALLS' EdgeKit: the start + downhill kit segments go with the rest of the early dressing
    EDGE_VISIBLE.from = hideEarly ? EARLY_END : -Infinity;
    // the start pad and its walls are only seen before the hairpin: from the stretches below they
    // would hang in the sky (the ice-walls section shows only the valley and mountains there)
    for (const m of built.walls) { const [a, b] = m.userData.span as [number, number]; m.visible = b > ps - 80 && a < ps + 420; }
    built.massif.visible = ps < 150;
  });

  return (
    <group>
      <primitive object={built.terrain.group} />
      <primitive object={built.propChunks.group} />
      <primitive object={built.instancer.group} />
      <primitive object={built.stand} />
      {built.walls.map((m, i) => <primitive key={`w${i}`} object={m} />)}
      {built.rivers.map((m, i) => <primitive key={`r${i}`} object={m} />)}
      {built.tunnels.map((m, i) => <primitive key={`t${i}`} object={m} />)}
      {built.exits.map((m, i) => <primitive key={`e${i}`} object={m} />)}
      <LodProp name="fence-post" matrices={variedPosts} near={40} far={220} shadow={20} />
      <RulePropSet byModel={built.byModel} />
      <KaspaBanners matrices={built.banners} />
      <primitive object={built.floor} />
      <primitive object={built.massif} />
      <PineForest trees={built.allPines} />
      <GlacierCliffs path={path} />
      <FrozenSurprises spots={frozen} />
      <SnowClumps path={path} />
      <GlacierDressing path={path} />
      <GlacierLandmarks path={path} />
      <Igloos placements={igloos.finish} />
      <group ref={earlyRef}>
        <primitive object={built.earlyGroup} />
        <Igloos placements={igloos.start} />
        <PineForest trees={built.earlyPines} />
        <LodProp name="fence-post" matrices={variedEarly} near={40} far={220} shadow={20} />
      </group>
      <FishShadows path={path} spots={built.shadowSpots} />
      <PineSnowPuffs trees={built.pines} />
      <EdgeKit path={path} />
      <Tunnels path={path} />
      <RockScatter path={path} seed={11} />
      <StartArea path={path} runner={runner} />
      <FinishArea path={path} runner={runner} />
    </group>
  );
}

/** Dark fish shapes drifting under the river ice. */
function FishShadows({ path, spots }: { path: TrackPath; spots: { s: number; lat: number; ph: number }[] }) {
  const ref = useRef<InstancedMesh>(null);
  const geo = useMemo(() => {
    const c = document.createElement('canvas');
    c.width = 64; c.height = 32;
    const g = c.getContext('2d')!;
    g.fillStyle = 'rgba(10,40,64,0.75)';
    g.beginPath(); g.ellipse(26, 16, 20, 9, 0, 0, Math.PI * 2); g.fill();
    g.beginPath(); g.moveTo(42, 16); g.lineTo(62, 5); g.lineTo(62, 27); g.fill();
    return { geo: new PlaneGeometry(2.4, 1.2).rotateX(-Math.PI / 2), mat: new MeshBasicMaterial({ map: ownedTexture(new CanvasTexture(c)), transparent: true, depthWrite: false }) };
  }, []);
  useEffect(() => () => { geo.geo.dispose(); geo.mat.map?.dispose(); geo.mat.dispose(); }, [geo]);
  const tmp = useMemo(() => new Object3D(), []);
  useFrame((state) => {
    const m = ref.current;
    if (!m) return;
    const ps = frameShared.s[PLAYER_SEAT] ?? 0;
    // far away: skip the per-frame update (positions from the first frame stay valid)
    if (m.userData.placed && spots.length && (ps < spots[0]!.s - 200 || ps > spots[spots.length - 1]!.s + 60)) return;
    m.userData.placed = true;
    const t = state.clock.elapsedTime;
    spots.forEach((sp, i) => {
      const s = sp.s + Math.sin(t * 0.3 + sp.ph) * 3;
      const f = frameAt(path, s, makeFrame());
      tmp.position.copy(f.p).addScaledVector(f.r, sp.lat + Math.cos(t * 0.25 + sp.ph) * 1.5).addScaledVector(f.u, -1.32);
      tmp.rotation.set(0, Math.atan2(f.t.x, f.t.z) + Math.PI / 2 + Math.sin(t * 0.3 + sp.ph) * 0.4, 0);
      tmp.updateMatrix();
      m.setMatrixAt(i, tmp.matrix);
    });
    m.instanceMatrix.needsUpdate = true;
  });
  return <instancedMesh ref={ref} args={[geo.geo, geo.mat, Math.max(1, spots.length)]} frustumCulled={false} renderOrder={2} />;
}

function StartArea({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const groupRef = useRef<Group>(null);
  useFrame(() => {
    if (!groupRef.current) return;
    const ps = mainSOf(path, Number.isNaN(frameShared.viewS) ? frameShared.s[PLAYER_SEAT] ?? 0 : frameShared.viewS);
    // past the downhill the start pad would only show from below, floating: hide it
    groupRef.current.visible = ps < 150 || path.data.style === 'canyon';
  });
  // PROPS' start pods: unscaled frames at each seal's own origin (the pod sizes and offsets itself)
  const seatFrames = useMemo(() => {
    const lat = startLayoutLateral(runner.config.track, runner.config.seed, runner.seats);
    return Array.from({ length: runner.seats }, (_, seat) => frameMatrix(path, runner.initialS[seat]!, lat[seat]!, 0));
  }, [path, runner]);
  const front = Math.max(...Array.from(runner.initialS));
  const archS = front + 7;
  const archM = useMemo(() => frameMatrix(path, archS, 0, -0.1), [path, archS]);
  return (
    <group ref={groupRef}>
      <StartPods seats={seatFrames} playerSeat={PLAYER_SEAT} />
      <TrackArch track={runner.config.track.id} kind="start" clearHalf={halfWidthAt(archS) + BERM_OUT + 0.4} matrix={archM} />
    </group>
  );
}

/** Seat rows of the snow grandstand, model units: [tread top y, seat centre z]. */
const GRANDSTAND_ROWS: [number, number][] = [[0.104, -0.14], [0.146, -0.225], [0.189, -0.305], [0.235, -0.39], [0.299, -0.49]];
/**
 * Glacier Run's stands: the ice grandstand (1 x 0.25 x 0.47 model units, pivot at the base centre, the
 * hex-window front wall at +Z): its four seat tiers [tread top y, seat centre z], measured on the model, and the
 * half width of the middle stairs (no seats there). Placed by glacierLayout.ts.
 */
const ICE_STAND = 'ice-grandstand';
const ICE_STAND_ROWS: [number, number][] = [[0.1, 0.08], [0.135, 0.01], [0.17, -0.05], [0.203, -0.12]];
const ICE_STAND_STAIRS = 0.06;
/** The logo on the front wall (model units: centre, and width). */
const ICE_STAND_LOGO: [number, number, number] = [0, 0.055, 0.237];
const ICE_STAND_LOGO_D = 0.075;

function FinishArea({ path, runner }: { path: TrackPath; runner: RaceRunner }) {
  const L = path.length;
  const archM = useMemo(() => frameMatrix(path, L, 0, -0.1), [path, L]);
  // the finish grandstands on Glacier Run, the finish cavern ice-block terraces in the canyon cavern
  const standModel = path.data.style === 'canyon' ? 'cavern-terrace' : 'grandstand';
  // a bold strip that reads from the chase camera: 5 rows of square checks, 3.6 m deep
  const checkerTex = useMemo(() => checkerTexture(16, 5, '#1fa597', '#ffffff'), []);
  const checkerGeo = useMemo(() => {
    const g = extrude(path, L - 1.8, L + 1.8, (s) => {
      const w = halfWidthAt(s);
      return [{ lat: -w, h: 0.06, c: SNOW }, { lat: w, h: 0.06, c: SNOW }];
    }, 3.6);
    const uv = g.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) uv.setXY(i, i % 2, i < 2 ? 0 : 1);
    return g;
  }, [path, L]);
  // thin glowing teal edges front and back of the strip
  const edgeGeos = useMemo(() => [L - 1.9, L + 1.8].map((s0) => extrude(path, s0, s0 + 0.08, (s) => {
    const w = halfWidthAt(s);
    return [{ lat: -w, h: 0.065, c: SNOW }, { lat: w, h: 0.065, c: SNOW }];
  }, 0.08)), [path, L]);

  // the finish: ONE wide snow grandstand per shoulder (the model: its closed end walls would show
  // at every joint if repeated), front (+Z) facing the track, and the crowd seated on its measured tiers.
  // The crowd animates itself in its shader, so no per-frame matrix work here.
  const stands = useMemo(() => {
    const standMats: Matrix4[] = [];
    const seats: Matrix4[] = [];
    const canyon = path.data.style === 'canyon';
    // Glacier Run: the ice grandstand when it is there (the snow one otherwise, and in the canyon)
    const ice = !canyon && getModel(ICE_STAND).source === 'glb';
    const glb = ice || getModel('snow-grandstand').source === 'glb';
    // width along the road and the uniform height/depth scale (metres per model unit)
    const SX = 25, SYZ = 12;
    const spacing = canyon ? 0.85 : 1.15;
    const q = new Quaternion(), up = new Vector3(0, 1, 0), v = new Vector3(), sc = new Vector3();
    // Glacier Run: the ice stands where glacierLayout.ts puts them (a pair on the run-in to the line,
    // a pair up the final drop, seated thinner); they replace the snow stands there
    const seat = (base: Matrix4, K: number, thin: boolean, salt: number) => {
      ICE_STAND_ROWS.forEach(([y, z], row) => {
        if (thin && row > 2) return;
        for (let x = -K * 0.44 + (row % 2) * spacing * 0.5; x < K * 0.44; x += spacing) {
          if (Math.abs(x) < ICE_STAND_STAIRS * K) continue;
          const r = hash01(x * 7.1 + salt, row + 3);
          if (r < (thin ? 0.6 : 0.22)) continue;
          q.setFromAxisAngle(up, (r - 0.5) * 0.6);
          const k = 0.85 * (0.92 + r * 0.16);
          seats.push(base.clone().multiply(new Matrix4().compose(v.set(x + (r - 0.5) * 0.15, y * K - 0.02, z * K), q, sc.set(0.85, k, 0.85))));
        }
      });
    };
    if (ice) {
      const placed = glacierLayout(path).grandstands;
      const nearest = Math.max(...placed.map((p) => p.s));
      placed.forEach((p, i) => {
        const base = placementMatrix(p, 1);
        standMats.push(base.clone().scale(new Vector3(p.scale, p.scale, p.scale)));
        seat(base, p.scale, p.s < nearest - 5, i * 13.7);
      });
    }
    for (const side of ice ? [] : [-1, 1]) {
      if (glb) {
        // the main stands at the line, plus sparser ones lining the final sprint (90 s tracks: `finishStands`,
        // centres in metres from the line); the extra stands seat a thinner crowd to keep the triangle budget
        const centres = (path.data as { finishStands?: number[] }).finishStands ?? [-10.5];
        centres.forEach((off, si) => {
        const s = L + off;
        const lat = halfWidthAt(s) + BERM_OUT + 1.9;
        const base = frameMatrix(path, s, side * lat, 0, new Vector3(1, 1, 1), side * Math.PI / 2);
        standMats.push(base.clone().scale(new Vector3(SX, SYZ, SYZ)));
        GRANDSTAND_ROWS.forEach(([y, z], row) => {
          if (si > 0 && row > 2) return;
          for (let x = -SX * 0.44 + (row % 2) * spacing * 0.5; x < SX * 0.44; x += spacing) {
            const r = hash01(x * 7.1 + side + si * 13.7, row + 3);
            // gaps in the crowd (the finish is not packed); the finish cavern's cavern stays fuller; the sprint stands are thin
            if (r < (si > 0 ? 0.6 : canyon ? 0.08 : 0.22)) continue;
            q.setFromAxisAngle(up, (r - 0.5) * 0.6);
            const k = 0.85 * (0.92 + r * 0.16);
            seats.push(base.clone().multiply(new Matrix4().compose(v.set(x + (r - 0.5) * 0.15, y * SYZ - 0.02, z * SYZ), q, sc.set(0.85, k, 0.85))));
          }
        });
        });
      } else {
        const slots = crowdSlots(canyon ? 0.8 : 1.2);
        for (const s of [L - 17, L - 4]) {
          const m = frameMatrix(path, s, side * (halfWidthAt(s) + BERM_OUT + 1.9), 0, new Vector3(1, 1, 1), side * Math.PI / 2);
          standMats.push(m);
          for (const slot of slots) seats.push(m.clone().multiply(slot));
        }
      }
    }
    const g = new Group();
    // the finish: pale cream and grey seals (the shade replaces the teal body colour, see props/creatures.ts
    // paleCrowd); one in ~12 keeps a soft teal so the stands still echo the racers
    const crowd = instanced('crowd-seal', seats);
    const shades = (path.data.style === 'canyon'
      ? ['#dfe7ea', '#c4ced4', '#eceeec', '#b3bfc7', '#d6dde0', '#a9b6be', '#e4e2da', '#cdd5d8', '#bcc6cb', '#f0efea', '#c9cfd0', '#9fcfca']
      : ['#ece3d2', '#d8d2c6', '#c4c6c9', '#f2ece1', '#b5bbc0', '#e0d8c8', '#cfcac0', '#a9afb4', '#e8e4dc', '#d2cdc2', '#bfc3c4', '#a8d0c9']).map((h) => new Color(h));
    for (const m of crowd.children as InstancedMesh[]) {
      seats.forEach((_, i) => m.setColorAt(i, shades[Math.floor(hash01(i, 13) * shades.length)]!));
      if (m.instanceColor) m.instanceColor.needsUpdate = true;
    }
    const standParts = ice ? getModel(ICE_STAND).parts.map((p) => ({ ...p, material: iceLook(p.material, { key: ICE_STAND, transmission: 0, cracks: 0.08, rim: 0.4 }) }))
      : glb ? getModel('snow-grandstand').parts.map((p) => ({ ...p, material: iceLook(p.material, { key: 'snow-grandstand', transmission: 0, cracks: 0, rim: 0.3 }) })) : getModel(standModel).parts;
    g.add(instancedParts(standParts, standMats), crowd);
    // one official Kaspa logo per ice stand, on the middle of its front wall facing the track
    if (ice) {
      const logos = logoDecals(standMats, ICE_STAND_LOGO, ICE_STAND_LOGO_D, 0.12);
      if (logos) g.add(logos);
    }
    return g;
  }, [path, L, standModel]);
  useEffect(() => () => { disposeTrackObjects(stands); checkerGeo.dispose(); for (const g of edgeGeos) g.dispose(); checkerTex.dispose(); }, [stands, checkerGeo, edgeGeos, checkerTex]);
  void STAND_LEN;

  // Glacier Run (graphics pass): a glowing hex finish line, the ice hex arch and spectators on the banks
  const glacier = path.data.style !== 'canyon';
  return (
    <group>
      {glacier ? <GlacierFinish path={path} clearHalf={HALF_W + 1.3} trackId={runner.config.track.id} /> : <>
        <mesh geometry={checkerGeo} renderOrder={1} receiveShadow>
          <meshStandardMaterial map={checkerTex} emissiveMap={checkerTex} emissive="#ffffff" emissiveIntensity={0.35} roughness={0.5} polygonOffset polygonOffsetFactor={-4} polygonOffsetUnits={-4} />
        </mesh>
        {edgeGeos.map((g, i) => <mesh key={i} geometry={g} material={MAT.glowTealPlain} renderOrder={2} />)}
        {/* Ice Canyon: the crystal arch (props/CanyonLandmarks.tsx) replaces the stone arch when it is loaded */}
        {hasCrystalArch() ? null : <TrackArch track={runner.config.track.id} kind="finish" clearHalf={HALF_W + 1.3} matrix={archM} />}
      </>}
      <primitive object={stands} />
      <ResultsTrophy runner={runner} />
    </group>
  );
}

/**
 * The gold trophy on the results screen (the trophy shot): beside the winner, on the
 * screen-left side away from the results panel, turned toward the camera.
 */
function ResultsTrophy({ runner }: { runner: RaceRunner }) {
  const screen = useUi((st) => st.screen);
  const ref = useRef<Group>(null);
  const v = useMemo(() => ({ p: new Vector3(), r: new Vector3(), t: new Vector3(), u: new Vector3(), cam: new Vector3() }), []);
  useFrame((state) => {
    const g = ref.current;
    if (!g || screen !== 'results') return;
    // the finish lineup (FinishLineup.tsx): at the end of the front row, clear of the pads
    if (lineupTrophySpot(runner, g.position)) {
      v.cam.copy(state.camera.position).setY(g.position.y);
      g.lookAt(v.cam);
      return;
    }
    const w = runner.ranking()[0] ?? 0;
    const o = w * 3;
    v.p.set(frameShared.pos[o]!, frameShared.pos[o + 1]!, frameShared.pos[o + 2]!);
    v.r.set(frameShared.right[o]!, frameShared.right[o + 1]!, frameShared.right[o + 2]!);
    v.t.set(frameShared.fwd[o]!, frameShared.fwd[o + 1]!, frameShared.fwd[o + 2]!);
    // beside the winner, on screen-left of the results panel: pick the lateral offset (up to 3 m either side)
    // whose projection lands nearest x = -0.72, a little toward the camera
    v.u.copy(state.camera.position).sub(v.p);
    const toCam = Math.sign(v.u.dot(v.t)) || 1;
    let best = 0, bestErr = Infinity;
    for (let k = -3; k <= 3.001; k += 0.5) {
      v.cam.copy(v.p).addScaledVector(v.r, k).addScaledVector(v.t, 0.8 * toCam).project(state.camera);
      const err = Math.abs(v.cam.x + 0.72) + (Math.abs(k) < 1.2 ? 1 : 0);
      if (err < bestErr) { bestErr = err; best = k; }
    }
    g.position.copy(v.p).addScaledVector(v.r, best).addScaledVector(v.t, 0.8 * toCam);
    v.cam.copy(state.camera.position).setY(g.position.y);
    g.lookAt(v.cam);
  });
  // the CLOSE trophy only on tiers with CLOSE models (quality profile)
  const closeOk = useLookQuality().closeModels;
  return (
    <group ref={ref} name="trophy">
      <Trophy scale={0.9} visible={screen === 'results'} close={screen === 'results' && closeOk} />
    </group>
  );
}

/** World positions of the finish-line ice cannons (for the confetti effect). */
export function finishCannons(path: TrackPath): Vector3[] {
  return finishCannonMuzzles(path).map((c) => c.p);
}

/** The confetti cannon: muzzle centre and barrel axis in its own units. */
const CANNON_MUZZLE = new Vector3(0, 0.66, 0.6);
const CANNON_AXIS = new Vector3(-0.08, 0.34, 0.94).normalize();

/** World muzzle point and firing direction of each finish cannon (the `confetti-cannon` rule, or the old `ice-cannon`). */
export function finishCannonMuzzles(path: TrackPath): { p: Vector3; d: Vector3 }[] {
  const rule = path.data.props.find((p) => p.model === 'confetti-cannon' || p.model === 'ice-cannon');
  if (!rule) return [];
  // the rule's `at` is from the end of its section: 'finish' ends at the line (path.length); 'line' at path.end
  const s = (rule.section === 'line' ? path.end : path.length) + (rule.at?.[0] ?? -4);
  const f = frameAt(path, s, makeFrame());
  if (rule.model !== 'confetti-cannon') {
    return [-1, 1].map((sg) => ({ p: f.p.clone().addScaledVector(f.r, sg * (halfWidthAt(s) + rule.offset)).addScaledVector(f.u, 1.4), d: f.u.clone() }));
  }
  const sc = rule.scale ?? 1;
  return [-1, 1].map((sg) => {
    const m = frameMatrix(path, s, sg * (halfWidthAt(s) + rule.offset), 0, new Vector3(sc, sc, sc), (rule.yaw ?? 0) * sg);
    return { p: CANNON_MUZZLE.clone().applyMatrix4(m), d: CANNON_AXIS.clone().transformDirection(m) };
  });
}
