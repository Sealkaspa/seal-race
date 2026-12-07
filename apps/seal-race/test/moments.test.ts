/** Race on Kaspa in the HUD: the moment line (merging, milestones, fastest) and the race gate across a mid-race reload. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAP_MS, kasShort, Moments, RECAP_MS, SHOW_MS } from '../src/chain/moments.ts';
import type { Moment } from '../src/chain/moments.ts';
import { raceGate, shouldRevive } from '../src/chain/raceGate.ts';
import type { RaceChain } from '../src/chain/state.ts';

const FEE = 233_100n; // 2,331 g at 100 sompi a gram
const land = (m: Moments, now: number, ms = 1300) => m.land({ kind: 'move', ms, fee: FEE, moves: 1 }, now);

/** One landing a second for `secs` seconds; what reached the screen. */
function run(m: Moments, secs: number, msOf: (i: number) => number = () => 1300): { at: number; m: Moment }[] {
  const shown: { at: number; m: Moment }[] = [];
  for (let t = 0; t < secs * 1000; t += 100) {
    if (t % 1000 === 0 && t > 0) land(m, t, msOf(t / 1000));
    const n = m.next(t);
    if (n) shown.push({ at: t, m: n });
  }
  return shown;
}

test('moments: the very first landing on this browser gets its own words; later races open with a plain tick', () => {
  const m = new Moments(true);
  m.reset(0);
  land(m, 1000, 1240);
  const first = m.next(1000)!;
  assert.equal(first.tone, 'first');
  assert.equal(first.text, 'Your first move is on Kaspa');
  assert.equal(first.sub, 'landed in 1.2 s');
  m.reset(60_000);
  land(m, 61_000, 1100);
  const next = m.next(61_000)!;
  assert.equal(next.tone, 'tick');
  assert.equal(next.text, 'On Kaspa · 1.1 s');
});

test('moments: at one landing a second, one message at a time, never more than one every ~3 s', () => {
  const m = new Moments(false);
  m.reset(0);
  const shown = run(m, 120);
  for (let i = 1; i < shown.length; i++) assert.ok(shown[i]!.at - shown[i - 1]!.at >= SHOW_MS + GAP_MS, 'one at a time, with a gap');
  // 120 landings: the first, 10, 50, 100 and a merged recap now and then (not 120 pops)
  assert.ok(shown.length <= 4 + Math.ceil(120_000 / RECAP_MS), `${shown.length} messages`);
  assert.deepEqual(shown.filter((s) => s.m.tone === 'milestone').map((s) => s.m.text), ['10 Kaspa transactions', '50 Kaspa transactions', '100 Kaspa transactions']);
  assert.equal(shown.find((s) => s.m.text === '100 Kaspa transactions')!.m.sub, `${kasShort(FEE * 100n)} KAS to miners`);
});

test('moments: the recap merges a burst and alternates moves and miners; only real counts', () => {
  const m = new Moments(false);
  m.reset(0);
  land(m, 100);
  assert.equal(m.next(100)!.tone, 'tick'); // the race's first
  for (let i = 0; i < 6; i++) land(m, 200 + i * 300, 1000 + i * 100);
  assert.equal(m.next(RECAP_MS - 1), null, 'not before the recap time');
  const recap = m.next(RECAP_MS + 100)!;
  assert.equal(recap.text, '6 moves landed on Kaspa');
  assert.equal(recap.sub, 'avg 1.3 s');
  land(m, RECAP_MS + 200);
  const miners = m.next(2 * RECAP_MS + 200)!;
  assert.equal(miners.tone, 'miners');
  assert.equal(miners.text, `+${kasShort(FEE)} KAS to miners`);
  assert.equal(m.next(3 * RECAP_MS + 300), null, 'nothing landed: nothing to say');
});

test('moments: a new fastest landing after a few, at most every 12 s; a milestone wins over it', () => {
  const m = new Moments(false);
  m.reset(0);
  const shown = run(m, 40, (i) => (i === 8 ? 900 : i === 9 ? 850 : i === 10 ? 700 : 1400));
  const fast = shown.filter((s) => s.m.tone === 'fastest');
  assert.equal(fast.length, 1);
  assert.equal(fast[0]!.m.text, '0.9 s · fastest yet');
  assert.ok(shown.some((s) => s.m.text === '10 Kaspa transactions'), 'the 10th (also the fastest) is shown as the milestone');
});

test('kasShort: what the records paid, short', () => {
  assert.equal(kasShort(233_100n), '0.0023');
  assert.equal(kasShort(23_310_000n), '0.233');
  assert.equal(kasShort(0n), '0');
});

// ------------------------------------------------------------------ the race gate and the mid-race reload

const offRace = (why: RaceChain['offWhy']): RaceChain => ({
  id: 2, moves: 0, tx: 0, landed: 0, msSum: 0, lastMs: null, fee: 0n, lastTxid: null, landedFee: 0n, bestMs: null, paused: false, delayed: false, ended: false, off: true, offWhy: why,
});

test('race gate: the server\'s chain id, its pause, another tab, the deposit', () => {
  const base = { serverRoute: true, chain: { paused: false }, depositReady: true, otherTab: false };
  assert.deepEqual(raceGate(base), { live: true });
  assert.deepEqual(raceGate({ ...base, chain: undefined }), { live: false, why: 'server' });
  assert.deepEqual(raceGate({ ...base, chain: { paused: true } }), { live: false, why: 'sit-out' });
  assert.deepEqual(raceGate({ ...base, otherTab: true }), { live: false, why: 'other-tab' });
  assert.deepEqual(raceGate({ ...base, depositReady: false }), { live: false, why: 'no-deposit' });
  assert.deepEqual(raceGate({ ...base, serverRoute: false, chain: undefined }), { live: true }, 'the in-page fake needs no server chain id');
});

test('reload mid-race: raceLoad before the deposit is back marks the race off; the deposit turns it back on', () => {
  // the server's raceLoad ~300 ms after the socket opens; /play/deposit has not answered yet
  const g = { serverRoute: true, chain: { paused: false }, depositReady: false, otherTab: false };
  const first = raceGate(g);
  assert.equal(first.live, false);
  const race = offRace(first.live ? undefined : first.why);
  assert.equal(race.offWhy, 'no-deposit');
  // the deposit is adopted: the server still records this seat, so the rest of the race goes on chain
  assert.equal(shouldRevive(race, { ...g, depositReady: true }), true);
  // not when the server paused the seat, another tab holds the deposit, the race ended, or the deposit cannot pay
  assert.equal(shouldRevive(race, { ...g, depositReady: true, chain: { paused: true } }), false);
  assert.equal(shouldRevive(race, { ...g, depositReady: true, otherTab: true }), false);
  assert.equal(shouldRevive({ ...race, ended: true }, { ...g, depositReady: true }), false);
  assert.equal(shouldRevive(race, g), false);
  // a seat the server sat out stays off even with a deposit
  assert.equal(shouldRevive(offRace('sit-out'), { ...g, depositReady: true }), false);
  assert.equal(shouldRevive(null, { ...g, depositReady: true }), false);
});
