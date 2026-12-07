/**
 * Draws share cards off the main thread: one worker (renderWorker.ts, or `og-worker.mjs` beside the server bundle),
 * started on the first card, jobs queued in order. The game server runs every race on its main thread at 60 Hz, so a
 * card (a few hundred ms in resvg) is never drawn there; only when no worker can start (it should not happen) does a
 * card fall back to drawing in-thread.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { fitCardSvg, raceCardSvg, renderPng } from './cards.ts';
import type { FitCardInput, RaceCardInput } from './cards.ts';

export type CardJob = { kind: 'race'; input: RaceCardInput } | { kind: 'fit'; input: FitCardInput };

/** A card that takes longer than this failed (the worker is restarted). */
const JOB_TIMEOUT_MS = 15_000;

function workerFile(): URL | null {
  for (const u of [new URL('./og-worker.mjs', import.meta.url), new URL('./renderWorker.ts', import.meta.url)]) {
    if (existsSync(fileURLToPath(u))) return u;
  }
  return null;
}

export class CardRenderer {
  #worker: Worker | null = null;
  #next = 1;
  readonly #jobs = new Map<number, { resolve: (b: Buffer) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  /** In-thread drawing (tests may ask for it; also the fallback). */
  readonly #inline: boolean;

  constructor(opts: { inline?: boolean } = {}) {
    this.#inline = opts.inline ?? false;
  }

  draw(job: CardJob): Promise<Buffer> {
    const w = this.#inline ? null : this.#start();
    if (!w) return renderPng(job.kind === 'race' ? raceCardSvg(job.input) : fitCardSvg(job.input));
    const id = this.#next++;
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#jobs.delete(id);
        reject(new Error('card render timed out'));
        this.#restart();
      }, JOB_TIMEOUT_MS);
      this.#jobs.set(id, { resolve, reject, timer });
      w.ref(); // held while a card is being drawn
      w.postMessage({ id, job });
    });
  }

  #start(): Worker | null {
    if (this.#worker) return this.#worker;
    const file = workerFile();
    if (!file) return null;
    try {
      const w = new Worker(file);
      w.on('message', (m: { id: number; png?: Uint8Array; error?: string }) => {
        const j = this.#jobs.get(m.id);
        if (!j) return;
        this.#jobs.delete(m.id);
        clearTimeout(j.timer);
        if (this.#jobs.size === 0) w.unref();
        if (m.png) j.resolve(Buffer.from(m.png.buffer, m.png.byteOffset, m.png.byteLength));
        else j.reject(new Error(m.error ?? 'card render failed'));
      });
      w.on('error', () => this.#restart());
      w.on('exit', () => { if (this.#worker === w) this.#worker = null; this.#failAll('card renderer stopped'); });
      w.unref(); // after the listeners (adding one refs it again): an idle renderer never keeps the process alive
      this.#worker = w;
      return w;
    } catch {
      return null;
    }
  }

  #failAll(why: string): void {
    for (const [id, j] of this.#jobs) {
      clearTimeout(j.timer);
      j.reject(new Error(why));
      this.#jobs.delete(id);
    }
  }

  #restart(): void {
    const w = this.#worker;
    this.#worker = null;
    this.#failAll('card renderer restarted');
    void w?.terminate();
  }

  close(): void {
    this.#restart();
  }
}
