/**
 * Hero → LOD → cull distances for the instanced set-piece props, per quality tier
 * (one table, so the triangle budget is tuned here, not in each layer).
 *
 * Distances are LodInstances distances: metres from the camera divided by
 * sqrt(instance scale), so bigger pieces keep their hero a little longer.
 *  - near:   the hero model inside this distance
 *  - far:    the LOD up to here, nothing beyond
 *  - shadow: heroes inside this distance cast the sun shadow (0 = none)
 *
 * Why these numbers (triangle trim): the HQ heroes are 6-8k triangles
 * (rocks 8k, icicles 6k, crystals 6k) against 1.4k LODs that keep the same
 * textured material, and from the race camera the LOD is indistinguishable
 * past about 15 m. Hero ranges of 60-65 m put 300-550k triangles per layer on
 * screen (`__lookFx.budget()`).
 */
export interface LodRange { near: number; far: number; shadow: number }
export type LodTier = 'high' | 'medium';

export const LOD_RANGES = {
  /** RockScatter's snowy rocks (8k hero, 1.4k LOD). Medium: only rocks of scale 0.8+ may use the hero. */
  'snowy-rock': { high: { near: 18, far: 220, shadow: 18 }, medium: { near: 12, far: 154, shadow: 12 } },
  /** CanyonIce crystal clusters (6k hero, 1.4k LOD); `far` is CanyonIce's crystalFar (× 0.7 on Medium). */
  'ice-crystal-spikes': { high: { near: 16, far: 170, shadow: 16 }, medium: { near: 10, far: 119, shadow: 10 } },
  /** Icicle clusters under ledges and in tunnels (6k hero, 1.4k LOD); `far` is the caller's icicleFar. */
  'icicle-cluster': { high: { near: 16, far: 170, shadow: 0 }, medium: { near: 10, far: 119, shadow: 0 } },
  /** POLISH's small glowing crystals on the curbs (0.15-0.35 scale, so the sqrt-scale rule already halves these). */
  'glow-crystals': { high: { near: 14, far: 45, shadow: 0 }, medium: { near: 9, far: 35, shadow: 0 } },
} satisfies Record<string, Record<LodTier, LodRange>>;

export type LodRangeName = keyof typeof LOD_RANGES;

export function lodRange(name: LodRangeName, tier: LodTier): LodRange {
  return LOD_RANGES[name][tier];
}

/** Draw-distance multiplier for layers with their own far distance: MEDIUM's long-standing 0.7, else farScale. */
export function farMul(p: LodKnobs): number {
  return p.lodTable === 'medium' ? 0.7 : p.farScale;
}

/** The knobs of the quality profile (look/profile.ts) that scale these ranges. */
export interface LodKnobs { lodTable: LodTier; lodScale: number; farScale: number; shadowMap: number }

/**
 * The range for a quality profile: its column (MEDIUM keeps its own tuned column), times the profile's
 * hero (`lodScale`) and draw-distance (`farScale`) multipliers. No shadow casters without a shadow map.
 */
export function lodRangeFor(name: LodRangeName, p: LodKnobs): LodRange {
  const r = LOD_RANGES[name][p.lodTable];
  return {
    near: r.near * p.lodScale,
    far: r.far * p.farScale,
    shadow: p.shadowMap > 0 ? r.shadow * p.lodScale : 0,
  };
}
