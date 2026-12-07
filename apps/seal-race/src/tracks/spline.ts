/**
 * Track spline generator: the control points of a track's centre line, built
 * from the SIM's sections (length, turnDeg, bankDeg, drop, flatStart,
 * flatEnd), so the 3-D course follows the sim's layout whenever its lengths
 * change. Pure maths (no three.js), so a Node script can check a layout for
 * self-intersections.
 *
 * Per-section shape overrides come from the track data (`shape`), keyed by
 * "kind#n" (the n-th section of that kind, from 0) or by "kind" (all of them):
 *  - turns: [[fraction of the length, degrees], ...] replaces the even turn
 *    (e.g. the Ice Canyon spiral, the waterfall horseshoe);
 *  - drop / roll (degrees) / step (metres between points) replace the sim's
 *    presentation numbers.
 * Heading 0 runs along -Z; positive turns go right (+X), as on Glacier Run.
 */

export interface SimSectionLike {
  readonly kind: string;
  readonly length: number; // mm
  readonly turnDeg: number;
  readonly bankDeg: number;
  readonly drop: number; // mm
  readonly flatStart?: number; // mm
  readonly flatEnd?: number; // mm
}

export interface SectionShape {
  turns?: [number, number][];
  drop?: number;
  roll?: number;
  step?: number;
  /** false: constant curvature through the section (no easing at its ends), e.g. a helix spanning several sections. */
  ease?: boolean;
}

export interface BuiltSpline {
  /** [x, y, z, rollDeg] */
  points: [number, number, number, number][];
  /** Control point index where each section starts, in course order, then 'line'. */
  markers: { section: string; point: number }[];
  /** Lowest point of the course (m). */
  minY: number;
}

const LEAD_IN = [[0, 0.8, 30, 0], [0, 0.4, 15, 0]] as [number, number, number, number][];

/**
 * Build the control points. `runout` metres of straight follow the line, so
 * finished seals have somewhere to glide.
 */
export function buildSpline(sections: readonly SimSectionLike[], shapes: Record<string, SectionShape> = {}, runout = 90): BuiltSpline {
  const points: [number, number, number, number][] = LEAD_IN.map((p) => [...p] as [number, number, number, number]);
  const markers: { section: string; point: number }[] = [];
  let x = 0, y = 0, z = 0, h = 0;
  points.push([0, 0, 0, 0]);
  const seen = new Map<string, number>();
  const r2d = Math.PI / 180;
  let minY = 0;
  for (const sec of sections) {
    const n = seen.get(sec.kind) ?? 0;
    seen.set(sec.kind, n + 1);
    const sh = shapes[`${sec.kind}#${n}`] ?? shapes[sec.kind] ?? {};
    markers.push({ section: sec.kind, point: points.length - 1 });
    const L = sec.length / 1000;
    const drop = sh.drop ?? sec.drop / 1000;
    const flatS = (sec.flatStart ?? 0) / 1000;
    const flatE = (sec.flatEnd ?? 0) / 1000;
    const turns: [number, number][] = sh.turns ?? (Math.abs(sec.turnDeg) > 0.5 ? [[0.1, 0], [0.8, sec.turnDeg], [0.1, 0]] : [[1, 0]]);
    const roll = sh.roll ?? sec.bankDeg;
    const step = sh.step ?? (Math.abs(sec.turnDeg) > 90 || (sh.turns && sh.turns.some((t) => Math.abs(t[1]) > 90)) ? 4 : 10);
    // piecewise-linear heading over the section, eased at the joints
    const segs: { a: number; b: number; dh: number }[] = [];
    let acc = 0;
    for (const [frac, dh] of turns) { segs.push({ a: acc, b: acc + frac * L, dh }); acc += frac * L; }
    const headAt = (s: number) => {
      let hh = 0;
      for (const g of segs) {
        if (s >= g.b) hh += g.dh;
        else if (s > g.a) { const t = (s - g.a) / (g.b - g.a); hh += g.dh * (sh.ease === false ? t : t * t * (3 - 2 * t)); }
      }
      return hh;
    };
    const rollAt = (s: number) => {
      for (const g of segs) {
        if (s >= g.a && s <= g.b && Math.abs(g.dh) > 1) {
          const t = (s - g.a) / (g.b - g.a);
          const sign = Math.sign(g.dh) * Math.sign(roll || 1);
          return Math.abs(roll) * sign * (sh.ease === false ? 1 : Math.pow(Math.sin(Math.PI * t), 0.6));
        }
      }
      return 0;
    };
    const yAt = (s: number) => {
      const a = flatS, b = L - flatE;
      if (s <= a) return 0;
      if (s >= b) return -drop;
      const u = (s - a) / (b - a);
      return -drop * (sh.ease === false ? u : u * u * (3 - 2 * u));
    };
    const h0 = h, y0 = y;
    const fine = 0.25;
    let cx = x, cz = z, s = 0;
    const count = Math.max(2, Math.round(L / step));
    let next = 1;
    while (s < L - 1e-9) {
      const hh = (h0 + headAt(s + fine / 2)) * r2d;
      cx += Math.sin(hh) * fine; cz -= Math.cos(hh) * fine; s += fine;
      if (s >= (L * next) / count - 1e-6) {
        const yy = y0 + yAt(s);
        minY = Math.min(minY, yy);
        points.push([round(cx), round(yy), round(cz), next < count ? round(rollAt(s), 10) : 0]);
        next++;
      }
    }
    x = cx; z = cz; y = y0 + yAt(L); h = h0 + headAt(L);
  }
  markers.push({ section: 'line', point: points.length - 1 });
  const hr = h * r2d;
  for (let i = 1; i <= Math.ceil(runout / 12); i++) points.push([round(x + Math.sin(hr) * 12 * i), round(y - 0.1 * i), round(z - Math.cos(hr) * 12 * i), 0]);
  return { points, markers, minY };
}

function round(v: number, k = 100): number {
  return Math.round(v * k) / k;
}

/**
 * Pairs of course points (s in metres, by the sampled spline) that pass within
 * `minGap` metres horizontally and `minDy` vertically of each other while more
 * than `minArc` apart along the course. Used by the layout check script.
 */
export function selfClashes(points: readonly [number, number, number, number][], minGap = 22, minDy = 9, minArc = 45): [number, number, number, number][] {
  const D: [number, number, number][] = [];
  for (let i = 0; i < points.length - 1; i++) {
    const a = points[i]!, b = points[i + 1]!;
    const L = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const n = Math.max(1, Math.floor(L));
    for (let k = 0; k < n; k++) { const t = k / n; D.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]); }
  }
  const acc = [0];
  for (let i = 1; i < D.length; i++) acc.push(acc[i - 1]! + Math.hypot(D[i]![0] - D[i - 1]![0], D[i]![1] - D[i - 1]![1], D[i]![2] - D[i - 1]![2]));
  const out: [number, number, number, number][] = [];
  for (let i = 0; i < D.length; i += 3) {
    for (let j = i; j < D.length; j += 3) {
      if (acc[j]! - acc[i]! < minArc) continue;
      const hd = Math.hypot(D[i]![0] - D[j]![0], D[i]![2] - D[j]![2]);
      const dy = Math.abs(D[i]![1] - D[j]![1]);
      if (hd < minGap && dy < minDy) out.push([Math.round(acc[i]! - 30), Math.round(acc[j]! - 30), Math.round(hd), Math.round(dy)]);
    }
  }
  return out;
}
