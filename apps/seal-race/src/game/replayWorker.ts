/**
 * The finish replay check, in a worker: re-runs a whole race from its input
 * log and returns the final hash. A 90 s race is ~5,500–6,400 ticks, which
 * took 30–60 ms of main thread at the finish on a fast machine and up to
 * ~0.9 s on a slow one. The sim is pure TypeScript with no DOM, so the same
 * code runs here unchanged and the hash is the same, bit for bit.
 */
import { replay } from './sim';
import { replayNet } from '@kasseal/seal-race-net';
import type { ReplayJob, ReplayReply } from './replayCheck';

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<{ id: number; job: ReplayJob }>) => void) | null;
  postMessage(msg: ReplayReply): void;
};

scope.onmessage = (e) => {
  const { id, job } = e.data;
  try {
    const t0 = performance.now();
    if (job.kind === 'net') {
      const re = replayNet(job.config, job.bots, job.humans);
      scope.postMessage({ id, hash: re.hash, log: job.wantLog ? re.log : undefined, ms: performance.now() - t0 });
    } else {
      const re = replay(job.config, job.inputs);
      scope.postMessage({ id, hash: re.hash, ms: performance.now() - t0 });
    }
  } catch (err) {
    scope.postMessage({ id, hash: '', error: String(err) });
  }
};
