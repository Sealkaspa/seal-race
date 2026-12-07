/**
 * Quality: the one store and subscription for the graphics tier (LOW / MEDIUM / HIGH / ULTRA).
 * The tier table is in ./profile.ts; every layer reads knobs, never the tier name.
 *
 *  - `useTierProfile()` (React) / `tierProfile(t)`: the tier's preset. Use it for rebuild knobs
 *    (shader variants, post chain, canvas DPR): it changes only when the tier changes.
 *  - `profile()`: the live profile = preset + the runtime ladder's instant overrides. Read it per frame.
 *  - `onProfile(name, fn)`: runs now and on every tier or override change, with the changed keys.
 *  - `setQualityTier(t, source)`: the only writer of the store's `quality`.
 *  - `setInstantOverrides(patch)`: the runtime controller's layer (instant keys only).
 *
 * The choice is remembered in localStorage (`?quality=` still wins and is never remembered).
 * First visit (nothing remembered): the lobby probe (render/RacePrep.tsx) decides.
 */
import { urlQuality, useUi } from '../../store';
import { setPropQuality } from '../props/materials';
import { crowdLimits } from '../props/crowdSealMesh';
import { chunkView } from '../chunks';
import type { Quality } from '../../store';
import { INSTANT_KEYS, PROFILES, REBUILD_KEYS, TIERS, isTier } from './profile';
import type { InstantKnobs, QualityProfile, QualityTier } from './profile';

export type { InstantKnobs, QualityProfile, QualityTier, RebuildKnobs } from './profile';
export { INSTANT_KEYS, PROFILES, REBUILD_KEYS, TIERS, tierRank } from './profile';

/** Kept for the move: the old names. */
export type LookTier = QualityTier;
export type LookQuality = QualityProfile;
export const QUALITY = PROFILES;

export function tierOf(q: Quality): QualityTier {
  return q;
}

export function tierProfile(t: QualityTier): Readonly<QualityProfile> {
  return PROFILES[t];
}

/** The current tier's preset (re-renders when the tier changes, not on instant overrides). */
export function useTierProfile(): Readonly<QualityProfile> {
  return PROFILES[useUi((s) => s.quality)];
}
export const useLookQuality = useTierProfile;

export function currentLookQuality(): Readonly<QualityProfile> {
  return PROFILES[useUi.getState().quality];
}

/**
 * The tier's canvas DPR: retina trimmed by the tier, never below min(dprFloor, base) from trimming alone,
 * capped by dprMax. Dynamic resolution scales the post chain's buffers below it (the canvas never resizes for it).
 */
export function tierDpr(p: QualityProfile): number {
  const base = Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2);
  return Math.min(p.dprMax, Math.max(Math.min(p.dprFloor, base), base * p.dprScale));
}

// ---- live profile: preset + instant overrides --------------------------------------------------

let overrides: Partial<InstantKnobs> = {};
let live: Readonly<QualityProfile> = PROFILES[useUi.getState().quality];
let liveTier: QualityTier = live.tier;

/** The live profile (preset + instant overrides). Cheap: read it per frame. */
export function profile(): Readonly<QualityProfile> {
  return live;
}

type ProfileHook = (p: Readonly<QualityProfile>, changed: readonly (keyof QualityProfile)[]) => void;
const profileHooks = new Map<string, ProfileHook>();
const ALL_KEYS = ['tier', ...REBUILD_KEYS, ...INSTANT_KEYS] as readonly (keyof QualityProfile)[];

/** Register under a unique name (re-registering replaces). Runs now with every key, then on each change. */
export function onProfile(name: string, fn: ProfileHook): () => void {
  profileHooks.set(name, fn);
  try { fn(live, ALL_KEYS); } catch (e) { console.error(`profile hook ${name}`, e); }
  return () => { if (profileHooks.get(name) === fn) profileHooks.delete(name); };
}

function recompute(): void {
  const prev = live;
  const next = Object.freeze({ ...PROFILES[liveTier], ...overrides }) as QualityProfile;
  const changed = ALL_KEYS.filter((k) => prev[k] !== next[k]);
  live = next;
  if (!changed.length) return;
  for (const [name, fn] of profileHooks) {
    try { fn(live, changed); } catch (e) { console.error(`profile hook ${name}`, e); }
  }
}

const INSTANT = new Set<string>(INSTANT_KEYS);

/** The runtime ladder's layer: instant knobs only (dev builds throw on a rebuild key). null clears it. */
export function setInstantOverrides(patch: Partial<InstantKnobs> | null): void {
  if (patch && import.meta.env.DEV) {
    for (const k of Object.keys(patch)) if (!INSTANT.has(k)) throw new Error(`setInstantOverrides: '${k}' is not an instant knob`);
  }
  overrides = patch ? { ...patch } : {};
  recompute();
}

export function instantOverrides(): Readonly<Partial<InstantKnobs>> {
  return overrides;
}

// ---- tier changes --------------------------------------------------------------------------------

type QualityHook = (tier: QualityTier, q: Readonly<QualityProfile>) => void;
const hooks = new Map<string, QualityHook>();
let lastTier: QualityTier | null = null;

/** Old-style hook: runs now and on every TIER change (props, surfaces, ...). Returns an unregister function. */
export function onLookQuality(name: string, fn: QualityHook): () => void {
  hooks.set(name, fn);
  const tier = useUi.getState().quality;
  try { fn(tier, PROFILES[tier]); } catch (e) { console.error(`quality hook ${name}`, e); }
  return () => { if (hooks.get(name) === fn) hooks.delete(name); };
}

const STORE_KEY = 'sealRace.quality';
/** Who set the remembered tier: 'user' (the menu), 'probe' (the lobby probe) or 'auto' (the controller between races). */
const PICK_KEY = 'sealRace.qualityPick';
const forcedByUrl = urlQuality() !== null;
type Source = 'user' | 'probe' | 'auto';
let source: Source | 'init' = 'init';
let probePending = false;

/** Set the tier (the only writer of the store's `quality`). Rebuild knobs take effect at the next lobby/race mount. */
export function setQualityTier(t: QualityTier, src: Source = 'user'): void {
  const prev = source;
  source = src;
  try { useUi.setState({ quality: t }); } finally { source = prev === 'init' ? 'user' : prev; }
}

/** Old name. */
export function setLookTier(tier: QualityTier): void {
  setQualityTier(tier, 'user');
}

function broadcast(q: Quality): void {
  const tier = q;
  if (tier === lastTier) return;
  lastTier = tier;
  liveTier = tier;
  overrides = {};
  recompute();
  for (const [name, fn] of hooks) {
    try { fn(tier, PROFILES[tier]); } catch (e) { console.error(`quality hook ${name}`, e); }
  }
  // a test URL flag must not become the remembered choice; nor does the starting value
  if (forcedByUrl || source === 'init') return;
  if (source === 'user') probePending = false;
  try { localStorage.setItem(STORE_KEY, tier); localStorage.setItem(PICK_KEY, source); } catch { /* private mode */ }
}

// remembered choice (the URL flag wins, for tests). A remembered Medium predates the probe and was always
// picked by hand; a remembered High without a source was only the old default, so that visitor gets the probe.
try {
  const saved = localStorage.getItem(STORE_KEY);
  const pick = localStorage.getItem(PICK_KEY);
  if (!forcedByUrl) {
    if (isTier(saved) && (pick === 'user' || pick === 'probe' || pick === 'auto' || saved === 'medium')) useUi.setState({ quality: saved });
    else probePending = true;
  }
} catch { /* no storage */ }

/** True while the first-visit GPU probe should still run (nothing remembered, no URL flag, no menu choice yet). */
export function probeWanted(): boolean {
  return probePending && !forcedByUrl;
}

/** The probe's verdict. `pass` true/false keeps the old two-way result (High / Medium); a tier picks it directly. */
export function applyProbeResult(pass: boolean | QualityTier, detail?: Record<string, unknown>): void {
  if (!probeWanted()) return;
  probePending = false;
  const tier: QualityTier = typeof pass === 'string' ? pass : pass ? 'high' : 'medium';
  console.info(`[perf] GPU probe: ${tier}`, detail ?? '');
  if (useUi.getState().quality === tier) {
    try { localStorage.setItem(STORE_KEY, tier); localStorage.setItem(PICK_KEY, 'probe'); } catch { /* private mode */ }
  } else setQualityTier(tier, 'probe');
}

// props' own translucent materials and budgets follow the tier too
onLookQuality('props', (_t, p) => setPropQuality(p));
// crowd stands: near-copy seats and draw distance (instant)
onProfile('crowd', (p) => { crowdLimits.nearMax = p.crowdNear; crowdLimits.drawDist = p.crowdDrawDist; chunkView.aheadScale = p.chunkAhead; });
broadcast(useUi.getState().quality);
source = 'user';
useUi.subscribe((s) => broadcast(s.quality));

if (typeof window !== 'undefined') {
  // merged, not replaced: Auto quality (render/quality/debug.ts) adds its hooks to the same object
  const w = window as unknown as { __quality?: Record<string, unknown> };
  w.__quality = Object.assign(w.__quality ?? {}, { profile, tierProfile, setQualityTier, setInstantOverrides, tiers: TIERS });
}
