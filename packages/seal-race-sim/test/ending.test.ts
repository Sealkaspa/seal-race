/**
 * Race ending: the finish window after the first human,
 * DNF ranking, AFK -> auto-driven by the standard bot, control back on any key.
 * Only with RaceConfig.humans; without it the old rule holds (other tests).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_TICKS, RULES, botInputs, cloneRace, createRace, expertInputs, glacierRun, hashState, iceCanyon, raceSnapshot,
  replay, restoreRace, sealMainS, step,
  type InputEvent, type RaceConfig, type RaceEvent, type RaceState, type TrackDef,
} from '../src/index.ts';

type Driver = (st: RaceState, seat: number) => InputEvent[];
const silent: Driver = () => [];
/** Presses a key that changes nothing (Seal Train off with no train) every `every` ticks: never AFK, never faster. */
const fidget = (every: number): Driver => (st, seat) => (st.tick % every === 0 ? [{ tick: st.tick, seat, action: 'train-off' }] : []);

/** Run a race; human seats use their drivers, the rest are bots. Returns the state, the log and every event. */
function run(config: RaceConfig, drivers: Record<number, Driver>, until?: (st: RaceState) => boolean) {
  const st = createRace(config);
  const log: InputEvent[] = [];
  const events: RaceEvent[] = [];
  while (st.phase !== 'finished' && !(until?.(st))) {
    const inp: InputEvent[] = [];
    for (let s = 0; s < config.seats; s++) {
      const d = drivers[s];
      if (d) inp.push(...d(st, s));
      else inp.push(...botInputs(st, s));
    }
    for (const i of inp) log.push(i);
    step(st, inp);
    for (const e of st.events) events.push(e);
  }
  return { st, log, events };
}

const raceTicks = (s: number) => COUNTDOWN_TICKS + s;

function checkEnding(st: RaceState): void {
  assert.equal(st.phase, 'finished');
  assert.equal(st.order.length, st.seals.length, 'every seat is ranked');
  assert.deepEqual([...st.order].sort((a, b) => a - b), st.seals.map((x) => x.seat), 'each seat once');
  const fin = st.order.filter((s) => st.seals[s]!.finishTick >= 0);
  const dnf = st.order.filter((s) => st.seals[s]!.finishTick < 0);
  assert.deepEqual(st.order, [...fin, ...dnf], 'finishers first, then DNF');
  for (const s of dnf) assert.equal(st.seals[s]!.dnf, true);
  for (const s of fin) assert.equal(st.seals[s]!.dnf, false);
  for (let i = 1; i < fin.length; i++) assert.ok(st.seals[fin[i]!]!.finishTick >= st.seals[fin[i - 1]!]!.finishTick, 'finish order by time');
  const d = (s: number) => sealMainS(st.config.track, st.seals[s]!);
  for (let i = 1; i < dnf.length; i++) {
    const a = dnf[i - 1]!, b = dnf[i]!;
    assert.ok(d(a) > d(b) || (d(a) === d(b) && a < b), 'DNF by distance, then seat');
  }
  const allIn = dnf.length === 0;
  const windowEnd = st.firstHumanFinish >= 0 ? st.firstHumanFinish + RULES.FINISH_WINDOW_TICKS : Infinity;
  const capEnd = COUNTDOWN_TICKS + RULES.HARD_CAP_TICKS;
  assert.ok(allIn || st.tick === Math.min(windowEnd, capEnd), `ended at ${st.tick}: window ${windowEnd}, cap ${capEnd}`);
  assert.ok(st.tick <= Math.min(windowEnd, capEnd));
}

for (const track of [glacierRun, iceCanyon] as TrackDef[]) {
  test(`${track.id}: the race ends ${RULES.FINISH_WINDOW_TICKS / 60} s after the first human; the slow ones are DNF`, () => {
    let dnfs = 0;
    let windowEnds = 0;
    for (const seed of [1, 2, 3, 4]) {
      // seat 0 races well; seat 1 is a person who barely steers (slower than every bot)
      const cfg: RaceConfig = { track, seats: 10, seed, humans: [0, 1] };
      const { st } = run(cfg, { 0: (s, seat) => expertInputs(s, seat), 1: fidget(300) });
      checkEnding(st);
      assert.ok(st.firstHumanFinish >= 0, 'a human finished');
      const firstHuman = Math.min(...[0, 1].map((s) => st.seals[s]!.finishTick).filter((t) => t >= 0));
      assert.equal(st.firstHumanFinish, firstHuman);
      if (st.seals.some((x) => x.dnf)) { dnfs++; windowEnds++; }
      // the end follows the window, never the slowest seal
      // (SIM: the expert in a full field now finishes in about 78-88 s with snowballs,
      // knocks and the train limits, so the window ends by about 118 s; was 115 s)
      assert.ok(st.tick - COUNTDOWN_TICKS < 120 * 60, `ended at ${(st.tick - COUNTDOWN_TICKS) / 60} s`);
    }
    assert.ok(dnfs > 0 && windowEnds > 0, 'the barely-steering seat runs out of time in some seed');
  });
}

test('without humans the old rule holds: everyone finishes, nobody is AFK', () => {
  const { st, events } = run({ track: glacierRun, seats: 10, seed: 5 }, { 0: silent });
  assert.ok(st.seals.every((x) => x.finishTick >= 0 && !x.dnf && x.idleTicks === 0 && x.autoTicks === 0));
  assert.equal(st.firstHumanFinish, -1);
  assert.equal(events.filter((e) => e.type === 'afk').length, 0);
});

test('AFK: silent for 15 s -> flagged; 5 s more -> auto-driven by the bot; it reaches the line much sooner', () => {
  const seed = 2;
  const { st, events } = run({ track: glacierRun, seats: 10, seed, humans: [0] }, { 0: silent });
  const afk = events.filter((e): e is Extract<RaceEvent, { type: 'afk' }> => e.type === 'afk' && e.seat === 0);
  assert.deepEqual(afk.map((e) => e.state), ['idle', 'auto']);
  // racing tick numbering: the first racing step is at tick COUNTDOWN_TICKS, idle counts from 1 there
  assert.equal(afk[0]!.tick, raceTicks(RULES.AFK_IDLE_TICKS - 1));
  assert.equal(afk[1]!.tick, raceTicks(RULES.AFK_IDLE_TICKS + RULES.AFK_GRACE_TICKS - 1));
  const me = st.seals[0]!;
  assert.ok(me.finishTick >= 0, 'auto-driven to the line');
  assert.ok(me.autoTicks > 0);
  // the same seed with no AFK rule (no humans): the silent seal only slides
  const legacy = run({ track: glacierRun, seats: 10, seed }, { 0: silent }).st.seals[0]!;
  assert.ok(me.finishTick < legacy.finishTick - 8 * 60, `auto ${me.finishTick} vs idle ${legacy.finishTick}`);
  // bots are never AFK
  assert.ok(st.seals.slice(1).every((x) => x.idleTicks === 0 && x.autoTicks === 0 && !x.afk));
});

test('any key hands control back at once; the idle clock restarts', () => {
  const backAt = raceTicks(RULES.AFK_IDLE_TICKS + RULES.AFK_GRACE_TICKS + 120);
  const driver: Driver = (st, seat) => (st.tick === backAt ? [{ tick: st.tick, seat, action: 'left' }] : []);
  const { events, st } = run({ track: glacierRun, seats: 10, seed: 3, humans: [0] }, { 0: driver }, (s) => s.tick > backAt + 1);
  const afk = events.filter((e): e is Extract<RaceEvent, { type: 'afk' }> => e.type === 'afk');
  assert.deepEqual(afk.map((e) => [e.state, e.tick]), [
    ['idle', raceTicks(RULES.AFK_IDLE_TICKS - 1)],
    ['auto', raceTicks(RULES.AFK_IDLE_TICKS + RULES.AFK_GRACE_TICKS - 1)],
    ['back', backAt],
  ]);
  const me = st.seals[0]!;
  assert.equal(me.auto, false);
  assert.equal(me.afk, false);
  assert.ok(me.idleTicks <= 1);
  assert.equal(me.autoTicks, 120, 'auto-driven for exactly the ticks in between');
});

test('determinism: replay, hash, clone and snapshot cover the ending rules', () => {
  const cfg: RaceConfig = { track: iceCanyon, seats: 10, seed: 7, humans: [0, 3] };
  const drivers = { 0: silent, 3: fidget(400) };
  const { st, log } = run(cfg, drivers);
  checkEnding(st);
  assert.equal(replay(cfg, log).hash, hashState(st), 'replay of the logged inputs (auto inputs are made by the sim)');
  // mid-race while seat 0 is auto-driven: clone / JSON snapshot carry on identically
  const mid = run(cfg, drivers, (s) => s.tick === raceTicks(RULES.AFK_IDLE_TICKS + RULES.AFK_GRACE_TICKS + 600)).st;
  assert.equal(mid.seals[0]!.auto, true);
  const a = cloneRace(mid);
  const b = restoreRace(cfg, JSON.parse(JSON.stringify(raceSnapshot(mid))));
  assert.equal(hashState(a), hashState(mid));
  assert.equal(hashState(b), hashState(mid));
  for (const x of [mid, a, b]) {
    while (x.phase !== 'finished') {
      const inp: InputEvent[] = [];
      for (let s = 0; s < 10; s++) inp.push(...(s === 0 ? [] : s === 3 ? fidget(400)(x, 3) : botInputs(x, s)));
      step(x, inp);
    }
  }
  assert.equal(hashState(a), hashState(mid));
  assert.equal(hashState(b), hashState(mid));
  assert.equal(hashState(mid), hashState(st));
  // every new field is in the hash
  const h0 = hashState(st);
  for (const mutate of [
    (x: RaceState) => { x.seals[0]!.idleTicks += 1; },
    (x: RaceState) => { x.seals[0]!.afk = !x.seals[0]!.afk; },
    (x: RaceState) => { x.seals[0]!.auto = !x.seals[0]!.auto; },
    (x: RaceState) => { x.seals[0]!.autoTicks += 1; },
    (x: RaceState) => { x.seals[0]!.dnf = !x.seals[0]!.dnf; },
    (x: RaceState) => { x.firstHumanFinish += 1; },
  ]) {
    const c = cloneRace(st);
    mutate(c);
    assert.notEqual(hashState(c), h0);
  }
});

test('a snapshot from before the ending rules restores with defaults', () => {
  const st = createRace({ track: glacierRun, seats: 4, seed: 1, humans: [0] });
  const snap = JSON.parse(JSON.stringify(raceSnapshot(st)));
  delete snap.firstHumanFinish;
  for (const x of snap.seals) { delete x.idleTicks; delete x.afk; delete x.auto; delete x.autoTicks; delete x.dnf; }
  const r = restoreRace(st.config, snap);
  assert.equal(hashState(r), hashState(st));
});

test('humans must be seats of the race', () => {
  assert.throws(() => createRace({ track: glacierRun, seats: 4, seed: 1, humans: [4] }), RangeError);
  assert.throws(() => createRace({ track: glacierRun, seats: 4, seed: 1, humans: [-1] }), RangeError);
});
