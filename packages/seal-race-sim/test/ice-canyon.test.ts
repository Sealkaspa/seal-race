/** Ice Canyon: layout, dive tunnels, the waterfall shortcut, times, determinism. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ACTION_ORDER,
  COUNTDOWN_TICKS,
  FP,
  LANES,
  RULES,
  SEATS,
  TICK_HZ,
  botInputs,
  createRace,
  expertInputs,
  glacierRun,
  hashState,
  iceCanyon,
  isObstacle,
  replay,
  routeItems,
  routeLaneRange,
  routeMainS,
  sealMainS,
  sealRoute,
  sealRaceSim,
  step,
  tracks,
  type InputEvent,
  type RaceState,
  type TrackBranch,
} from '../src/index.ts';
import { act, place, prng, racing, seal } from './helpers.ts';

const raceSeconds = (finishTick: number): number => (finishTick + 1 - COUNTDOWN_TICKS) / TICK_HZ;

function branch(kind: TrackBranch['kind'], n = 0): TrackBranch {
  const b = (iceCanyon.branches ?? []).filter((x) => x.kind === kind)[n];
  assert.ok(b, `${kind} ${n}`);
  return b;
}

function sectionRange(kind: string): { from: number; to: number } {
  let a = 0;
  for (const s of iceCanyon.sections) {
    if (s.kind === kind) return { from: a, to: a + s.length };
    a += s.length;
  }
  throw new Error(kind);
}

/** An Ice Canyon race past the countdown with every seal parked at the start, out of the way. */
function canyon(seats: number, seed = 7): RaceState {
  const st = racing(seats, seed, iceCanyon);
  for (const x of st.seals) place(st, x.seat, 1000, 0, 0);
  return st;
}

function solo(seed: number, opts: { dive?: boolean; shortcut?: boolean } = {}): { t: number; hits: number; events: string[] } {
  const st = createRace({ track: iceCanyon, seats: 1, seed });
  let hits = 0;
  const events: string[] = [];
  while (st.phase !== 'finished') {
    step(st, expertInputs(st, 0, opts));
    for (const e of st.events) {
      if (e.type === 'hit') hits++;
      if (e.type === 'dive' || e.type === 'surface') events.push(e.type);
      else if (e.type === 'shortcut') events.push(iceCanyon.branches?.[e.route - 1]?.kind === 'crack' ? 'crack' : 'shortcut');
    }
  }
  return { t: raceSeconds(seal(st, 0).finishTick), hits, events };
}

test('Ice Canyon: sections in the art order (90 s layout), six alternating switchbacks, lengths add up', () => {
  assert.deepEqual(
    iceCanyon.sections.map((s) => s.kind),
    [
      'start', 'canyon', 'canyon', 'canyon',
      'zigzag', 'zigzag', 'zigzag', 'zigzag', 'zigzag', 'zigzag',
      'obstacles', 'lake', 'waterfall', 'fish', 'fish', 'pillars', 'pillars', 'straight', 'finish',
    ],
  );
  assert.equal(iceCanyon.sections.filter((s) => s.kind === 'zigzag').length, 6);
  const zig = iceCanyon.sections.filter((s) => s.kind === 'zigzag');
  for (let i = 1; i < zig.length; i++) assert.ok((zig[i]?.turnDeg ?? 0) * (zig[i - 1]?.turnDeg ?? 0) < 0, 'alternating');
  for (const z of zig) assert.ok(Math.abs(z.turnDeg) >= 120, 'tight');
  assert.equal(iceCanyon.length, iceCanyon.sections.reduce((a, s) => a + s.length, 0));
  for (const s of iceCanyon.sections) {
    for (const v of [s.length, s.slope, s.turnDeg, s.bankDeg, s.drop, s.flatStart ?? 0, s.flatEnd ?? 0]) assert.ok(Number.isSafeInteger(v));
  }
  assert.equal(iceCanyon.spawnSlots.length, SEATS);
  assert.equal(new Set(iceCanyon.spawnSlots.map((p) => `${p.lane}:${p.s}`)).size, SEATS);
  assert.ok(iceCanyon.runout >= 30000, 'a slow-down run-out past the arch');
  assert.equal(tracks['glacier-run'], glacierRun);
  assert.equal(tracks['ice-canyon'], iceCanyon);
  assert.equal(sealRaceSim.tracks, tracks);
  assert.equal(sealRaceSim.iceCanyon, iceCanyon);
});

test('Ice Canyon branches: two dive holes on the lake, a narrow waterfall shortcut, all shorter than the main track', () => {
  const brs = iceCanyon.branches ?? [];
  brs.forEach((b, i) => {
    assert.equal(b.id, i + 1);
    assert.ok(b.toS > b.fromS && b.length > 0);
    assert.ok(b.length < b.toS - b.fromS, `route ${b.id} is a shortcut`);
    for (let k = 1; k < b.lanes.length; k++) assert.equal(b.lanes[k], (b.lanes[k - 1] ?? 0) + 1, 'contiguous');
    for (const l of b.lanes) assert.ok(l >= 0 && l < LANES);
  });
  const lake = sectionRange('lake');
  const dives = brs.filter((b) => b.kind === 'dive');
  assert.equal(dives.length, 2);
  assert.notEqual(dives[0]?.lanes[0], dives[1]?.lanes[0], 'holes in different lanes');
  for (const d of dives) {
    assert.equal(d.lanes.length, 1);
    assert.ok(d.fromS > lake.from && d.fromS < lake.to, 'hole on the lake');
  }
  const fall = branch('waterfall');
  assert.ok(fall.lanes.length >= 1 && fall.lanes.length <= 2, 'narrow: 1-2 lanes');
  assert.equal(fall.fromS, sectionRange('waterfall').from);
});

test('Ice Canyon items: ids are indices, each route in s order and on that route, kinds present', () => {
  iceCanyon.items.forEach((item, i) => assert.equal(item.id, i));
  for (const route of [0, ...(iceCanyon.branches ?? []).map((b) => b.id)]) {
    const { lo, hi } = routeLaneRange(iceCanyon, route);
    const len = route === 0 ? iceCanyon.length : (iceCanyon.branches?.[route - 1]?.length ?? 0);
    let prev = -1;
    for (const item of routeItems(iceCanyon, route)) {
      assert.ok(item.s >= prev);
      prev = item.s;
      assert.ok(item.s > 0 && item.s < len, `item ${item.id} on route ${route}`);
      for (const l of item.lanes) assert.ok(l >= lo && l <= hi, `item ${item.id} lane ${l}`);
    }
  }
  // Nothing sits exactly on a branch point (an item there would be ambiguous).
  for (const b of iceCanyon.branches ?? []) for (const item of routeItems(iceCanyon, 0)) assert.ok(item.s !== b.fromS && item.s !== b.toS);
  const obs = sectionRange('obstacles');
  const chamber = routeItems(iceCanyon, 0).filter((i) => i.s >= obs.from && i.s < obs.to);
  const kinds = new Set(chamber.map((i) => i.kind));
  for (const k of ['icicle', 'ice-block', 'boulder', 'mirror-ice'] as const) assert.ok(kinds.has(k), k);
  assert.equal(chamber.filter((i) => i.kind === 'mirror-ice').length, 1, 'one mirror-ice patch');
  assert.ok(routeItems(iceCanyon, branch('waterfall').id).some(isObstacle), 'the shortcut is risky');
});

test('always a clear lane: obstacles within any 6 m window leave a lane of every route open', () => {
  for (const route of [0, ...(iceCanyon.branches ?? []).map((b) => b.id)]) {
    const { lo, hi } = routeLaneRange(iceCanyon, route);
    const hazards = routeItems(iceCanyon, route).filter(isObstacle);
    for (const h of hazards) {
      const blocked = new Set<number>();
      for (const o of hazards) if (o.s >= h.s && o.s < h.s + 6000) for (const l of o.lanes) blocked.add(l);
      assert.ok(blocked.size < hi - lo + 1, `route ${route}: wall at ${h.s}`);
    }
  }
});

test('teal fish: one, in lane 4 at the far edge of the fish run, and a seal in lane 4 takes it', () => {
  const teal = iceCanyon.items.filter((i) => i.kind === 'teal-fish');
  assert.equal(teal.length, 1);
  const t = teal[0];
  assert.ok(t);
  assert.deepEqual(t.lanes, [4]);
  assert.ok((t.laneOffset ?? 0) > 0 && (t.laneOffset ?? 0) < FP / 2, 'towards the edge, still on the track');
  const fish = sectionRange('fish');
  assert.ok(t.s >= fish.from && t.s < fish.to);
  // Reachable: nothing in lane 4 for 30 m before it.
  assert.ok(!routeItems(iceCanyon, 0).some((o) => isObstacle(o) && o.lanes.includes(4) && o.s > t.s - 30000 && o.s < t.s));
  // Two golden arcs weave across all five lanes.
  const golden = routeItems(iceCanyon, 0).filter((i) => i.kind === 'fish' && i.s >= fish.from && i.s < fish.to);
  assert.ok(golden.length >= 10);
  assert.equal(new Set(golden.map((g) => g.lanes[0])).size, LANES);

  const st = canyon(1);
  place(st, 0, t.s - 4000, 4, 300);
  seal(st, 0).charges = 1;
  seal(st, 0).chargeProgress = 2;
  for (let i = 0; i < 20; i++) step(st, []);
  assert.equal(st.claimed[t.id], 0);
  assert.equal(seal(st, 0).charges, 2, 'a teal fish is one full charge');
  assert.equal(seal(st, 0).chargeProgress, 2, 'the progress toward the next one is kept');
});

test('Ice Canyon: a clean expert (dives, takes the shortcut) finishes in 78..82 s', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const r = solo(seed);
    assert.equal(r.hits, 0, `seed ${seed}: clean`);
    assert.ok(r.t >= 78 && r.t <= 82, `seed ${seed}: ${r.t} s`);
    // the cracked wall only with a boost in hand: in and out, or not at all
    const cracks = r.events.filter((e) => e === 'crack').length;
    assert.ok(cracks === 0 || cracks === 2, `seed ${seed}: crack ${cracks}`);
    assert.deepEqual(r.events.filter((e) => e !== 'crack'), ['dive', 'surface', 'shortcut', 'shortcut'], `seed ${seed}`);
  }
});

test('a clean dive saves 1.5..2.8 s against the same run staying on the surface', () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    const dived = solo(seed);
    const surface = solo(seed, { dive: false });
    assert.equal(surface.hits, 0);
    assert.ok(!surface.events.includes('dive'));
    const saved = surface.t - dived.t;
    assert.ok(saved >= 1.5 && saved <= 2.8, `seed ${seed}: saved ${saved} s`);
  }
  // The shortcut is slightly faster when clean.
  const a = solo(1);
  const b = solo(1, { shortcut: false });
  assert.ok(b.t - a.t > 0.2 && b.t - a.t < 1, `shortcut saves ${b.t - a.t} s`);
});

test('dive: accepted only in the hole lane inside the window; then underwater and back up', () => {
  for (const hole of (iceCanyon.branches ?? []).filter((b) => b.kind === 'dive')) {
    const lane = hole.lanes[0] ?? 0;
    const other = lane === 0 ? 1 : lane - 1;
    const v = 300;

    // Too early (outside the window), wrong lane, already past: refused, nothing changes.
    for (const [s, l] of [
      [hole.fromS - RULES.DIVE_WINDOW - 1000, lane],
      [hole.fromS - 3000, other],
      [hole.fromS + 500, lane],
    ] as const) {
      const a = canyon(1);
      const b = canyon(1);
      place(a, 0, s, l, v);
      place(b, 0, s, l, v);
      step(a, [act(a, 0, 'dive')]);
      step(b, []);
      assert.equal(seal(a, 0).diveArm, -1);
      assert.equal(hashState(a), hashState(b), `refused at ${s} lane ${l}`);
      for (let i = 0; i < 60; i++) {
        step(a, []);
        assert.equal(seal(a, 0).route, 0, 'never dives');
      }
    }

    // In the window and in the lane: armed, lane changes refused, dives at the hole.
    const st = canyon(1);
    place(st, 0, hole.fromS - 3000, lane, v);
    step(st, [act(st, 0, 'dive')]);
    const x = seal(st, 0);
    assert.equal(x.diveArm, hole.id);
    step(st, [act(st, 0, lane === 0 ? 'right' : 'left')]);
    assert.equal(x.lane, lane, 'committed to the hole lane');
    let dove: InputEvent | undefined;
    let ticks = 0;
    while (x.route === 0) {
      step(st, []);
      const e = st.events.find((ev) => ev.type === 'dive');
      if (e?.type === 'dive') {
        assert.equal(e.seat, 0);
        assert.equal(e.route, hole.id);
        dove = { tick: e.tick, seat: 0, action: 'dive' };
      }
      assert.ok(++ticks < 30);
    }
    assert.ok(dove);
    assert.equal(x.route, hole.id);
    assert.equal(x.diveArm, -1);
    assert.equal(x.anim, 'dive');
    assert.ok(x.s >= 0 && x.s < v + 50, 'progress restarts along the tunnel');
    const info = sealRoute(iceCanyon, x);
    assert.equal(info.kind, 'dive');
    assert.equal(info.fromS, hole.fromS);
    assert.equal(info.toS, hole.toS);
    assert.equal(info.length, hole.length);
    // No steering underwater.
    step(st, [act(st, 0, 'left'), act(st, 0, 'right')]);
    assert.equal(x.lane, lane);
    assert.equal(x.laneT, FP);
    let surfaced = false;
    while (!surfaced) {
      step(st, []);
      surfaced = st.events.some((e) => e.type === 'surface' && e.route === hole.id && e.seat === 0);
      assert.ok(++ticks < 900);
    }
    assert.equal(x.route, 0);
    assert.ok(x.s >= hole.toS && x.s < hole.toS + x.v + 1, 'back on the main track at the rejoin point');
    assert.equal(x.lane, lane);
    assert.notEqual(x.anim, 'dive');
  }
});

test('dive: a seal bumped out of the hole lane after arming loses the dive', () => {
  const hole = branch('dive', 0);
  const lane = hole.lanes[0] ?? 0;
  const st = canyon(2);
  place(st, 0, hole.fromS - 6000, lane, 300);
  place(st, 1, hole.fromS - 6000, lane + 1, 300);
  step(st, [act(st, 0, 'dive')]);
  assert.equal(seal(st, 0).diveArm, hole.id);
  step(st, [act(st, 1, 'left')]); // shoves seat 0 one lane left
  assert.ok(st.events.some((e) => e.type === 'bump' && e.target === 0));
  for (let i = 0; i < 40; i++) {
    step(st, []);
    assert.ok(!st.events.some((e) => e.type === 'dive' && e.seat === 0));
  }
  assert.equal(seal(st, 0).route, 0);
  assert.equal(seal(st, 0).diveArm, -1, 'disarmed once past the hole');
});

test('underwater seals and surface seals never touch: no bumps, no drafting', () => {
  const hole = branch('dive', 0);
  const lane = hole.lanes[0] ?? 0;
  const st = canyon(2);
  // Seat 0 underwater, half way through the tunnel; seat 1 on the surface beside its main-track spot.
  const half = Math.trunc(hole.length / 2);
  place(st, 0, half, lane, 300);
  seal(st, 0).route = hole.id;
  place(st, 1, routeMainS(iceCanyon, hole.id, half), lane + 1, 300);
  step(st, [act(st, 1, 'left')]);
  assert.ok(!st.events.some((e) => e.type === 'bump'));
  assert.equal(seal(st, 0).lane, lane);
  assert.equal(seal(st, 0).bumpTicks, 0);

  // A surface seal right behind (by raw s) gets no draft from the diver.
  const a = canyon(2);
  const b = canyon(2);
  for (const r of [a, b]) {
    place(r, 1, 20000, 2, 250);
  }
  place(a, 0, 21500, 2, 250);
  seal(a, 0).route = hole.id; // same raw s ahead but underwater
  place(b, 0, 900000, 0, 0); // far away: the control
  seal(b, 0).route = 0;
  step(a, []);
  step(b, []);
  assert.equal(seal(a, 1).v, seal(b, 1).v, 'no draft across routes');
});

test('waterfall shortcut: lanes 3-4 at the split go behind the falls, others stay; it rejoins at its end', () => {
  const fall = branch('waterfall');
  const { lo, hi } = routeLaneRange(iceCanyon, fall.id);
  const st = canyon(3);
  place(st, 0, fall.fromS - 200, hi, 300);
  place(st, 1, fall.fromS - 200, lo - 1, 300);
  place(st, 2, fall.fromS - 200, lo, 300);
  step(st, []);
  const enters = st.events.flatMap((e) => (e.type === 'shortcut' && e.enter ? [e.seat] : []));
  assert.deepEqual(enters, [0, 2]);
  assert.equal(seal(st, 0).route, fall.id);
  assert.equal(seal(st, 1).route, 0);
  assert.equal(seal(st, 2).route, fall.id);
  assert.ok(seal(st, 0).s > 0 && seal(st, 0).s <= 300);
  // Steering is limited to the shortcut's lanes.
  step(st, [act(st, 0, 'right'), act(st, 2, 'left')]);
  assert.equal(seal(st, 0).lane, hi);
  assert.equal(seal(st, 2).lane, lo);

  // Its obstacles hit only seals on the shortcut.
  const obstacle = routeItems(iceCanyon, fall.id).find(isObstacle);
  assert.ok(obstacle);
  const ol = obstacle.lanes[0] ?? 0;
  const r = canyon(2);
  place(r, 0, obstacle.s - 100, ol, 300);
  seal(r, 0).route = fall.id;
  place(r, 1, obstacle.s - 100, ol, 300); // same raw s and lane, on the main track
  step(r, []);
  assert.ok(r.events.some((e) => e.type === 'hit' && e.seat === 0 && e.item === obstacle.id));
  assert.ok(!r.events.some((e) => e.type === 'hit' && e.seat === 1));

  // Exit: back onto the main track at toS, with an event.
  const q = canyon(1);
  place(q, 0, fall.length - 100, lo, 300);
  seal(q, 0).route = fall.id;
  step(q, []);
  assert.ok(q.events.some((e) => e.type === 'shortcut' && !e.enter && e.route === fall.id));
  assert.equal(seal(q, 0).route, 0);
  assert.equal(seal(q, 0).s, fall.toS + seal(q, 0).v - 100, 'overshoot carried over');
});

test('routeMainS maps every route onto the main track, monotonic between its anchors', () => {
  for (const b of iceCanyon.branches ?? []) {
    assert.equal(routeMainS(iceCanyon, b.id, 0), b.fromS);
    assert.equal(routeMainS(iceCanyon, b.id, b.length), b.toS);
    let prev = -1;
    for (let s = 0; s <= b.length; s += 997) {
      const m = routeMainS(iceCanyon, b.id, s);
      assert.ok(Number.isSafeInteger(m) && m >= prev);
      prev = m;
    }
  }
  assert.equal(routeMainS(iceCanyon, 0, 12345), 12345);
  const st = canyon(1);
  assert.equal(sealMainS(iceCanyon, seal(st, 0)), seal(st, 0).s);
  assert.equal(sealRoute(iceCanyon, seal(st, 0)).kind, 'main');
});

/** Seat 0 the expert, the rest bots; logs inputs. */
function mixedRace(seed: number): { st: RaceState; log: InputEvent[]; dives: number; cuts: number } {
  const st = createRace({ track: iceCanyon, seats: SEATS, seed });
  const log: InputEvent[] = [];
  let dives = 0;
  let cuts = 0;
  while (st.phase !== 'finished') {
    const ins: InputEvent[] = [...expertInputs(st, 0)];
    for (let s = 1; s < SEATS; s++) ins.push(...botInputs(st, s));
    log.push(...ins);
    step(st, ins);
    for (const e of st.events) {
      if (e.type === 'dive') dives++;
      if (e.type === 'shortcut' && e.enter && iceCanyon.branches?.[e.route - 1]?.kind === 'waterfall') cuts++;
    }
  }
  return { st, log, dives, cuts };
}

test('Ice Canyon: the expert beats 9 bots by a clear margin, not by a mile (5 s boosts, charges)', () => {
  let podiums = 0;
  const gaps: number[] = [];
  for (let seed = 1; seed <= 20; seed++) {
    const { st } = mixedRace(seed);
    if (st.order.indexOf(0) < 3) podiums++;
    gaps.push(Math.min(...st.seals.slice(1).map((x) => raceSeconds(x.finishTick))) - raceSeconds(seal(st, 0).finishTick));
  }
  gaps.sort((a, b) => a - b);
  const median = ((gaps[9] ?? 0) + (gaps[10] ?? 0)) / 2;
  assert.ok(podiums >= 16, `expert podiums ${podiums}/20`);
  assert.ok(median > 1 && median <= 4, `median best-bot gap ${median} s`);
});

test('10-seal Ice Canyon race: 10 distinct places; bots dive and take the shortcut sometimes', () => {
  let dives = 0;
  let cuts = 0;
  for (const seed of [42, 7]) {
    const r = mixedRace(seed);
    const { st } = r;
    assert.equal(st.phase, 'finished');
    assert.equal(new Set(st.order).size, SEATS);
    for (const s of st.order) assert.ok(seal(st, s).finishTick >= 0, `seat ${s} finished`);
    const times = st.order.map((s) => raceSeconds(seal(st, s).finishTick));
    for (let i = 1; i < times.length; i++) assert.ok((times[i] ?? 0) >= (times[i - 1] ?? 0));
    assert.ok((times[times.length - 1] ?? 0) - (times[0] ?? 0) < 14);
    dives += r.dives;
    cuts += r.cuts;
  }
  assert.ok(dives >= 6 && dives < 2 * SEATS, `dives ${dives}`);
  assert.ok(cuts >= 2 && cuts < 2 * SEATS, `shortcuts ${cuts}`);
});

test('determinism on Ice Canyon with dives: same hash twice, replay = live, shuffled log too', () => {
  const a = mixedRace(99);
  const b = mixedRace(99);
  assert.ok(a.dives > 0);
  assert.ok(a.log.some((i) => i.action === 'dive'));
  assert.equal(hashState(a.st), hashState(b.st));
  const r = replay(a.st.config, a.log);
  assert.equal(r.hash, hashState(a.st));
  assert.deepEqual(r.state.order, a.st.order);
  assert.equal(replay(a.st.config, [...a.log].reverse()).hash, hashState(a.st));
  // The route is part of the hash.
  const x = createRace({ track: iceCanyon, seats: 1, seed: 1 });
  const y = createRace({ track: iceCanyon, seats: 1, seed: 1 });
  seal(y, 0).diveArm = 1;
  assert.notEqual(hashState(x), hashState(y));
});

test('fuzz on Ice Canyon: random inputs (dive-heavy) never break the invariants', () => {
  const rnd = prng(0x1cecab);
  let dives = 0;
  for (let race = 0; race < 10; race++) {
    const seats = 1 + (rnd() % SEATS);
    const st = createRace({ track: iceCanyon, seats, seed: rnd() });
    const log: InputEvent[] = [];
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [];
      const k = rnd() % 7;
      for (let i = 0; i < k; i++) {
        const pick = rnd() % (ACTION_ORDER.length + 3);
        const action = pick >= ACTION_ORDER.length ? 'dive' : (ACTION_ORDER[pick] ?? 'left');
        ins.push({ tick: st.tick, seat: rnd() % (seats + 1), action });
      }
      log.push(...ins);
      step(st, ins);
      for (const e of st.events) if (e.type === 'dive') dives++;
      for (const x of st.seals) {
        for (const [k2, v] of Object.entries(x)) if (typeof v === 'number') assert.ok(Number.isSafeInteger(v), `${k2}=${v}`);
        const { lo, hi } = routeLaneRange(iceCanyon, x.route);
        assert.ok(x.route >= 0 && x.route <= (iceCanyon.branches?.length ?? 0));
        assert.ok(x.lane >= lo && x.lane <= hi && x.laneFrom >= lo && x.laneFrom <= hi, `lanes on route ${x.route}`);
        assert.ok(x.laneT >= 0 && x.laneT <= FP);
        assert.ok(x.charges >= 0 && x.charges <= RULES.CHARGES_MAX);
        assert.ok(x.chargeProgress >= 0 && x.chargeProgress < RULES.CHARGE_PARTS);
        if (x.charges === RULES.CHARGES_MAX) assert.equal(x.chargeProgress, 0);
        assert.ok(x.boostTicksLeft >= 0 && x.boostTicksLeft <= x.boostTicksTotal && x.boostTicksTotal <= RULES.BOOST_TICKS);
        assert.equal(x.boostTicks, x.boostTicksLeft);
        assert.ok(x.v >= 0 && x.vFrac >= 0 && x.vFrac < 1000);
        if (x.route === 0) assert.ok(x.s <= iceCanyon.length + iceCanyon.runout);
        else assert.ok(x.s >= 0 && x.s < (iceCanyon.branches?.[x.route - 1]?.length ?? 0));
        if (x.finishTick >= 0) assert.equal(x.route, 0);
      }
    }
    assert.equal(new Set(st.order).size, seats);
    assert.equal(replay(st.config, log).hash, hashState(st));
  }
  assert.ok(dives > 0, 'random presses do land a dive sometimes');
});
