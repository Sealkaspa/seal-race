/**
 * Glacier Run terrain cross-sections (pure: no DOM, no React), shared by the
 * main thread and the chunk worker (terrain/worker.ts): the berm, the side
 * terrain per section (ledge and cliff, ice wall backing, river), blended at
 * section boundaries, and the swept road profile.
 */
import { Color } from 'three';
import { halfWidthAt, spansOf } from '../trackPath';
import type { Frame, SideTerrain, TrackPath } from '../trackPath';
import type { ProfilePoint } from '../trackGeometry';

const C = (h: string) => new Color(h);
export const SNOW = C('#f3f6fc');
export const SNOW_MID = C('#eef3fa');
export const BANK = C('#f8fafe');
export const BANK_TOP = C('#ffffff');
export const SHOULDER = C('#eef2f9');
export const LIP = C('#dfe9f5');
export const CLIFF_TOP = C('#b9e2f3');
export const CLIFF_LOW = C('#5aa6cf');
export const WALL_LOW = C('#6fc0e0');
export const WALL_GLOW = C('#9ff3f5');
export const WALL_TOP = C('#e6f8fd');
export const RIVER_BED = C('#3d8fb5');
export const WALL_LOW_PALE = C('#a9d4e4');
export const WALL_GLOW_PALE = C('#cdeef0');
export const TUNNEL_SNOW = C('#a9d2e6');

/** Berm geometry (outward distance from the road edge, metres). */
export const BERM_OUT = 1.9;

/** The berm band is flat snow under the EdgeKit curb (set false to get the code-built pillow back). */
const FLAT_BERM = true;
/** Default berm height (m): the art's soft pillows are 0.6-0.9 m; the EdgeKit curb reads it from the terrain data. */
export const BERM_H = 0.8;

/**
 * The berm: a long, soft, rounded snow pillow along each road edge (the start,
 * the chasm). Height at distance d outward from the road edge; round top,
 * steep soft sides, crest a little toward the road.
 */
export function bermShape(d: number, bh: number): number {
  // the snow-bank curb (WALLS' EdgeKit) fills the berm band now: the ground there is flat
  if (FLAT_BERM) return 0;
  const x = d / BERM_OUT;
  if (x <= 0 || x >= 1) return 0;
  const xs = x < 0.45 ? (x / 0.45) * 0.5 : 0.5 + ((x - 0.45) / 0.55) * 0.5;
  return bh * Math.pow(Math.sin(Math.PI * xs), 0.55);
}

/** Sample distances across the berm (fractions of BERM_OUT), dense at the round top. */
export const BERM_SAMPLES = [0, 0.06, 0.14, 0.24, 0.34, 0.45, 0.56, 0.67, 0.78, 0.88, 0.95, 1];

/** Height of the berm/shoulder surface at distance d outward from the road edge. */
export function groundH(d: number, bh: number): number {
  return bermShape(d, bh);
}

/** Sim section kind at s, clamped to the first/last section outside the course. */
export function kindAt(path: TrackPath, s: number): string {
  if (s < 0) return path.spans[0]!.kind;
  for (const sp of path.spans) if (s < sp.to) return sp.kind;
  return path.spans[path.spans.length - 1]!.kind;
}

/**
 * Terrain of one side (-1 left, 1 right) at s. A section's terrain is given
 * by left/right, or by inside/outside of its turn (zigzags alternate).
 */
export function sideTerrainAt(path: TrackPath, s: number, sgn: number): SideTerrain | undefined {
  const kind = kindAt(path, s);
  const t = path.data.terrain[kind];
  if (!t) return undefined;
  if (t.left || t.right) return sgn < 0 ? t.left : t.right;
  const sp = path.spans.find((x) => s < x.to) ?? path.spans[path.spans.length - 1]!;
  const turn = Math.sign(sp.turnDeg) || 1;
  return sgn === turn ? t.inside : t.outside;
}

// ------------------------------------------------------------------ terrain profile

export interface SidePt { d: number; h: number; c: Color; /** not roughened (backs the EdgeKit walls) */ still?: boolean }

export function sideProfile(t: SideTerrain, f: Frame, floorY: number): SidePt[] {
  const bh = t.berm ?? BERM_H;
  const sh = t.shoulder;
  const e = BERM_OUT + sh;
  const floorRel = (floorY - f.p.y) / Math.max(0.5, f.u.y);
  const berm: SidePt[] = [
    ...BERM_SAMPLES.map((x) => {
      const d = x * BERM_OUT;
      const h = bermShape(d, bh);
      return { d, h, c: x === 0 ? SNOW : BANK.clone().lerp(BANK_TOP, Math.min(1, h / Math.max(0.01, bh))) };
    }),
    { d: e, h: 0, c: SHOULDER },
  ];
  switch (t.type) {
    case 'icewall':
      // the ice-wall segments (WALLS' EdgeKit) stand at e+0.3..e+4.8; the terrain face only backs them, behind
      return [...berm,
        { d: e + 5.5, h: 0.6, c: t.pale ? WALL_LOW_PALE : WALL_LOW, still: true }, { d: e + 6.0, h: 10, c: t.pale ? WALL_GLOW_PALE : WALL_GLOW, still: true }, { d: e + 6.5, h: 19, c: WALL_TOP, still: true },
        { d: e + 7, h: 21, c: WALL_TOP, still: true }, { d: e + 90, h: 17, c: SHOULDER, still: true }];
    case 'river':
      return [...berm,
        { d: e + 0.7, h: -1.1, c: LIP }, { d: e + 1.4, h: -1.7, c: RIVER_BED }, { d: e + 26, h: -1.7, c: RIVER_BED },
        { d: e + 31, h: 1.6, c: SHOULDER }, { d: e + 90, h: 1.2, c: SHOULDER }];
    case 'inside':
    case 'ledge':
    default:
      return [...berm,
        { d: e + 0.3, h: -0.15, c: SHOULDER }, { d: e + 0.9, h: -1.0, c: LIP }, { d: e + 2.4, h: floorRel * 0.4, c: CLIFF_TOP }, { d: e + 5, h: floorRel, c: CLIFF_LOW },
        { d: e + 90, h: floorRel, c: SHOULDER }];
  }
}

export function lerpSide(a: SidePt[], b: SidePt[], k: number): SidePt[] {
  return a.map((p, i) => {
    const q = b[i]!;
    return { d: p.d + (q.d - p.d) * k, h: p.h + (q.h - p.h) * k, c: p.c.clone().lerp(q.c, k), still: !!(p.still || q.still) };
  });
}

export function terrainSide(path: TrackPath, s: number, side: 'left' | 'right', f: Frame): SidePt[] {
  const T = path.data.terrain;
  const fallback: SideTerrain = { type: 'ledge', shoulder: 4 };
  const get = (kind: string) => T[kind]?.[side] ?? fallback;
  // blend across section boundaries (12 m) so cliffs/walls/river ease in
  for (let k = 1; k < path.spans.length; k++) {
    const b = path.spans[k]!.from;
    if (Math.abs(s - b) < 6) {
      const x = (s - b + 6) / 12;
      const w = x * x * (3 - 2 * x);
      return roughen(lerpSide(sideProfile(get(path.spans[k - 1]!.kind), f, path.data.floorY), sideProfile(get(path.spans[k]!.kind), f, path.data.floorY), w), s, side);
    }
  }
  return roughen(sideProfile(get(kindAt(path, s)), f, path.data.floorY), s, side);
}

/** Large-scale bulges on cliff and wall faces (points well above or below the road), so they are not flat planes. */
export function roughen(pts: SidePt[], s: number, side: string): SidePt[] {
  const k = side === 'left' ? 1.3 : 4.1;
  return pts.map((p, i) => {
    if (i <= BERM_SAMPLES.length || Math.abs(p.h) < 2 || p.still) return p;
    const n = Math.sin(s * 0.043 + k + p.h * 0.05) * 2.2 + Math.sin(s * 0.11 + k * 2 + p.h * 0.13) * 1.1 + Math.sin(s * 0.29 + p.h * 0.31) * 0.4;
    return { ...p, d: p.d + n };
  });
}

export function roadProfile(path: TrackPath) {
  return (s: number, f: Frame): ProfilePoint[] => {
    const w = halfWidthAt(s);
    const L = terrainSide(path, s, 'left', f);
    const R = terrainSide(path, s, 'right', f);
    const lump = (k: number) => Math.sin(s * 0.37 + k) * 0.12 + Math.sin(s * 1.13 + k) * 0.06;
    const pts: ProfilePoint[] = [];
    for (let i = L.length - 1; i >= 1; i--) {
      const p = L[i]!;
      pts.push({ lat: -w - p.d, h: p.h + (i >= 4 && i <= 7 ? lump(0) : 0), c: p.c });
    }
    // inside the ice tunnel the snow picks up the blue of the walls
    const blue = spansOf(path, 'tunnel').reduce((m, sp) => Math.max(m, s > sp.from - 2 && s < sp.to + 2 ? Math.min(1, Math.min(s - sp.from + 2, sp.to + 2 - s) / 4) : 0), 0);
    const road = (c: Color) => (blue > 0 ? c.clone().lerp(TUNNEL_SNOW, blue) : c);
    pts.push({ lat: -w, h: 0, c: road(SNOW) }, { lat: -w / 2, h: 0, c: road(SNOW) }, { lat: 0, h: 0, c: road(SNOW_MID) }, { lat: w / 2, h: 0, c: road(SNOW) }, { lat: w, h: 0, c: road(SNOW) });
    for (let i = 1; i < R.length; i++) {
      const p = R[i]!;
      pts.push({ lat: w + p.d, h: p.h + (i >= 4 && i <= 7 ? lump(2) : 0), c: p.c });
    }
    return pts;
  };
}
