/**
 * Build/rules fingerprint: two builds that would play a race differently get
 * different fingerprints, so a client and a server on different sim versions
 * refuse each other at join instead of failing mid-race (a snapshot that does
 * not fit, hashes that never match).
 *
 * It covers the protocol version, the sim's RULES and constants, every track
 * definition, and the final state hash of a short fixed bot race on each track
 * (which also catches physics or bot changes that leave RULES alone). Computed
 * once, on first use (~20 ms).
 */
import { COUNTDOWN_TICKS, RULES, SEATS, TICK_HZ, botInputs, createRace, hashState, step, tracks } from '@kasseal/seal-race-sim';
import type { InputEvent, TrackId } from '@kasseal/seal-race-sim';
import { PROTOCOL_VERSION } from './protocol.ts';

/** FNV-1a 32 over a string's UTF-16 code units, as 8 hex digits. */
function fnv(text: string, h = 0x811c9dc5): number {
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}

/** Ticks of the reference race per track (3 s countdown + 7 s of racing with every seat a bot). */
const REFERENCE_TICKS = COUNTDOWN_TICKS + 7 * TICK_HZ;

function referenceRace(id: TrackId): string {
  const st = createRace({ track: tracks[id], seats: SEATS, seed: 20261201, humans: [0] });
  while (st.tick < REFERENCE_TICKS && st.phase !== 'finished') {
    const inp: InputEvent[] = [];
    for (let s = 1; s < SEATS; s++) inp.push(...botInputs(st, s));
    step(st, inp);
  }
  return hashState(st);
}

let cached: string | null = null;

/** This build's fingerprint (8 hex digits). */
export function simFingerprint(): string {
  if (cached !== null) return cached;
  let h = fnv(`v${PROTOCOL_VERSION}|seats${SEATS}|hz${TICK_HZ}|cd${COUNTDOWN_TICKS}`);
  h = fnv(JSON.stringify(RULES), h);
  for (const id of Object.keys(tracks).sort() as TrackId[]) {
    h = fnv(JSON.stringify(tracks[id]), h);
    h = fnv(referenceRace(id), h);
  }
  cached = h.toString(16).padStart(8, '0');
  return cached;
}
