/**
 * The chunk worker: builds streamed terrain batches off the
 * main thread. A batch at 4–6× CPU took 22–89 ms on the main thread (Ice
 * Canyon's fluted walls most of it); here it costs the frame nothing, and the
 * main thread only wraps the returned arrays in BufferGeometry.
 *
 * It rebuilds the track path from the same sim track definition and render
 * data the page uses (buildTrackPath is pure), so the geometry is the same as
 * a main-thread build, bit for bit.
 */
import { buildTrackPath } from '../trackPath';
import type { TrackData, TrackPath } from '../trackPath';
import type { TrackDef } from '../../game/sim';
import { batchBuffers, buildBuntingBatch, buildTerrainBatch } from './batch';
import type { BatchJob, BuntingBatch, BuntingJob, TerrainBatch } from './batch';

export type ChunkWorkerMsg =
  | { kind: 'init'; key: string; track: TrackDef; data: TrackData }
  | { kind: 'build'; id: number; key: string; job: BatchJob | BuntingJob };

export type ChunkWorkerReply = { id: number; batch?: TerrainBatch | BuntingBatch; ms?: number; error?: string };

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ChunkWorkerMsg>) => void) | null;
  postMessage(msg: ChunkWorkerReply, transfer?: Transferable[]): void;
};

let current: { key: string; path: TrackPath } | null = null;
const defs = new Map<string, { track: TrackDef; data: TrackData }>();

function pathOf(key: string): TrackPath {
  if (current?.key === key) return current.path;
  const d = defs.get(key);
  if (!d) throw new Error(`chunk worker: no track ${key}`);
  current = { key, path: buildTrackPath(d.track, d.data) };
  return current.path;
}

scope.onmessage = (e) => {
  const m = e.data;
  if (m.kind === 'init') {
    defs.set(m.key, { track: m.track, data: m.data });
    if (current?.key === m.key) current = null;
    return;
  }
  try {
    const t0 = performance.now();
    const batch = m.job.style === 'bunting' ? buildBuntingBatch(m.job) : buildTerrainBatch(pathOf(m.key), m.job);
    scope.postMessage({ id: m.id, batch, ms: performance.now() - t0 }, batchBuffers(batch));
  } catch (err) {
    scope.postMessage({ id: m.id, error: String((err as Error)?.message ?? err) });
  }
};
