/**
 * Every procedural prop, by model name. placeholders.ts registers these with
 * the ModelLibrary (a `public/models/<name>.glb` still replaces any of them).
 * PROP_INFO carries the gallery metadata: group, which props-sheet cell it
 * matches, and a viewing scale.
 */
import { buildArch } from './arch';
import {
  bunting, buntingPole, chevron, crate, grandstand, guideLight, iceBench, iceBlock, iceCannon, icePatch, iceWall, lightShaft,
  log, pillar, pine, pineLod, pod, ramp, riverIce, rock, rockLarge, rockSmall, snowball, tunnelRing,
} from './glacier';
import {
  bannerPole, cavernTerrace, crystalCluster, diveHole, frozenWaterfall, iceBoulder, icePillar, iceRail, iceRamp, iceWallPanel,
  icicleFallen, icicles, rockCluster, snowDrift,
} from './canyon';
import { crowdSeal, fish, tealFish } from './creatures';
import { comingBeanie, comingIgloo, comingLantern, comingTrophy, logoDisc } from './coming';
import type { PropBuilder } from './types';
import { unitCliff } from './cliffStandIn';

/** Compat arch (what Track.tsx places as 'arch'): inner half span 8 m. */
export const ARCH_HALF_SPAN = 8;
export const ARCH_LEG_H = 5.0;
export const ARCH_RISE = 0.66;
export const ARCH_THICK = 2.4;
/** Height of the keystone (logo panel centre) above the ground. */
export const ARCH_TOP_Y = ARCH_LEG_H + ARCH_HALF_SPAN * ARCH_RISE + ARCH_THICK / 2 + 0.25;
/** The start arch spans the wide start platform. */
export const START_ARCH_HALF_SPAN = 11;

export const PROP_BUILDERS: Record<string, PropBuilder> = {
  // glacier: start and finish
  pod,
  arch: () => buildArch({ style: 'glacier-finish', halfSpan: ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE, thick: ARCH_THICK }),
  'arch-start': () => buildArch({ style: 'glacier-start', halfSpan: START_ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE * 0.85, thick: 2.8 }),
  'arch-finish': () => buildArch({ style: 'glacier-finish', halfSpan: ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE, thick: ARCH_THICK }),
  // the GLB (public/models/start-finish-arch.glb) in its own unit space:
  // 1 m wide, 0.862 tall; this code fallback is the finish arch shrunk to match
  'start-finish-arch': () => {
    const parts = buildArch({ style: 'glacier-finish', halfSpan: ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE, thick: ARCH_THICK });
    const k = 1 / (2 * (ARCH_HALF_SPAN + ARCH_THICK + 0.35));
    return parts.map((p) => ({ ...p, geometry: p.geometry.clone().scale(k, k, k) }));
  },
  crate,
  'ice-bench': iceBench,
  'bunting-pole': buntingPole,
  bunting,
  grandstand,
  'crowd-seal': crowdSeal,
  'ice-cannon': iceCannon,
  // glacier: track items
  'ice-block': iceBlock,
  snowball,
  'ice-patch': icePatch,
  log,
  ramp,
  fish,
  'teal-fish': tealFish,
  // glacier: dressing and set pieces
  chevron,
  pine,
  'pine-lod': pineLod,
  rock,
  'rock-small': rockSmall,
  'rock-large': rockLarge,
  pillar,
  'ice-wall': iceWall,
  'river-ice': riverIce,
  'tunnel-ring': tunnelRing,
  'guide-light': guideLight,
  'light-shaft': lightShaft,
  // ice canyon
  'canyon-arch-start': () => buildArch({ style: 'canyon-start', halfSpan: START_ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE * 0.85, thick: 2.8 }),
  'canyon-arch-finish': () => buildArch({ style: 'canyon-finish', halfSpan: ARCH_HALF_SPAN, legH: ARCH_LEG_H, rise: ARCH_RISE, thick: ARCH_THICK }),
  'ice-pillar': icePillar,
  'ice-boulder': iceBoulder,
  boulder: iceBoulder,
  'ice-ramp': iceRamp,
  icicles,
  icicle: icicleFallen,
  'crystal-cluster': crystalCluster,
  'ice-wall-panel': iceWallPanel,
  'ice-rail': iceRail,
  'dive-hole': diveHole,
  'frozen-waterfall': frozenWaterfall,
  'snow-drift': snowDrift,
  'banner-pole': bannerPole,
  'rock-cluster': rockCluster,
  'cavern-terrace': cavernTerrace,
  // name slots for the coming GLBs (public/models/<name>.glb replaces each);
  // until then each shows the closest existing prop or a small stand-in
  'snowy-rock': rock,
  // the snowy rock's far LOD (scripts/build-rock-lod.mjs); RockScatter draws it with the rock's material
  'snowy-rock-lod1': rockSmall,
  // far LODs of the models (scripts/build-prop-lods.mjs); drawn with the full model's material
  'fish-lod1': fish,
  'ice-block-lod1': iceBlock,
  'snowball-lod1': snowball,
  'icicle-cluster-lod1': icicles,
  'ice-crystal-spikes-lod1': crystalCluster,
  'start-pod-lod1': pod,
  'start-pod': pod,
  'pine-tree': pine,
  igloo: comingIgloo,
  'gold-trophy': comingTrophy,
  'winter-beanie': comingBeanie,
  'lantern-post': comingLantern,
  // the Ice Canyon models (code stand-ins until the GLB loads)
  'ice-crystal-spikes': crystalCluster,
  'icicle-cluster': icicles,
  'tunnel-entrance-glacier': tunnelRing,
  'tunnel-entrance-canyon': tunnelRing,
  'kaspa-logo-official': logoDisc('brand/kaspa-logo-official.png'),
  'kaspa-logo-mint': logoDisc('brand/kaspa-logo.webp'),
  'kaspa-logo-glacier': logoDisc('brand/kaspa-logo-glacier-ice.webp'),
  // the mid-distance glacier set pieces (1 model unit wide; GlacierCliffs.tsx places them) and
  // their far LODs, drawn with the hero's material; the stand-in is a unit block
  'glacier-cliff-a': unitCliff(0.251, 0.456),
  'glacier-cliff-a-lod1': unitCliff(0.251, 0.456),
  'glacier-cliff-b': unitCliff(0.788, 1.009),
  'glacier-cliff-b-lod1': unitCliff(0.788, 1.009),
  'glacier-cliff-c': unitCliff(1.396, 1.047),
  'glacier-cliff-c-lod1': unitCliff(1.396, 1.047),
  // the snow grandstand (1 unit wide, front edge on z = 0, rising toward -Z) and the canyon ice pillar/wall
  'snow-grandstand': unitCliff(0.301, 0.537),
  'canyon-ice-pillar': unitCliff(1.367, 1.032),
  'canyon-ice-pillar-lod1': unitCliff(1.367, 1.032),
  'canyon-ice-wall-segment': unitCliff(0.688, 0.246),
  'canyon-ice-wall-segment-lod1': unitCliff(0.688, 0.246),
  // the underwater tube (the underwater tube dive route; UnderwaterTube.tsx) and the rare frozen-seal easter egg
  'underwater-tube-glass': unitCliff(0.02, 0.6),
  'underwater-tube-arch': unitCliff(0.56, 0.2),
  'underwater-tube-arch-lod1': unitCliff(0.56, 0.2),
  'frozen-seal-standin': unitCliff(1, 0.7),
  // the ice chunks (Ice Canyon; IceChunks.tsx), 1 unit wide, base on y = 0
  'ice-chunk-boulder': unitCliff(0.726, 0.92),
  'ice-chunk-shard': unitCliff(1.38, 0.5),
  'ice-chunk-slab': unitCliff(0.21, 0.73),
  'ice-chunk-cluster': unitCliff(0.762, 0.86),
  // the fence post (bunting rope at its ring), Kaspa banner (KaspaBanners.tsx) and confetti cannon
  'fence-post': unitCliff(1, 0.3),
  'fence-post-lod1': unitCliff(1, 0.3),
  'kaspa-banner': unitCliff(1, 0.1),
  'kaspa-banner-lod1': unitCliff(1, 0.1),
  'confetti-cannon': unitCliff(0.86, 1),
};

/** Model names reserved for the coming GLBs (the final seal keeps the name 'seal'). */
export const COMING_MODELS = ['seal', 'snowy-rock', 'start-pod', 'pine-tree', 'igloo', 'gold-trophy', 'winter-beanie', 'lantern-post'] as const;

export interface PropInfo {
  group: 'Glacier Run' | 'Ice Canyon';
  /** Where the prop stands (a label in the props gallery). */
  scene?: string;
  /** Gallery view: model scale and camera distance. */
  scale?: [number, number, number];
  dist?: number;
  lift?: number;
  /** Turntable start angle (radians). */
  yaw?: number;
  /** Gallery camera straight on the +Z face. */
  front?: boolean;
}

export const PROP_INFO: Record<string, PropInfo> = {
  pod: { group: 'Glacier Run' },
  'arch-finish': { yaw: 0.25, group: 'Glacier Run', scene: 'finish' },
  'arch-start': { yaw: 0.25, group: 'Glacier Run', scene: 'start' },
  crate: { group: 'Glacier Run' },
  'ice-bench': { group: 'Glacier Run' },
  'bunting-pole': { group: 'Glacier Run' },
  bunting: { group: 'Glacier Run', lift: -1.4 },
  'ice-block': { group: 'Glacier Run' },
  snowball: { group: 'Glacier Run' },
  'ice-patch': { group: 'Glacier Run' },
  log: { group: 'Glacier Run' },
  ramp: { group: 'Glacier Run' },
  'ice-cannon': { group: 'Glacier Run' },
  chevron: { group: 'Glacier Run' },
  pine: { group: 'Glacier Run' },
  'pine-lod': { group: 'Glacier Run' },
  'rock-small': { group: 'Glacier Run' },
  rock: { group: 'Glacier Run' },
  'rock-large': { group: 'Glacier Run' },
  pillar: { group: 'Glacier Run', scene: 'pillar run', scale: [3, 12, 3] },
  'ice-wall': { yaw: 0.25, group: 'Glacier Run', scene: 'ice walls' },
  'river-ice': { group: 'Glacier Run', scene: 'fish river' },
  'tunnel-ring': { yaw: 0.25, group: 'Glacier Run', scene: 'ice tunnel' },
  'guide-light': { group: 'Glacier Run', scene: 'ice tunnel' },
  'light-shaft': { group: 'Glacier Run', scene: 'ice tunnel', lift: 6 },
  grandstand: { yaw: 0.25, group: 'Glacier Run', scene: 'finish' },
  'crowd-seal': { yaw: 0.3, group: 'Glacier Run', scene: 'finish' },
  fish: { group: 'Glacier Run', scene: 'fish river', lift: 0.4 },
  'teal-fish': { group: 'Glacier Run', scene: 'fish river', lift: 0.4 },
  'canyon-arch-start': { yaw: 0.25, group: 'Ice Canyon', scene: 'chasm' },
  'canyon-arch-finish': { yaw: 0.25, group: 'Ice Canyon', scene: 'finish cavern' },
  'ice-pillar': { group: 'Ice Canyon' },
  'ice-boulder': { group: 'Ice Canyon' },
  'ice-ramp': { group: 'Ice Canyon' },
  icicles: { group: 'Ice Canyon', lift: 2.6 },
  icicle: { group: 'Ice Canyon', scene: 'icicle chamber' },
  'ice-wall-panel': { group: 'Ice Canyon' },
  'dive-hole': { group: 'Ice Canyon', scene: 'frozen lake' },
  'frozen-waterfall': { group: 'Ice Canyon' },
  'crystal-cluster': { group: 'Ice Canyon' },
  'snow-drift': { group: 'Ice Canyon' },
  'ice-rail': { group: 'Ice Canyon' },
  'banner-pole': { group: 'Ice Canyon' },
  'rock-cluster': { group: 'Ice Canyon' },
  'cavern-terrace': { yaw: 0.25, group: 'Ice Canyon', scene: 'finish cavern' },
};

export {
  ARCH_GLB, ARCH_LOGO, ARCH_LOGO_FLAT, archLogo3D, logoModelFor, archGlbParts, archGlbScale, archLogoOverlay, archPlaque, buildArch, kaspaLogoTexture, kaspaLogoMaterial, logoPathFor,
  trackArchParts, trackArchScale,
} from './arch';
export type { ArchOpts, ArchStyle, TrackArchOpts } from './arch';
export { PineSnowPuffs, PuffPool } from './SnowPuffs';
export { trophyWithLogo } from './coming';
export type { PlaqueDecalOpts } from './coming';
export { buildBuntingSpan, BUNTING_TOP_Y, STAND_LEN, STAND_TIERS, TUNNEL_RING_R } from './glacier';
export { CROWD_HEIGHT, crowdSlots } from './creatures';
export { propMaterial, propProfile, propQuality, setPropQuality } from './materials';
export type { PropMaterialKey } from './materials';
export type { PropPart } from './types';
