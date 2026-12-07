/**
 * One quality profile, four tiers (LOW / MEDIUM / HIGH / ULTRA). Pure data: no imports, so tests and
 * workers can read it. Every layer reads knobs from here (through look/quality.ts), never the tier name.
 *
 * Two classes of knob:
 *  - rebuild: changes a shader, re-allocates the post chain, remounts geometry or changes the canvas.
 *    Lobby only; a tier change mid-race applies these at the next race mount.
 *  - instant: a uniform, a count, a range or a rate. Safe at any time; the runtime ladder may override
 *    them (look/quality.ts `setInstantOverrides`).
 *
 * HIGH and MEDIUM reproduce the two tiers that existed before this table.
 */

export type QualityTier = 'low' | 'medium' | 'high' | 'ultra';
export const TIERS: readonly QualityTier[] = ['low', 'medium', 'high', 'ultra'];

export interface RebuildKnobs {
  /** Canvas DPR = min(dprMax, max(min(dprFloor, base), base * dprScale)), base = min(devicePixelRatio, 2). */
  dprScale: number;
  dprFloor: number;
  dprMax: number;
  /** 'full': the HDR chain (AO, bloom, merged colour pass, SMAA pass). 'lite': one merged pass with FXAA. */
  post: 'full' | 'lite';
  aa: 'msaa' | 'smaa' | 'fxaa' | 'none';
  /** MSAA samples in the post chain's scene buffer (0 unless aa = 'msaa'). */
  msaa: number;
  /** Screen-space ambient occlusion (N8AO, half resolution). */
  ao: boolean;
  /** Bloom mip levels (0 = no bloom). */
  bloomLevels: number;
  /** Sun shadow map size (0 = blob shadows only). */
  shadowMap: number;
  /** Ice refraction (the transmission pass: a full-size scene copy per frame). ULTRA only. */
  transmission: boolean;
  /** Planar reflections on river and lake ice (else the environment map). */
  reflections: boolean;
  /** Surface shader variant (look/surfaces): 'low' = one texture layer, no triplanar sides, no glints. */
  surfaces: 'low' | 'medium' | 'high';
  /** Set-piece shader extras (Voronoi cracks, clearcoat, glitter). */
  propShader: 'low' | 'medium' | 'high';
  cloudOctaves: number;
  aurora: boolean;
  /** The CLOSE model tier (lobby seals, own seal up close, podium trophy). */
  closeModels: boolean;
  /** GLB texture cap in px (0 = as built); set pieces (hero textures) use textureCapHero. */
  textureCap: number;
  textureCapHero: number;
  /** Share of scatter props placed (rocks, ...). */
  propDensity: number;
  /** Light speed blur toward the screen edges at speed and while boosting (one convolution in the colour pass). */
  motionBlur: boolean;
  /** Extra scene detail added by the graphics pass (track dressing counts, sky detail): 0 = none, 1 = some, 2 = all. */
  gfx: 0 | 1 | 2;
}

export interface InstantKnobs {
  /** Dynamic-resolution range, × the tier DPR. */
  scaleMin: number;
  scaleMax: number;
  /** Seals casting the sun shadow (only with a shadow map). */
  shadowCasters: number;
  particles: number;
  sprayRate: number;
  speedLines: number;
  shaftMotes: boolean;
  /** Share of light-shaft cards drawn. */
  shaftCards: number;
  /** Multipliers on the HIGH column of props/lodRanges.ts (MEDIUM keeps its own column: lodTable). */
  lodScale: number;
  farScale: number;
  /** Which lodRanges column the multipliers apply to. */
  lodTable: 'high' | 'medium';
  /** × the preset's fog far distance (hides the shorter draw distance). */
  fogFarScale: number;
  /** × the streamed track chunks' draw window ahead (terrain, road, rule props). */
  chunkAhead: number;
  snowNear: number;
  snowFar: number;
  windStreaks: number;
  birds: number;
  mistBands: number;
  /** Racing seals: full rig within this distance, the nearest heroSeals of them. */
  sealLodDist: number;
  heroSeals: number;
  /** Far seals re-pose their skeleton every N frames. */
  sealReposeEvery: number;
  crowdNear: number;
  crowdDrawDist: number;
  /** Rival DAG trails drawn (9 = all), blocks per seat. */
  dagRivals: number;
  dagPerSeat: number;
  /** LOD split recompute period (frames). */
  lodResortEvery: number;
  /** Update rate of the non-critical HUD parts (0 = every frame). */
  hudHz: number;
  /** Target main-pass draw count (tuning and telemetry; not enforced). */
  drawBudget: number;
  /** Frame cap (0 = display rate). */
  frameCap: 0 | 30;
}

export interface QualityProfile extends RebuildKnobs, InstantKnobs {
  tier: QualityTier;
}

export const REBUILD_KEYS: readonly (keyof RebuildKnobs)[] = [
  'dprScale', 'dprFloor', 'dprMax', 'post', 'aa', 'msaa', 'ao', 'bloomLevels', 'shadowMap', 'transmission', 'reflections',
  'surfaces', 'propShader', 'cloudOctaves', 'aurora', 'closeModels', 'textureCap', 'textureCapHero', 'propDensity', 'motionBlur', 'gfx',
];
export const INSTANT_KEYS: readonly (keyof InstantKnobs)[] = [
  'scaleMin', 'scaleMax', 'shadowCasters', 'particles', 'sprayRate', 'speedLines', 'shaftMotes', 'shaftCards', 'lodScale',
  'farScale', 'lodTable', 'fogFarScale', 'chunkAhead', 'snowNear', 'snowFar', 'windStreaks', 'birds', 'mistBands', 'sealLodDist',
  'heroSeals', 'sealReposeEvery', 'crowdNear', 'crowdDrawDist', 'dagRivals', 'dagPerSeat', 'lodResortEvery', 'hudHz',
  'drawBudget', 'frameCap',
];

const HIGH: QualityProfile = {
  tier: 'high',
  dprScale: 1, dprFloor: 1, dprMax: 1.5, post: 'full', aa: 'msaa', msaa: 4, ao: true, bloomLevels: 6, shadowMap: 1024,
  // real refraction (the transmission pass) is ULTRA only; HIGH uses the cheap fake everywhere
  transmission: false, reflections: true, surfaces: 'high', propShader: 'high', cloudOctaves: 5, aurora: true, closeModels: true,
  textureCap: 0, textureCapHero: 0, propDensity: 1, motionBlur: true, gfx: 2,
  scaleMin: 0.7, scaleMax: 1, shadowCasters: 4, particles: 2400, sprayRate: 1, speedLines: 64, shaftMotes: true, shaftCards: 1,
  lodScale: 1, farScale: 1, lodTable: 'high', fogFarScale: 1, chunkAhead: 1, snowNear: 900, snowFar: 2600, windStreaks: 70, birds: 21,
  mistBands: 4, sealLodDist: 60, heroSeals: 6, sealReposeEvery: 3, crowdNear: 24, crowdDrawDist: 150, dagRivals: 9,
  dagPerSeat: 60, lodResortEvery: 3, hudHz: 0, drawBudget: 400, frameCap: 0,
};

export const PROFILES: Readonly<Record<QualityTier, Readonly<QualityProfile>>> = {
  low: {
    tier: 'low',
    dprScale: 0.75, dprFloor: 0.6, dprMax: 0.85, post: 'lite', aa: 'fxaa', msaa: 0, ao: false, bloomLevels: 2, shadowMap: 0,
    transmission: false, reflections: false, surfaces: 'low', propShader: 'low', cloudOctaves: 2, aurora: false, closeModels: false,
    textureCap: 512, textureCapHero: 1024, propDensity: 0.45, motionBlur: false, gfx: 0,
    scaleMin: 0.6, scaleMax: 1, shadowCasters: 0, particles: 300, sprayRate: 0.3, speedLines: 16, shaftMotes: false,
    shaftCards: 0.5, lodScale: 0.45, farScale: 0.55, lodTable: 'high', fogFarScale: 0.6, chunkAhead: 0.6, snowNear: 200, snowFar: 400,
    windStreaks: 12, birds: 6, mistBands: 1, sealLodDist: 16, heroSeals: 2, sealReposeEvery: 4, crowdNear: 0,
    crowdDrawDist: 90, dagRivals: 0, dagPerSeat: 40, lodResortEvery: 6, hudHz: 10, drawBudget: 110, frameCap: 0,
  },
  medium: {
    tier: 'medium',
    dprScale: 0.75, dprFloor: 1, dprMax: 1.25, post: 'full', aa: 'smaa', msaa: 0, ao: false, bloomLevels: 4, shadowMap: 0,
    transmission: false, reflections: false, surfaces: 'medium', propShader: 'medium', cloudOctaves: 3, aurora: false,
    closeModels: true, textureCap: 0, textureCapHero: 0, propDensity: 0.6, motionBlur: false, gfx: 1,
    scaleMin: 0.7, scaleMax: 1, shadowCasters: 0, particles: 900, sprayRate: 0.55, speedLines: 40, shaftMotes: false,
    shaftCards: 1, lodScale: 1, farScale: 1, lodTable: 'medium', fogFarScale: 1, chunkAhead: 1, snowNear: 450, snowFar: 1200,
    windStreaks: 34, birds: 12, mistBands: 2, sealLodDist: 30, heroSeals: 4, sealReposeEvery: 3, crowdNear: 24,
    crowdDrawDist: 150, dagRivals: 9, dagPerSeat: 60, lodResortEvery: 3, hudHz: 0, drawBudget: 300, frameCap: 0,
  },
  high: HIGH,
  ultra: {
    ...HIGH, tier: 'ultra', transmission: true, dprMax: 2, shadowMap: 2048, scaleMin: 0.75, shadowCasters: 6, lodScale: 1.5,
    farScale: 1.15, sealLodDist: 80, heroSeals: 8, crowdNear: 40, crowdDrawDist: 180, drawBudget: 450,
  },
};

/** Below / above in the ladder of tiers (rank 0 = low). */
export function tierRank(t: QualityTier): number {
  return TIERS.indexOf(t);
}

export function isTier(v: unknown): v is QualityTier {
  return typeof v === 'string' && (TIERS as readonly string[]).includes(v);
}
