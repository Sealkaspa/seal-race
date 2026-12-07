/**
 * Which GLBs each scene needs, so a visitor downloads the lobby first, then
 * only the track being raced.
 *
 * - LOBBY_MODELS / TRACK_MODELS: ModelLibrary names (`getModel`) that have a
 *   GLB. Names without a GLB (the code-built props) need no entry: they are
 *   built on first use. A GLB name used before it was loaded falls back to its
 *   code placeholder and logs `[models] … add it to manifest.ts` in dev.
 * - TRACK_DIRECT: GLBs a track's components load themselves (edge kit, slide
 *   seal); listed only so the lobby can prefetch them.
 * - TRACK_TEXTURES: surface texture sets (look/surfaces/textures.ts) a race
 *   asks for, also only for the prefetch.
 * The seal, its poses and the pine load from their own components in the
 * lobby already and are shared by both tracks.
 *
 * Measured by running the lobby and a race on each track and reading
 * `window.__sealModelsUsed` (getModel names) and `window.__sealModels` (every
 * GLB requested); redo that when a scene starts using another model.
 */
import type { TrackId } from '../../game/sim';
import { useEffect, useState } from 'react';
import { modelFetchUrl, prefetchAsset, setLoadPriority, surfaceFirstUrl } from '../assets';
import { setLobbyTrack, useLobby } from '../../lobby/store';
import { loadModels } from './ModelLibrary';
import { loadSealAsset } from '../seal/rig';
import { pineSourceParts } from '../props/PineForest';

export const LOBBY_MODELS: readonly string[] = ['igloo', 'gold-trophy'];

/** Shared by both races. */
const RACE_COMMON = [
  'fish', 'fish-lod1', 'gold-trophy', 'igloo', 'ice-block', 'ice-block-lod1', 'icicle-cluster', 'icicle-cluster-lod1',
  'snow-grandstand', 'snowball', 'snowball-lod1', 'snowy-rock', 'snowy-rock-lod1', 'start-finish-arch', 'start-pod', 'start-pod-lod1',
  // frozen surprises in the ice walls (props/FrozenSurprises.tsx): fish, coin, snowball, seal, crystals
  'frozen-seal-standin', 'kaspa-logo-glacier', 'ice-crystal-spikes', 'ice-crystal-spikes-lod1',
  // fence posts (bunting), Kaspa banners and the finish confetti cannons (POLISH)
  'fence-post', 'fence-post-lod1', 'kaspa-banner', 'kaspa-banner-lod1', 'confetti-cannon',
  // Kaspa coins along both tracks (props/SeatPickups.tsx)
  'kaspa-coin', 'kaspa-coin-lod1',
  // the mega ramp on each final straight (trick combos)
  'mega-ramp', 'mega-ramp-lod1',
];

export const TRACK_MODELS: Record<TrackId, readonly string[]> = {
  'glacier-run': [
    ...RACE_COMMON, 'glacier-cliff-a', 'glacier-cliff-a-lod1', 'glacier-cliff-b', 'glacier-cliff-b-lod1', 'glacier-cliff-c', 'glacier-cliff-c-lod1',
    'log', 'glacier-tunnel-entrance',
    // 90 s Glacier: 'ice-chunk' obstacles in the icefield and the bonus line (TRACK)
    'ice-chunk-boulder', 'ice-chunk-shard', 'ice-chunk-slab', 'ice-chunk-cluster',
    // the finish set: the ice arch (finish and straights), the ice grandstands, the crystal clusters
    'glacier-ice-arch', 'glacier-ice-arch-lod1', 'ice-grandstand', 'glacier-crystal-a', 'glacier-crystal-a-lod1', 'glacier-crystal-b', 'glacier-crystal-b-lod1',
    // ... the seal statues, signposts, chevrons, fish barrels, the lighthouse and the orca (props/GlacierLandmarks.tsx)
    'glacier-seal-statue', 'glacier-seal-statue-lod1', 'glacier-signpost', 'glacier-signpost-lod1', 'glacier-arrow-sign', 'glacier-arrow-sign-lod1',
    'glacier-fish-barrel', 'glacier-fish-barrel-lod1', 'glacier-lighthouse', 'glacier-lighthouse-lod1', 'glacier-orca',
    // ... the puffins on the fence posts and the ice waterfalls (they replace the frozen waterfall there)
    'glacier-puffin', 'glacier-puffin-lod1', 'glacier-ice-waterfall', 'glacier-ice-waterfall-lod1',
  ],
  'ice-canyon': [
    ...RACE_COMMON, 'canyon-ice-pillar', 'canyon-ice-pillar-lod1', 'frozen-waterfall',
    'kaspa-logo-mint', 'tunnel-entrance-canyon', 'canyon-ice-wall-segment', 'canyon-ice-wall-segment-lod1', 'canyon-tunnel-portal', 'canyon-tunnel-portal-lod1', 'underwater-tube-glass', 'underwater-tube-arch', 'underwater-tube-arch-lod1',
    'ice-chunk-boulder', 'ice-chunk-shard', 'ice-chunk-slab', 'ice-chunk-cluster', 'snow-grandstand-lod1',
    // the canyon set (props/CanyonLandmarks.tsx): the crystal arch (finish gate), the rope bridges, the shipwreck
    'canyon-crystal-arch', 'canyon-crystal-arch-lod1', 'canyon-rope-bridge', 'canyon-rope-bridge-lod1', 'canyon-shipwreck', 'canyon-shipwreck-lod1',
    // ... the narwhal's leap (one, drawn only during it: no LOD) and the ice platforms (spectator perches)
    'canyon-narwhal', 'canyon-ice-platform', 'canyon-ice-platform-lod1',
    // ... and Glacier Run's furniture placed with the canyon's geometry
    'glacier-seal-statue', 'glacier-seal-statue-lod1', 'glacier-signpost', 'glacier-signpost-lod1', 'glacier-arrow-sign', 'glacier-arrow-sign-lod1',
    'glacier-fish-barrel', 'glacier-fish-barrel-lod1', 'glacier-crystal-a', 'glacier-crystal-a-lod1', 'glacier-crystal-b', 'glacier-crystal-b-lod1',
    'glacier-puffin', 'glacier-puffin-lod1',
  ],
};

export const TRACK_DIRECT: Record<TrackId, readonly string[]> = {
  'glacier-run': ['seal-slide', 'seal-slide-lod1', 'seal-pose-throw-slide', 'seal-pose-throw-slide-lod1', 'snow-bank-curb', 'snow-bank-curb-lod1', 'ice-wall-segment', 'ice-wall-segment-lod1', 'rock-cliff-segment', 'rock-cliff-segment-lod1'],
  'ice-canyon': ['seal-slide', 'seal-slide-lod1', 'seal-pose-throw-slide', 'seal-pose-throw-slide-lod1', 'snow-bank-curb', 'snow-bank-curb-lod1', 'canyon-ice-wall-segment', 'canyon-ice-wall-segment-lod1'],
};

/**
 * CLOSE tier: higher-detail copies for close-ups, loaded lazily by
 * their own components and never waited for. `lobby`: the lobby and the results / podium view
 * (seal/rig.ts `setClose` after whenLobbyLoaded(); Trophy `close`). `race`: the player's own slide
 * seal within 12 m of the camera (seal/slide.ts `setDetail`). The seal-pose-*-close files are used
 * when present (they need the pose masters).
 */
export const CLOSE_MODELS = {
  lobby: ['seal-close', 'seal-pose-wave-close', 'seal-pose-victory-close', 'seal-pose-clap-close', 'gold-trophy-close'],
  race: ['seal-slide-close', 'seal-pose-throw-slide-close'],
} as const;

const SURF = (sets: string[]): string[] => sets.flatMap((s) => (s === 'canyon-ice' ? ['albedo', 'normal', 'rough', 'emissive'] : ['albedo', 'normal', 'rough']).map((m) => `textures/${s}-${m}.ktx2`));
export const TRACK_TEXTURES: Record<TrackId, readonly string[]> = {
  'glacier-run': SURF(['snow', 'rock-cliff', 'river-ice', 'canyon-ice']),
  'ice-canyon': SURF(['snow', 'rock-cliff', 'river-ice', 'canyon-ice']),
};

let lobbyFirst: Promise<void> | null = null;
/**
 * Resolves once the lobby's own files are in (its models, the seal and its
 * poses, the pine), plus a short pause: race downloads (the prefetch below and
 * the race prep) wait for it, so on a slow line the lobby fills first.
 */
export function whenLobbyLoaded(): Promise<void> {
  lobbyFirst ??= Promise.all([loadModels(LOBBY_MODELS), loadSealAsset().catch(() => null), pineSourceParts().catch(() => null)])
    .then(() => new Promise<void>((r) => setTimeout(r, 300)));
  return lobbyFirst;
}

// ------------------------------------------------------------------ the settled track

/** How long the lobby's track must stay unchanged before its downloads start (the host may still be choosing). */
export const TRACK_SETTLE_MS = 2000;
let settled: TrackId | null = null;
const settleListeners = new Set<(t: TrackId) => void>();
let settleTimer: ReturnType<typeof setTimeout> | null = null;
/**
 * The lobby's track once it has held for TRACK_SETTLE_MS in an open room (not on the name prompt, where the
 * default pick means nothing yet). Race downloads follow this, not the live pick, so a host who switches
 * Glacier → Canyon right away never makes the room download Glacier.
 */
function watchSettle(): void {
  if (typeof window === 'undefined' || settleTimer !== null) return;
  const check = () => {
    const l = useLobby.getState();
    if (settleTimer) clearTimeout(settleTimer);
    if (l.status === 'closed') { settleTimer = null; return; }
    const t = l.track;
    if (t === settled) return;
    settleTimer = setTimeout(() => {
      settleTimer = null;
      settled = t;
      for (const fn of settleListeners) fn(t);
    }, TRACK_SETTLE_MS);
  };
  useLobby.subscribe((s, p) => { if (s.track !== p.track || s.status !== p.status) check(); });
  settleTimer = setTimeout(() => { settleTimer = null; check(); }, 0);
}
// test hook: the host picks a track as the lobby's track card does (`window.__sealPickTrack('ice-canyon')`)
if (typeof window !== 'undefined') (window as unknown as { __sealPickTrack: (t: TrackId) => void }).__sealPickTrack = (t) => setLobbyTrack(t);

export function settledTrack(): TrackId | null {
  return settled;
}
/** React: the settled track (null until the room is open and the pick has held). */
export function useSettledTrack(): TrackId | null {
  const [t, setT] = useState<TrackId | null>(settled);
  useEffect(() => {
    watchSettle();
    const fn = (x: TrackId) => setT(x);
    settleListeners.add(fn);
    setT(settled);
    return () => { settleListeners.delete(fn); };
  }, []);
  return t;
}

// fetch order for the GLB queue (assets.ts): the lobby, then the settled (or live) track, the other track last
const LOBBY_FILES = new Set<string>([...LOBBY_MODELS, 'seal', 'seal-lod1', 'pine-tree', 'kaspa-logo-official', 'seal-pose-wave', 'seal-pose-wave-lod1', 'seal-pose-clap', 'seal-pose-clap-lod1', 'seal-pose-victory', 'seal-pose-victory-lod1']);
setLoadPriority((name) => {
  if (LOBBY_FILES.has(name)) return 0;
  const t = settled ?? useLobby.getState().track;
  const mine = TRACK_MODELS[t].includes(name) || TRACK_DIRECT[t].includes(name);
  if (mine) return 1;
  const other = (Object.keys(TRACK_MODELS) as TrackId[]).some((k) => k !== t && (TRACK_MODELS[k].includes(name) || TRACK_DIRECT[k].includes(name)));
  return other ? 3 : 2;
});

const prefetched = new Set<TrackId>();
/**
 * Gets a track ready while the player is in the lobby: builds its ModelLibrary
 * models and warms the HTTP cache for the files its components load later
 * (hashed and immutable in production, so the race start reads them from disk).
 * Runs when the browser is idle; safe to call often.
 */
export function prefetchTrack(track: TrackId): void {
  if (prefetched.has(track)) return;
  prefetched.add(track);
  const idle = (fn: () => void) => ((window as { requestIdleCallback?: (f: () => void, o?: { timeout: number }) => void }).requestIdleCallback ?? ((f: () => void) => setTimeout(f, 200)))(fn, { timeout: 2000 });
  void whenLobbyLoaded().then(() => idle(() => {
    void loadModels(TRACK_MODELS[track]);
    // warm the cache with what the components will fetch first: the low copies (assets.ts), no normal maps yet
    // the loaders reuse these very bytes (assets.ts prefetchAsset), so nothing is downloaded twice
    const urls = TRACK_DIRECT[track].map((n) => modelFetchUrl(n));
    for (const f of TRACK_TEXTURES[track]) {
      const file = f.replace(/^textures\//, '');
      const first = surfaceFirstUrl(file);
      if (first.low || !file.endsWith('-normal.ktx2')) urls.push(first.url);
    }
    for (const u of urls) prefetchAsset(u);
  }));
}
