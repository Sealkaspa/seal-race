/**
 * "How far inside a tunnel is the player" (0..1), for the tunnel wind sound.
 *
 * Derived from the track data, no render state needed:
 *  - Glacier Run: the sim's 'tunnel' section(s), on the player's main-track
 *    distance (`sealMainS`), easing in from 2 m before the mouth to 4 m inside.
 *  - Ice Canyon: the cave roofs in `tracks/ice-canyon.json` (`canyon.roofs`:
 *    the icicle chamber over 'obstacles' and the finish cavern), plus the
 *    underwater dive tubes and the waterfall shortcut passage (the driver's
 *    eased `frameShared.underwater` / `.shortcut`).
 *  - PROPS' `tunnelSignal` (props/Tunnels.tsx, written every frame by the
 *    drawn tunnels) when it is set; the larger of the two wins, so the bed
 *    starts a little before the mouth and follows the real tunnel geometry.
 */
import { sealMainS } from '../game/sim';
import type { RaceRunner } from '../game/loop';
import { PLAYER_SEAT } from '../game/loop';
import { frameShared, tunnelSignal } from '../render/shared';
import canyonData from '../tracks/ice-canyon.json';

interface Range { a: number; b: number }
const cache = new Map<string, Range[]>();

interface Roof { section: string; from?: number; to?: number }

function rangesOf(runner: RaceRunner): Range[] {
  const track = runner.config.track;
  const hit = cache.get(track.id);
  if (hit) return hit;
  const starts: number[] = [];
  let acc = 0;
  for (const sec of track.sections) { starts.push(acc); acc += sec.length; }
  const out: Range[] = [];
  track.sections.forEach((sec, i) => { if (sec.kind === 'tunnel') out.push({ a: starts[i]!, b: starts[i]! + sec.length }); });
  if (track.id === 'ice-canyon') {
    const roofs = ((canyonData as { canyon?: { roofs?: Roof[] } }).canyon?.roofs ?? []);
    for (const r of roofs) {
      const i = track.sections.findIndex((s) => s.kind === r.section);
      if (i < 0) continue;
      const len = track.sections[i]!.length;
      const m = (v: number) => (v < 0 ? len + v * 1000 : v * 1000);
      out.push({ a: starts[i]! + (r.from !== undefined ? m(r.from) : 0), b: starts[i]! + (r.to !== undefined ? m(r.to) : len) });
    }
  }
  cache.set(track.id, out);
  return out;
}

/** Ramp in mm: full 4 m inside a mouth, starting 2 m before it. */
const BEFORE = 2000;
const RAMP = 6000;

export function tunnelAmount(runner: RaceRunner): number {
  const me = runner.state.seals[PLAYER_SEAT];
  if (!me) return 0;
  let amount = 0;
  if (me.route === 0) {
    const s = sealMainS(runner.config.track, me);
    for (const r of rangesOf(runner)) {
      const k = (Math.min(s - r.a, r.b - s) + BEFORE) / RAMP;
      if (k > amount) amount = Math.min(1, k);
    }
  }
  return Math.max(amount, tunnelSignal.amount, frameShared.underwater, frameShared.shortcut * 0.8);
}
