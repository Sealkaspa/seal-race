/**
 * Main-thread side of the chunk worker (terrain/worker.ts): posts terrain
 * batch jobs and resolves with the built arrays. One worker for the page; it
 * keeps the current track's path. If the worker cannot start or a job fails,
 * the promise rejects and the streamer builds that batch on the main thread
 * (the same function, so the same geometry).
 */
import type { TrackPath } from '../trackPath';
import type { BatchJob, BuntingBatch, BuntingJob, TerrainBatch } from './batch';
import type { ChunkWorkerMsg, ChunkWorkerReply } from './worker';

let worker: Worker | null = null;
let failed = false;
let seq = 0;
const waiting = new Map<number, { resolve: (b: TerrainBatch | BuntingBatch) => void; reject: (e: Error) => void }>();
const sent = new WeakSet<TrackPath>();
/** Worker build times, ms (debug stats: `window.__sealChunks`). */
export const workerStats = { jobs: 0, ms: 0, maxMs: 0, fails: 0 };

function getWorker(): Worker | null {
  if (worker || failed) return worker;
  if (typeof Worker === 'undefined') { failed = true; return null; }
  try {
    worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'track-chunks' });
    worker.onmessage = (e: MessageEvent<ChunkWorkerReply>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if (e.data.batch) {
        workerStats.jobs++;
        workerStats.ms += e.data.ms ?? 0;
        workerStats.maxMs = Math.max(workerStats.maxMs, e.data.ms ?? 0);
        w.resolve(e.data.batch);
      } else {
        workerStats.fails++;
        w.reject(new Error(e.data.error ?? 'chunk worker'));
      }
    };
    worker.onerror = (e) => {
      // a worker that cannot load: everything waiting (and every later batch) builds on the main thread
      console.warn('[seal-race] chunk worker failed', e.message);
      e.preventDefault?.();
      failed = true;
      worker?.terminate();
      worker = null;
      const all = [...waiting.values()];
      waiting.clear();
      for (const w of all) w.reject(new Error('chunk worker failed'));
    };
  } catch {
    failed = true;
    worker = null;
  }
  return worker;
}

/** Build a terrain batch (or a prop chunk's bunting) in the worker. Rejects when there is no worker (build it on the main thread then). */
export function workerBatch(path: TrackPath, job: BatchJob): Promise<TerrainBatch>;
export function workerBatch(path: TrackPath, job: BuntingJob): Promise<BuntingBatch>;
export function workerBatch(path: TrackPath, job: BatchJob | BuntingJob): Promise<TerrainBatch | BuntingBatch> {
  const w = getWorker();
  const src = path.source;
  if (!w || !src) return Promise.reject(new Error('no chunk worker'));
  const key = src.track.id;
  try {
    if (!sent.has(path)) {
      w.postMessage({ kind: 'init', key, track: src.track, data: src.data } satisfies ChunkWorkerMsg);
      sent.add(path);
    }
    const id = ++seq;
    return new Promise((resolve, reject) => {
      waiting.set(id, { resolve, reject });
      w.postMessage({ kind: 'build', id, key, job } satisfies ChunkWorkerMsg);
    });
  } catch (err) {
    // not cloneable (should not happen: the track data is plain JSON): stay on the main thread
    failed = true;
    return Promise.reject(err instanceof Error ? err : new Error(String(err)));
  }
}
