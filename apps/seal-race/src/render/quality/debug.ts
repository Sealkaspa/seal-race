/**
 * Test and debug hooks for Auto quality, merged into `window.__quality` (look/quality.ts makes it):
 *  - `__quality.state()`: setting, tier, source, cap, refresh, prior, cache, log, and the runtime
 *    controller (rung, scale, windows) once a race has loaded;
 *  - `__quality.freeze(on)`, `__quality.rung(n)`: hold the controller / set its rung;
 *  - `__quality.frames()`: rendered frame intervals since the last call (ms), plus raw vsync intervals;
 *  - `__quality.set(setting)`, `__quality.frameRate(f)`: the settings, as the menu sets them.
 */
import { autoDebug, setAdjustRes, setFrameRate, setQualitySetting } from './auto';
import type { FrameRateSetting, QualitySetting } from './auto';
import { pacingDebug } from '../pacing';

type Gov = { governorDebug(): Record<string, unknown>; governorFreeze(on: boolean): void; governorRung(n: number): void; governorForceScale(s: number): void };
let gov: Gov | null = null;
/** The race chunk registers the controller here (look/governor.tsx is loaded with the race). */
export function registerGovernorDebug(g: Gov): void {
  gov = g;
}

if (typeof window !== 'undefined') {
  const w = window as unknown as { __quality?: Record<string, unknown> };
  w.__quality = Object.assign(w.__quality ?? {}, {
    state: () => ({ ...autoDebug(), governor: gov?.governorDebug() ?? null }),
    freeze: (on: boolean) => gov?.governorFreeze(on),
    rung: (n: number) => gov?.governorRung(n),
    forceScale: (s: number) => gov?.governorForceScale(s),
    frames: () => pacingDebug(),
    set: (s: QualitySetting) => setQualitySetting(s),
    frameRate: (f: FrameRateSetting) => setFrameRate(f),
    adjust: (on: boolean) => setAdjustRes(on),
  });
}
