/**
 * The finish self-check: the race's input log must replay to the same final
 * hash. It runs once per race, in a worker (replayWorker.ts), so the frame
 * that shows the results never pays for it. Offline the scene asks for it
 * when the sim declares the race finished; online the net store asks for it
 * when the server's results arrive (the scene skips its own then).
 *
 * Without workers (or if the worker fails to start) the same function runs on
 * the main thread in an idle callback, as before.
 */
import { replay } from './sim';
import type { InputEvent, RaceConfig } from './sim';

export type ReplayJob =
  | { kind: 'local'; config: RaceConfig; inputs: readonly InputEvent[] }
  | { kind: 'net'; config: RaceConfig; bots: readonly number[]; humans: readonly InputEvent[]; wantLog?: boolean };

export interface ReplayReply {
  id: number;
  hash: string;
  /** Networked: the expanded log (humans + bots) the sim's own replay reproduces. */
  log?: InputEvent[] | undefined;
  /** Time the replay took in the worker (ms). */
  ms?: number | undefined;
  error?: string;
}

export interface ReplayResult { hash: string; log?: InputEvent[] | undefined; ms?: number | undefined; where: 'worker' | 'main' }

let worker: Worker | null = null;
let failed = false;
let seq = 0;
const waiting = new Map<number, { job: ReplayJob; resolve: (r: ReplayResult) => void }>();

function getWorker(): Worker | null {
  if (worker || failed) return worker;
  if (typeof Worker === 'undefined') { failed = true; return null; }
  try {
    worker = new Worker(new URL('./replayWorker.ts', import.meta.url), { type: 'module', name: 'replay-check' });
    worker.onmessage = (e: MessageEvent<ReplayReply>) => {
      const w = waiting.get(e.data.id);
      if (!w) return;
      waiting.delete(e.data.id);
      if (e.data.error) {
        console.warn('[seal-race] replay worker', e.data.error);
        void onMain(w.job).then(w.resolve);
        return;
      }
      w.resolve({ hash: e.data.hash, log: e.data.log, ms: e.data.ms, where: 'worker' });
    };
    worker.onerror = (e) => {
      // a worker that cannot load: finish what is waiting on the main thread, and stay there
      console.warn('[seal-race] replay worker failed', e.message);
      e.preventDefault?.();
      failed = true;
      worker?.terminate();
      worker = null;
      const jobs = [...waiting.values()];
      waiting.clear();
      for (const w of jobs) void onMain(w.job).then(w.resolve);
    };
  } catch {
    failed = true;
    worker = null;
  }
  return worker;
}

/** Fallback: the same replay on the main thread, in an idle moment. */
function onMain(job: ReplayJob): Promise<ReplayResult> {
  return new Promise((resolve) => {
    const run = () => {
      const t0 = performance.now();
      if (job.kind === 'net') {
        void import('@kasseal/seal-race-net').then(({ replayNet }) => {
          const re = replayNet(job.config, job.bots, job.humans);
          resolve({ hash: re.hash, log: job.wantLog ? re.log : undefined, ms: performance.now() - t0, where: 'main' });
        });
      } else {
        const re = replay(job.config, job.inputs);
        resolve({ hash: re.hash, ms: performance.now() - t0, where: 'main' });
      }
    };
    const idle = (globalThis as { requestIdleCallback?: (fn: () => void, o?: { timeout: number }) => void }).requestIdleCallback;
    if (idle) idle(run, { timeout: 1500 });
    else setTimeout(run, 0);
  });
}

/** Replays a finished race off the main thread; resolves with its final hash. */
export function replayCheck(job: ReplayJob): Promise<ReplayResult> {
  const w = getWorker();
  if (!w) return onMain(job);
  const id = ++seq;
  return new Promise((resolve) => {
    waiting.set(id, { job, resolve });
    try {
      w.postMessage({ id, job });
    } catch (err) {
      // not cloneable (should not happen: the config and log are plain data)
      waiting.delete(id);
      console.warn('[seal-race] replay worker post', err);
      void onMain(job).then(resolve);
    }
  });
}

/** Starts the worker ahead of the finish (its module loads while the race runs). */
export function warmReplayCheck(): void {
  getWorker();
}
