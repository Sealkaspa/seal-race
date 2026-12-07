/**
 * Sky and weather quality: a view of the quality profile (look/profile.ts), so the sky follows the
 * tier and the runtime ladder's instant overrides (snow, streak and bird counts) on its own.
 *
 * Cloud octaves and the aurora rays are compiled into the dome (a tier change re-renders it in the lobby);
 * the counts only re-render their layer.
 */
import { useSyncExternalStore } from 'react';
import { onProfile, profile } from '../look/quality';
import type { QualityProfile } from '../look/quality';

export type SkyTier = 'high' | 'medium' | 'low';

export interface SkyQuality {
  tier: SkyTier;
  /** Noise octaves for the cloud layer. */
  cloudOctaves: number;
  /** Aurora rays. */
  aurora: boolean;
  /** Flakes in the near and far snow layers. */
  snowNear: number;
  snowFar: number;
  windStreaks: number;
  birds: number;
  /** Mist bands drawn per track (in preset order). */
  mistBands: number;
}

function fromProfile(p: Readonly<QualityProfile>): SkyQuality {
  return {
    tier: p.tier === 'ultra' ? 'high' : p.tier,
    cloudOctaves: p.cloudOctaves, aurora: p.aurora, snowNear: p.snowNear, snowFar: p.snowFar,
    windStreaks: p.windStreaks, birds: p.birds, mistBands: p.mistBands,
  };
}

const KEYS = ['cloudOctaves', 'aurora', 'snowNear', 'snowFar', 'windStreaks', 'birds', 'mistBands'] as const;
let current: SkyQuality = fromProfile(profile());
const listeners = new Set<() => void>();

onProfile('sky', (p, changed) => {
  if (!changed.some((k) => k === 'tier' || (KEYS as readonly string[]).includes(k))) return;
  const next = fromProfile(p);
  if (KEYS.every((k) => next[k] === current[k]) && next.tier === current.tier) return;
  current = next;
  listeners.forEach((fn) => fn());
});

export function currentSkyQuality(): SkyQuality {
  return current;
}

export function useSkyQuality(): SkyQuality {
  return useSyncExternalStore(
    (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
    () => current,
  );
}
