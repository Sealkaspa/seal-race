/**
 * Final sprint DAG storm: what the HUD shows, set by the renderer
 * (render/StormFx.tsx) from the sim's 'storm' and 'storm-charge' events. Changes only
 * when the storm starts, ends or the player gets the charge (never per frame).
 */
import { create } from 'zustand';

/** The player's part in the storm: got the storm charge, was due one but full, or in the front half. */
export type StormRole = 'receiver' | 'full' | 'front' | 'none';

interface StormUi {
  /** The storm runs (from its start until STORM_TICKS later or the player finishes). */
  active: boolean;
  /** Sim tick the storm started, or -1. */
  tick: number;
  role: StormRole;
  /** performance.now() when the storm started (banner pulse) and when the player's charge landed (gold flash). */
  startedAt: number;
  gainAt: number;
}

export const useStorm = create<StormUi>(() => ({ active: false, tick: -1, role: 'none', startedAt: 0, gainAt: 0 }));

export function resetStorm(): void {
  useStorm.setState({ active: false, tick: -1, role: 'none', startedAt: 0, gainAt: 0 });
}
