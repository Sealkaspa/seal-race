/** Track registry: every built-in track by id, so the app can pick one. */
import type { TrackDef, TrackId } from '../types.ts';
import { glacierRun } from './glacier-run.ts';
import { iceCanyon } from './ice-canyon.ts';

export const tracks: Readonly<Record<TrackId, TrackDef>> = {
  'glacier-run': glacierRun,
  'ice-canyon': iceCanyon,
};
