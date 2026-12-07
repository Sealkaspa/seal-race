/**
 * Small fields (the host picks how many bots, so a private race can have 1..10 seals):
 * 1v1, 1 + 3 bots, 2 humans + 2 bots on both tracks. Every race ends with every seat ranked, the start
 * grid is valid, catch-up / storm only help the back half, and a replay of the log gives the same hash.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  botInputs, createRace, sealMainS, expertInputs, glacierRun, hashState, iceCanyon, replay, step,
  type InputEvent, type RaceConfig, type RaceState, type TrackDef,
} from '../src/index.ts';

function run(config: RaceConfig, humans: readonly number[]) {
  const st = createRace(config);
  const log: InputEvent[] = [];
  let catchupFront = 0;
  while (st.phase !== 'finished') {
    const inp: InputEvent[] = [];
    for (let s = 0; s < config.seats; s++) inp.push(...(humans.includes(s) ? expertInputs(st, s) : botInputs(st, s)));
    for (const i of inp) log.push(i);
    // catch-up is decided from the start-of-tick positions: the leader then never gets it
    const lead = leader(st);
    step(st, inp);
    if (lead >= 0 && st.seals[lead]!.catchup > 0) catchupFront++;
  }
  return { st, log, catchupFront };
}

/** The race leader by main-track distance (ties: the lower seat), as the sim ranks; -1 once anyone finished. */
function leader(st: RaceState): number {
  if (st.seals.some((x) => x.finishTick >= 0)) return -1;
  let best = -1, bestS = -1;
  for (const x of st.seals) {
    const m = sealMainS(st.config.track, x);
    if (m > bestS) { bestS = m; best = x.seat; }
  }
  return best;
}

const cases: { name: string; seats: number; humans: number[] }[] = [
  { name: '1v1 (one human, one bot)', seats: 2, humans: [0] },
  { name: '1 + 3 bots', seats: 4, humans: [0] },
  { name: '2 humans + 2 bots', seats: 4, humans: [0, 1] },
  { name: 'solo (no bots)', seats: 1, humans: [0] },
];

for (const track of [glacierRun, iceCanyon] as TrackDef[]) {
  for (const c of cases) {
    test(`${track.id}: ${c.name} runs to the end and replays to the same hash`, () => {
      const config: RaceConfig = { track, seats: c.seats, seed: 4242 + c.seats, humans: c.humans };
      const st0 = createRace(config);
      assert.equal(st0.seals.length, c.seats);
      // the start grid: every seal on its own pod
      const pods = new Set(st0.seals.map((x) => `${x.s}:${x.lane}`));
      assert.equal(pods.size, c.seats);
      const { st, log, catchupFront } = run(config, c.humans);
      assert.equal(st.phase, 'finished');
      assert.equal(st.order.length, c.seats, 'every seat is ranked (finishers, then DNF)');
      assert.deepEqual([...st.order].sort((a, b) => a - b), Array.from({ length: c.seats }, (_, i) => i));
      assert.ok(st.seals.some((x) => x.finishTick >= 0), 'someone finishes');
      assert.equal(catchupFront, 0, 'the leader never gets catch-up');
      const re = replay(config, log);
      assert.equal(re.hash, hashState(st), 'replay hash');
    });
  }
}
