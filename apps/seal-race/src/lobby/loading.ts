/**
 * The lobby → race loading screen's state.
 *
 * Sequence: lobby 3-2-1 → hop off + swoop (LobbyScene) → beginRaceLoading():
 * the loading screen fades in over the lobby, then the race scene is mounted
 * behind it (the lobby unmounts) → progress = real work (model/texture loads
 * through three's loading manager, the race scene's first frames after its
 * compile-at-mount) → the screen fades out into the start pods:
 *  - room race: at goAt − 3.6 s (NET's server-synced GO), so everyone lands
 *    together just before the sim's own 3-2-1;
 *  - offline: as soon as the scene is ready (and the DAG has had a moment);
 *    the offline sim is held (raceHold) until the fade starts, so its
 *    countdown is never eaten by the loading.
 */
import { create } from 'zustand';
import { DefaultLoadingManager } from 'three';

export type LoadingPhase = 'off' | 'in' | 'hold' | 'out';

export interface LoadingState {
  phase: LoadingPhase;
  /** performance.now() when the screen started. */
  t0: number;
  /** Real progress 0..1 (the screen eases toward it). */
  progress: number;
  /** The local race scene has drawn its first frames. */
  sceneReady: boolean;
  /** Which painted loading screen this race shows (alternates per race, starting at random). */
  art: number;
}

export const useLoading = create<LoadingState>(() => ({ phase: 'off', t0: 0, progress: 0, sceneReady: false, art: Math.floor(Math.random() * 1000) }));

/** Holds the offline race (no ticks) while the loading screen is up; Scene.tsx's driver reads it. */
export const raceHold = { on: false };

/** Blocks in the loading DAG (a nod to 10 BPS: five seconds of blocks). */
export const LOADING_BLOCKS = 50;

// asset loads: every GLTF/texture loader that uses three's default manager reports here
const assets = { total: 0, loaded: 0 };
const prevStart = DefaultLoadingManager.onStart;
const prevProgress = DefaultLoadingManager.onProgress;
DefaultLoadingManager.onStart = (url, loaded, total) => {
  assets.total = Math.max(assets.total, total);
  assets.loaded = loaded;
  prevStart?.(url, loaded, total);
};
DefaultLoadingManager.onProgress = (url, loaded, total) => {
  assets.total = Math.max(assets.total, total);
  assets.loaded = loaded;
  prevProgress?.(url, loaded, total);
};

/** Asset share of the progress since the loading screen began (1 when nothing is pending). */
export function assetFraction(): number {
  return assets.total > 0 ? Math.min(1, assets.loaded / assets.total) : 1;
}

export function beginRaceLoading(): void {
  if (useLoading.getState().phase !== 'off') return;
  assets.total = 0;
  assets.loaded = 0;
  useLoading.setState((s) => ({ phase: 'in', t0: performance.now(), progress: 0, sceneReady: false, art: s.art + 1 }));
}

export function endRaceLoading(): void {
  useLoading.setState({ phase: 'off', progress: 0, sceneReady: false });
  raceHold.on = false;
}
