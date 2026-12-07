/**
 * The share card renderer's thread (render.ts): resvg takes a few hundred ms a card, which must never stall the race
 * loop on the main thread. One job at a time: { id, job } in, { id, png } or { id, error } out.
 */
import { parentPort } from 'node:worker_threads';
import { fitCardSvg, raceCardSvg, renderPng } from './cards.ts';
import type { CardJob } from './render.ts';

parentPort?.on('message', (m: { id: number; job: CardJob }) => {
  const svg = m.job.kind === 'race' ? raceCardSvg(m.job.input) : fitCardSvg(m.job.input);
  renderPng(svg).then(
    (png) => parentPort!.postMessage({ id: m.id, png }),
    (e: unknown) => parentPort!.postMessage({ id: m.id, error: String((e as Error)?.message ?? e) }),
  );
});
