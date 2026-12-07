/**
 * Backdrop: everything beyond the track and the weather around the player.
 *
 *  - sky/SkyDome: code sky (gradient, sun glow + crisp HDR disc, drifting
 *    clouds, slow aurora)
 *  - sky/BackdropRings: the painted backdrops on rings round the
 *    camera (Glacier far mountains + mid hills, Canyon far ice cliffs), with
 *    distant seals sliding on the mid hills
 *  - sky/MistBanks: drifting mist and fog banks between the rings
 *  - weather/Snowfall (two layers), weather/WindStreaks (at speed),
 *    weather/Birds
 *
 * Each track has its own preset (sky/presets.ts), picked from the `track` prop
 * (track id) or else the store's `track`. Lights and fog belong to the look
 * rig (look/Lighting.tsx); the sky only reads the fog.
 */
import { Suspense, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import type { TrackPath } from './trackPath';
import { useUi } from '../store';
import { skyTime, syncFog, trackExtent } from './sky/common';
import { SKY_PRESETS, skyTrackOf } from './sky/presets';
import { SkyDome } from './sky/SkyDome';
import { BackdropRings } from './sky/BackdropRings';
import { MistBanks } from './sky/MistBanks';
import { Snowfall } from './weather/Snowfall';
import { WindStreaks } from './weather/WindStreaks';
import { Birds } from './weather/Birds';

/**
 * Glacier sun: low, upper right of the main downhill. The look rig's
 * Glacier light follows its bearing. Re-exported straight from sky/presets so
 * the look rig (which this module's weather imports) can read it at load time.
 */
export { GLACIER_SUN as SUN_DIR } from './sky/presets';
export const FOG_COLOR = '#f2e6df';

export function Backdrop({ path, track }: { path: TrackPath; track?: string }) {
  const storeTrack = useUi((s) => s.track);
  const key = skyTrackOf(track ?? storeTrack);
  const preset = SKY_PRESETS[key];
  const ext = useMemo(() => trackExtent(path), [path]);

  useFrame(({ scene }, dt) => {
    skyTime.value += Math.min(dt, 0.1);
    syncFog(scene);
  });

  return (
    <group name={`backdrop-${key}`}>
      <SkyDome preset={preset} />
      {/* the backdrop pictures load on their own: the race never waits for them */}
      <Suspense fallback={null}>
        <BackdropRings preset={preset} ext={ext} />
      </Suspense>
      <MistBanks preset={preset} ext={ext} />
      <Birds path={path} ext={ext} amount={preset.birds} />
      <Snowfall preset={preset} />
      <WindStreaks tint={key === 'canyon' ? '#e6fbff' : '#ffffff'} />
    </group>
  );
}
