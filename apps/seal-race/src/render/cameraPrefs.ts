/**
 * The player's camera settings, remembered in localStorage ('sealRace.camera'):
 *  - distance: Near / Default / Far chase framing (how far back and how high the chase camera rides);
 *  - motion: Full, or Reduced (no camera shake, no roll into bends, no start flyover or finish cuts).
 *    Reduced is the default when the system asks for reduced motion.
 * Presentation only: nothing here reaches the simulation.
 */
import { create } from 'zustand';

export type CameraDistance = 'near' | 'default' | 'far';
export type CameraMotion = 'full' | 'reduced';

export interface CameraPrefs {
  distance: CameraDistance;
  motion: CameraMotion;
}

const KEY = 'sealRace.camera';

const systemReduced = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;

function load(): CameraPrefs {
  const fallback: CameraPrefs = { distance: 'default', motion: systemReduced() ? 'reduced' : 'full' };
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(KEY) : null;
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<CameraPrefs>;
    return {
      distance: p.distance === 'near' || p.distance === 'far' ? p.distance : 'default',
      motion: p.motion === 'reduced' || p.motion === 'full' ? p.motion : fallback.motion,
    };
  } catch {
    return fallback;
  }
}

export const useCameraPrefs = create<CameraPrefs>(() => load());

export function setCameraPrefs(p: Partial<CameraPrefs>): void {
  useCameraPrefs.setState(p);
  try { localStorage.setItem(KEY, JSON.stringify(useCameraPrefs.getState())); } catch { /* private mode */ }
}

/** Chase framing per distance setting: scale of the distance back, of the height, and extra field of view (degrees). */
export const CAMERA_DISTANCE: Record<CameraDistance, { back: number; up: number; fov: number }> = {
  near: { back: 0.82, up: 0.85, fov: -2 },
  default: { back: 1, up: 1, fov: 0 },
  far: { back: 1.28, up: 1.22, fov: 2 },
};

/** True when the camera may move on its own (shake, roll, cinematic shots). */
export function cameraMotionFull(): boolean {
  return useCameraPrefs.getState().motion === 'full';
}
