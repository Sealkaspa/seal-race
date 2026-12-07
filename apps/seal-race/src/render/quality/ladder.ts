/**
 * The runtime ladder: per tier, the rungs the controller walks down when
 * frames are late, cheapest to notice first. Every rung is a set of INSTANT changes only (a render
 * scale, a count, a range, a pass flag): nothing here recompiles a shader or resizes the canvas.
 *
 * Rungs are applied as a stack: stepping down pushes the next rung that suits the bottleneck (all
 * rungs when the GPU is the limit, only the CPU rungs when the main thread is), stepping up pops the
 * last one. The state is the merge of the rungs on the stack.
 *
 * Pure (imports only the tier table).
 */
import { PROFILES } from '../look/profile.ts';
import type { InstantKnobs, QualityProfile, QualityTier } from '../look/profile.ts';

export interface Rung {
  /** Short label for logs. */
  name: string;
  /** Render scale of the post chain's buffers (× the tier's DPR); 'min' = the tier's `scaleMin`. The lowest on the stack wins, never below `scaleMin`. */
  scale?: number | 'min';
  /** Drop the AO pass (its `enabled` flag; the chain is not rebuilt). */
  aoOff?: boolean;
  /** MSAA samples cap (4 -> 2: the chain re-allocates its targets, no recompile). */
  msaa?: number;
  /** Instant knobs, computed from the base profile (counts scale from what the tier has). */
  knobs?: (p: Readonly<QualityProfile>) => Partial<InstantKnobs>;
  /** Helps a main-thread-bound frame (the CPU branch walks only these). */
  cpu?: boolean;
}

const fewerParticles = (k: number): Rung => ({
  name: `particles x${k}`,
  cpu: true,
  knobs: (p) => ({
    particles: Math.round(p.particles * k), sprayRate: +(p.sprayRate * k).toFixed(3),
    snowNear: Math.round(p.snowNear * k), snowFar: Math.round(p.snowFar * k), windStreaks: Math.round(p.windStreaks * k),
  }),
});
const shorterLod = (k: number): Rung => ({
  name: `LOD x${k}`,
  cpu: true,
  knobs: (p) => ({
    lodScale: +(p.lodScale * k).toFixed(3), sealLodDist: Math.round(p.sealLodDist * k), heroSeals: Math.max(1, p.heroSeals - 2),
    shadowCasters: Math.min(p.shadowCasters, 1), sealReposeEvery: Math.max(p.sealReposeEvery, 4), lodResortEvery: Math.max(p.lodResortEvery, 6),
  }),
});
const thinCrowd = (crowd: number, dag: number): Rung => ({
  name: `crowd ${crowd}, DAG rivals ${dag}`,
  cpu: true,
  knobs: (p) => ({ crowdNear: Math.min(p.crowdNear, crowd), dagRivals: Math.min(p.dagRivals, dag) }),
});
const scale = (s: number | 'min'): Rung => ({ name: `scale ${s}`, scale: s });

export const LADDERS: Readonly<Record<QualityTier, readonly Rung[]>> = {
  low: [scale(0.9), scale(0.8), { ...fewerParticles(0.66), name: 'particles x0.66' }, scale(0.7), shorterLod(0.7), scale('min')],
  medium: [scale(0.9), scale(0.8), fewerParticles(0.6), shorterLod(0.7), thinCrowd(4, 3), scale('min')],
  high: [
    scale(0.9), scale(0.8), { name: 'AO off', aoOff: true }, fewerParticles(0.6), { name: 'MSAA 2x', msaa: 2 }, shorterLod(0.7),
    thinCrowd(8, 4), scale('min'),
  ],
  ultra: [
    {
      name: 'HIGH counts',
      cpu: true,
      knobs: () => {
        const h = PROFILES.high;
        return {
          shadowCasters: h.shadowCasters, particles: h.particles, lodScale: h.lodScale, farScale: h.farScale, sealLodDist: h.sealLodDist,
          heroSeals: h.heroSeals, crowdNear: h.crowdNear, crowdDrawDist: h.crowdDrawDist,
        };
      },
    },
    scale(0.9), scale('min'),
  ],
};

/** The rungs at or past this stack depth are the demotion zone (the tier's last two). */
export function demoteDepth(tier: QualityTier): number {
  return Math.max(1, LADDERS[tier].length - 1);
}

export interface LadderState {
  scale: number;
  aoOff: boolean;
  /** MSAA cap (Infinity = the tier's own). */
  msaaCap: number;
  knobs: Partial<InstantKnobs>;
}

/** Merge the rungs on the stack (indices into the tier's ladder) over a base profile. */
export function ladderState(tier: QualityTier, stack: readonly number[], base: Readonly<QualityProfile>): LadderState {
  const rungs = LADDERS[tier];
  let s = 1;
  let aoOff = false;
  let msaaCap = Infinity;
  let knobs: Partial<InstantKnobs> = {};
  let cur: QualityProfile = { ...base };
  for (const i of stack.slice().sort((a, b) => a - b)) {
    const r = rungs[i];
    if (!r) continue;
    if (r.scale !== undefined) s = Math.min(s, Math.max(base.scaleMin, r.scale === 'min' ? base.scaleMin : r.scale));
    if (r.aoOff) aoOff = true;
    if (r.msaa !== undefined) msaaCap = Math.min(msaaCap, r.msaa);
    if (r.knobs) {
      const k = r.knobs(cur);
      knobs = { ...knobs, ...k };
      cur = { ...cur, ...k };
    }
  }
  return { scale: s, aoOff, msaaCap, knobs };
}

/** The next rung to push: the lowest-index rung not on the stack (CPU rungs only when `cpuOnly`). -1 = none left. */
export function nextRung(tier: QualityTier, stack: readonly number[], cpuOnly: boolean): number {
  const rungs = LADDERS[tier];
  for (let i = 0; i < rungs.length; i++) {
    if (stack.includes(i)) continue;
    if (cpuOnly && !rungs[i]!.cpu) continue;
    return i;
  }
  return -1;
}
