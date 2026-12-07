/**
 * Ice Canyon terrain cross-sections (pure: no DOM, no React), shared by the
 * main thread and the chunk worker (terrain/worker.ts): the snow strip (road,
 * berms, shoulders) and each side's canyon terrain (banded ice walls, chasm,
 * lake bed, pool, pit), from the section terrain and the track data's zones,
 * blended over 12 m at boundaries.
 */
import { Color } from 'three';
import { halfWidthAt, spansOf } from '../trackPath';
import type { Frame, SideTerrain, TrackPath } from '../trackPath';
import type { ProfilePoint } from '../trackGeometry';
import { BERM_H, BERM_OUT, BERM_SAMPLES, bermShape, sideTerrainAt } from './glacier';

const C = (h: string) => new Color(h);
export const SNOW = C('#f1f6fc');
export const SNOW_MID = C('#eaf2fa');
export const BANK = C('#f7fafe');
export const BANK_TOP = C('#ffffff');
export const SHOULDER = C('#e9f1f9');

// canyon ice: deep blue foot, bright teal-cyan body, dark strata bands, pale snowy rim
export const ICE_FOOT = C('#265f84');
export const ICE_BODY = C('#4f9ec2');
export const ICE_HI = C('#74bcd6');
export const ICE_BAND = C('#1a3d58');
export const ICE_TOP = C('#c9e6f2');
export const ICE_SNOW = C('#f2f8fc');
export const CHASM = C('#1d4f74');
export const LAKE_BED = C('#0e4b62');
export const POOL_BED = C('#2a7f9a');

/** Terrain points per side (every terrain type is resampled to this count so they blend). */
export const K = 22;

export interface TPt { d: number; h: number; c: Color; rough: number }

export function wallColour(h: number, H: number, seed: number): Color {
  const t = h / H;
  const c = t < 0.12 ? ICE_FOOT.clone().lerp(ICE_BODY, t / 0.12) : t < 0.8 ? ICE_BODY.clone().lerp(ICE_HI, Math.sin(t * 9 + seed) * 0.5 + 0.5) : ICE_HI.clone().lerp(ICE_TOP, (t - 0.8) / 0.2);
  // two dark strata bands, slightly wavy along the canyon
  const b1 = Math.exp(-(((t - 0.36 - Math.sin(seed) * 0.02) / 0.045) ** 2));
  const b2 = Math.exp(-(((t - 0.62 - Math.cos(seed) * 0.02) / 0.03) ** 2));
  // the strata bands are in WALLS' shader now; the vertex colours only tint off the fluted faces
  void b1; void b2;
  return c;
}

/** Resample a polyline (in d/h) to exactly n points, splitting the longest segments. */
export function fit(pts: TPt[], n: number): TPt[] {
  const out = pts.slice();
  while (out.length < n) {
    let best = 0, bl = -1;
    for (let i = 0; i < out.length - 1; i++) {
      const a = out[i]!, b = out[i + 1]!;
      const l = Math.hypot(b.d - a.d, b.h - a.h);
      if (l > bl) { bl = l; best = i; }
    }
    const a = out[best]!, b = out[best + 1]!;
    out.splice(best + 1, 0, { d: (a.d + b.d) / 2, h: (a.h + b.h) / 2, c: a.c.clone().lerp(b.c, 0.5), rough: (a.rough + b.rough) / 2 });
  }
  return out.slice(0, n);
}

/** Wall face points from the foot (d0, h0) up to height H, plus a rim and plateau. */
export function wallFace(d0: number, h0: number, H: number, seed: number, plateau = 70): TPt[] {
  const pts: TPt[] = [];
  const steps = 11;
  for (let i = 0; i <= steps; i++) {
    const h = h0 + ((H - h0) * i) / steps;
    // bulging, slightly leaning columns: out at the foot, swelling mid-height
    const lean = 0.6 + Math.sin((i / steps) * Math.PI) * 1.6 + (i / steps) * 1.2;
    pts.push({ d: d0 + lean, h, c: wallColour(h, H, seed), rough: i === 0 ? 0.2 : 1 });
  }
  pts.push({ d: d0 + 3.6, h: H + 2.2, c: ICE_TOP, rough: 0.5 });
  pts.push({ d: d0 + 9, h: H + 3.5, c: ICE_SNOW, rough: 0.2 });
  pts.push({ d: d0 + plateau, h: H + 6, c: ICE_SNOW, rough: 0 });
  return pts;
}

/** Terrain beyond the shoulder edge (d measured from the road edge), K points. */
export function terrainPts(t: SideTerrain, e: number, floorRel: number, seed: number): TPt[] {
  const foot: TPt = { d: e - 0.3, h: -0.35, c: SHOULDER, rough: 0 };
  switch (t.type) {
    case 'chasm': {
      const far = t.width ?? 42;
      const pts: TPt[] = [foot,
        { d: e + 0.5, h: -1.0, c: ICE_TOP, rough: 0.3 },
        { d: e + 1.4, h: -4, c: ICE_HI, rough: 1 },
        { d: e + 2.4, h: floorRel * 0.35, c: ICE_BODY, rough: 1 },
        { d: e + 3.4, h: floorRel * 0.7, c: ICE_FOOT, rough: 1 },
        { d: e + 5, h: floorRel, c: CHASM, rough: 0.5 },
        { d: e + far, h: floorRel, c: CHASM, rough: 0.3 },
        ...wallFace(e + far + 1, floorRel, (t.height ?? 30), seed, t.plateau ?? 70).map((p) => ({ ...p, c: p.h < floorRel * 0.5 ? ICE_FOOT.clone().lerp(CHASM, 0.5) : p.c }))];
      return fit(pts, K);
    }
    case 'lake': {
      const W = t.width ?? 32;
      const pts: TPt[] = [foot,
        { d: e + 0.4, h: -0.7, c: SHOULDER, rough: 0 },
        { d: e + 0.9, h: -2.4, c: POOL_BED, rough: 0.2 },
        { d: e + 1.4, h: -15, c: LAKE_BED, rough: 0.3 },
        { d: e + W * 0.5, h: -17, c: LAKE_BED, rough: 0.6 },
        { d: e + W - 4, h: -11, c: LAKE_BED, rough: 0.6 },
        { d: e + W - 0.8, h: -1.2, c: ICE_FOOT, rough: 0.6 },
        ...wallFace(e + W, -0.6, t.height ?? 30, seed, t.plateau ?? 10)];
      return fit(pts, K);
    }
    case 'pool': {
      const pts: TPt[] = [foot,
        { d: e + 0.4, h: -0.8, c: SHOULDER, rough: 0 },
        { d: e + 1.0, h: -1.9, c: POOL_BED, rough: 0.2 },
        { d: e + 6, h: -2.4, c: POOL_BED, rough: 0.2 }];
      return fit(pts, K);
    }
    case 'low': {
      // inside of a switchback: a short lip into the pit round the pillar (never past the bend's centre)
      const pts: TPt[] = [foot,
        { d: e + 0.6, h: -0.8, c: ICE_TOP, rough: 0.2 },
        { d: e + 1.6, h: -2.5, c: ICE_HI, rough: 0.4 },
        { d: e + 2.4, h: -9, c: ICE_BODY, rough: 0.4 }];
      return fit(pts, K);
    }
    case 'pit': {
      // the zigzag: the inside of the spiral: a snowy lip, then sheer ice down into the misty pit round the pillar
      const pts: TPt[] = [foot,
        // the lip breaks away right behind the low curb (G4b: the pit reads from road height)
        { d: e + 0.25, h: -1.2, c: ICE_TOP, rough: 0.2 },
        { d: e + 0.8, h: -4, c: ICE_HI, rough: 0.4 },
        { d: e + 1.6, h: -6, c: ICE_BODY, rough: 0.4 },
        // 9 m deep at most: the spiral's next level runs ~17 m below, and a deeper wall reached its road
        { d: e + 2.4, h: -9, c: ICE_FOOT, rough: 0.3 }];
      return fit(pts, K);
    }
    case 'cavern':
    case 'wall':
    default:
      // the snowy top behind a wall stays short: other stretches (the switchbacks) pass close behind it
      return fit([foot, ...wallFace(e, -0.35, t.height ?? (t.type === 'cavern' ? 24 : 32), seed, t.plateau ?? 8)], K);
  }
}

export interface SideState { bh: number; e: number; pts: TPt[] }

export interface TerrainZone { from: number; to: number; side: number; terrain: SideTerrain; section?: string; n?: number }

const zoneCache = new WeakMap<TrackPath, TerrainZone[]>();
/**
 * The data's terrain zones in main-track metres. A zone with `section` is
 * relative to that section's start (the n-th one), so it follows the sim's
 * lengths; one without is absolute.
 */
export function zonesOf(path: TrackPath): TerrainZone[] {
  let z = zoneCache.get(path);
  if (!z) {
    const raw = (path.data.canyon?.zones as TerrainZone[] | undefined) ?? [];
    z = raw.flatMap((r) => {
      if (!r.section) return [r];
      const sp = spansOf(path, r.section as never)[r.n ?? 0];
      return sp ? [{ ...r, from: sp.from + r.from, to: sp.from + r.to }] : [];
    });
    zoneCache.set(path, z);
  }
  return z;
}

/**
 * Terrain of a side at s: the section's terrain, unless a zone from the track
 * data (canyon.zones, main-track metres) overrides it, e.g. the inside of the
 * waterfall horseshoe stays low all the way round the shortcut.
 */
export function terrainAt(path: TrackPath, s: number, sgn: number): { t: SideTerrain | undefined; from: number; to: number } | null {
  const zones = zonesOf(path);
  for (const z of zones) if (z.side === sgn && s >= z.from && s < z.to) return { t: z.terrain, from: z.from, to: z.to };
  return null;
}

export function sideAt(path: TrackPath, s: number, sgn: number, f: Frame): SideState {
  const one = (t: SideTerrain | undefined, sp: { from: number; to: number } | undefined): SideState => {
    const tt: SideTerrain = t ?? { type: 'wall', shoulder: 2 };
    let bh = tt.berm ?? BERM_H;
    if (tt.bermFade && sp) {
      // no berm where a branch splits off or merges back (the shortcut road crosses it there)
      let x = Infinity;
      for (const b of path.branches) if (b.kind === 'waterfall') x = Math.min(x, Math.abs(s - b.fromS), Math.abs(s - b.toS));
      bh = 0.05 + (bh - 0.05) * Math.min(1, Math.max(0, (x - 4) / 12));
    }
    const e = BERM_OUT + tt.shoulder;
    const floorRel = (path.data.floorY - f.p.y) / Math.max(0.5, f.u.y);
    return { bh, e, pts: terrainPts(tt, e, floorRel, sgn * 3.1 + Math.floor(s / 40)) };
  };
  const spanAt = (x: number) => path.spans.find((sp) => x < sp.to) ?? path.spans[path.spans.length - 1]!;
  const at = (x: number) => {
    const z = terrainAt(path, x, sgn);
    return z ? one(z.t, z) : one(sideTerrainAt(path, x, sgn), spanAt(x));
  };
  // boundaries: section starts and zone edges, each blended over 12 m
  const zones = zonesOf(path).filter((z) => z.side === sgn);
  const bounds = [...path.spans.slice(1).map((sp) => sp.from), ...zones.flatMap((z) => [z.from, z.to])];
  for (const b of bounds) {
    if (Math.abs(s - b) < 6) {
      if (zones.some((z) => b > z.from && b < z.to)) continue; // a section edge inside a zone changes nothing
      const x = (s - b + 6) / 12;
      const w = x * x * (3 - 2 * x);
      const A = at(b - 0.01), B = at(b + 0.01);
      return {
        bh: A.bh + (B.bh - A.bh) * w,
        e: A.e + (B.e - A.e) * w,
        pts: A.pts.map((p, i) => {
          const q = B.pts[i]!;
          // tall walls sink fast and rise late, so a wall never sweeps across as a slanted slab
          const wh = q.h < p.h ? 1 - (1 - w) ** 4 : w ** 4;
          return { d: p.d + (q.d - p.d) * w, h: p.h + (q.h - p.h) * wh, c: p.c.clone().lerp(q.c, w), rough: p.rough + (q.rough - p.rough) * w };
        }),
      };
    }
  }
  return at(s);
}

/** The snow strip: road + berms + shoulders, left edge to right edge. */
export function stripProfile(path: TrackPath) {
  return (s: number, f: Frame): ProfilePoint[] => {
    const w = halfWidthAt(s);
    const pts: ProfilePoint[] = [];
    const lump = (k: number) => Math.sin(s * 0.37 + k) * 0.1 + Math.sin(s * 1.13 + k) * 0.05;
    for (const sgn of [-1, 1]) {
      const st = sideAt(path, s, sgn, f);
      const bh = st.bh;
      // a soft, rounded snow pillow along the road edge (Track.tsx bermShape), lumpy along its length
      const side: ProfilePoint[] = [
        ...BERM_SAMPLES.slice(1).map((x) => {
          const d = x * BERM_OUT;
          const h = bermShape(d, bh);
          const k = bh > 0.05 ? h / bh : 0;
          return { lat: d, h: h + lump(sgn) * k, c: BANK.clone().lerp(BANK_TOP, k) };
        }),
        { lat: st.e, h: 0, c: SHOULDER },
      ].map((p) => ({ ...p, lat: sgn * (w + p.lat) }));
      if (sgn < 0) pts.push(...side.reverse(), { lat: -w, h: 0, c: SNOW }, { lat: -w / 2, h: 0, c: SNOW });
      else pts.push({ lat: 0, h: 0, c: SNOW_MID }, { lat: w / 2, h: 0, c: SNOW }, { lat: w, h: 0, c: SNOW }, ...side);
    }
    return pts;
  };
}

/** One side's canyon terrain (walls, chasm, lake bed), with bulging columns on the wall faces. */
export function terrainProfile(path: TrackPath, sgn: number) {
  return (s: number, f: Frame): ProfilePoint[] => {
    const w = halfWidthAt(s);
    const st = sideAt(path, s, sgn, f);
    const out = st.pts.map((p) => {
      // columns and bulges: a few octaves along s, varying with height
      const col = Math.sin(s * 0.29 + sgn * 1.7 + p.h * 0.05) * 1.1 * 0.6 * p.rough;
      return { lat: sgn * (w + p.d + Math.max(-0.4, col)), h: p.h, c: p.c };
    });
    return sgn < 0 ? out.reverse() : out;
  };
}
