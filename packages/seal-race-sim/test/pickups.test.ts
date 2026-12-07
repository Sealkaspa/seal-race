/** Catch-up fish and Kaspa coins. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  COUNTDOWN_TICKS,
  RULES,
  SEATS,
  botInputs,
  catchupVisible,
  cloneRace,
  createRace,
  glacierRun,
  hashState,
  iceCanyon,
  isObstacle,
  pickupTaken,
  raceSnapshot,
  replay,
  restoreRace,
  sealMainS,
  step,
  type InputEvent,
  type RaceState,
  type SeatPickup,
  type TrackDef,
} from '../src/index.ts';
import { CATCHUP_TIER_ORDER } from '../src/tracks/pickups.ts';
import { botRace, place, seal } from './helpers.ts';

const TRACKS: readonly TrackDef[] = [glacierRun, iceCanyon];
/** No obstacle in the pickup's lane within this distance (mm), on its route. */
const PICKUP_CLEAR = 3000;

const { branches: _b, ...plain } = glacierRun;
/** A long, even straight with the given per-seat pickups and no items. */
function flatTrack(catchupFish: SeatPickup[] = [], coins: SeatPickup[] = []): TrackDef {
  return {
    ...plain,
    items: [],
    sections: [{ ...glacierRun.sections[0]!, length: 900_000, slope: 600, flatStart: 0, flatEnd: 0 }],
    length: 900_000,
    catchupFish,
    coins,
  };
}
function flat(seats: number, catchupFish: SeatPickup[] = [], coins: SeatPickup[] = []): RaceState {
  const st = createRace({ track: flatTrack(catchupFish, coins), seats, seed: 1 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(st, []);
  return st;
}

for (const track of TRACKS) {
  test(`${track.id}: pickups are placed by the rules (ids, tiers, ~25 %, clear of obstacles and fish)`, () => {
    // ~25 % of the fish on the main track (a seal never sees every branch's fish)
    const fish = track.items.filter((i) => (i.kind === 'fish' || i.kind === 'teal-fish') && !i.route);
    const cu = track.catchupFish ?? [];
    const coins = track.coins ?? [];
    const want = Math.round((fish.length * RULES.CATCHUP_PCT) / 100);
    assert.ok(Math.abs(cu.length - want) <= 1, `${cu.length} catch-up fish for ${fish.length} fish (want ~${want})`);
    assert.ok(coins.length >= 40 && coins.length <= 100, `${coins.length} coins`);
    for (const [list, kind] of [[cu, 'catch-up'], [coins, 'coin']] as const) {
      list.forEach((p, i) => {
        assert.equal(p.id, i, `${kind} ids are indices`);
        const route = p.route ?? 0;
        const b = route > 0 ? track.branches?.[route - 1] : undefined;
        const len = b ? b.length : track.length;
        assert.ok(p.s > 0 && p.s < len, `${kind} ${i} on its route`);
        assert.ok(b ? b.lanes.includes(p.lane) : p.lane >= 0 && p.lane <= 4, `${kind} ${i} lane`);
        if (kind === 'catch-up') assert.ok((p.tier ?? 0) >= 1 && (p.tier ?? 0) <= RULES.CATCHUP_LEVELS);
        if (p.air === true) {
          // over a ramp's landing: a ramp in its lane at most 6 m before it
          assert.ok(track.items.some((it) => it.kind === 'ramp' && (it.route ?? 0) === route && it.lanes.includes(p.lane) && p.s - it.s > 0 && p.s - it.s <= 9000), `air coin ${i} over a ramp`);
          return;
        }
        for (const it of track.items) {
          if ((it.route ?? 0) !== route) continue;
          if (isObstacle(it) && it.lanes.includes(p.lane) && Math.abs(it.s - p.s) < PICKUP_CLEAR) assert.fail(`${kind} ${i} at ${p.s} lane ${p.lane} on obstacle ${it.id} (${it.kind})`);
          if ((it.kind === 'fish' || it.kind === 'teal-fish' || it.kind === 'snowball-pickup' || it.kind === 'ramp' || it.kind === 'mirror-ice') && it.lanes.includes(p.lane) && Math.abs(it.s - p.s) < 1500) {
            assert.fail(`${kind} ${i} on item ${it.id} (${it.kind})`);
          }
        }
      });
    }
    // catch-up tiers: every tier present, spread along the track (no tier bunched in one half)
    for (let tier = 1; tier <= RULES.CATCHUP_LEVELS; tier++) assert.ok(cu.some((p) => p.tier === tier), `tier ${tier}`);
    const low = cu.filter((p) => (p.tier ?? 0) <= 2 && !p.route).map((p) => p.s);
    assert.ok(low.some((s) => s < track.length / 2) && low.some((s) => s > track.length / 2), 'low tiers in both halves');
  });
}

test('CATCHUP_TIER_ORDER is a permutation of 1..CATCHUP_LEVELS', () => {
  assert.equal(CATCHUP_TIER_ORDER.length, RULES.CATCHUP_LEVELS);
  assert.deepEqual([...CATCHUP_TIER_ORDER].sort((a, b) => a - b), Array.from({ length: RULES.CATCHUP_LEVELS }, (_, i) => i + 1));
});

test('catch-up level: 0 for the leader and the front half; scales with the gap in the back half; capped', () => {
  const st = flat(10);
  const lead = 480_000; // past half of the 900 m straight (CATCHUP_FROM_PCT)
  // seats 0..4: the front half (seat 4 is 45 m back, which would be level 1); seats 5..9: the back half
  const gaps = [0, 1000, 2000, 3000, 45_000, 46_000, 65_000, 95_000, 125_000, 250_000];
  gaps.forEach((g, seat) => place(st, seat, lead - g, seat % 5, 300));
  step(st, []);
  assert.deepEqual(st.seals.map((x) => x.catchup), [0, 0, 0, 0, 0, 1, 2, 3, 4, RULES.CATCHUP_LEVELS]);
  for (const [seat, g] of gaps.entries()) {
    if (seat < 5) continue;
    assert.equal(seal(st, seat).catchup, Math.min(RULES.CATCHUP_LEVELS, Math.trunc((g * RULES.CATCHUP_LEVELS) / RULES.CATCHUP_FULL_GAP)));
  }
});

test('catch-up level: a close back half gets nothing (no gap, no extra fish); a lone seal never does', () => {
  const st = flat(10);
  for (let seat = 0; seat < 10; seat++) place(st, seat, 300_000 - seat * 1500, seat % 5, 300);
  step(st, []);
  assert.ok(st.seals.every((x) => x.catchup === 0), 'a 13.5 m field: everyone level 0');
  const solo = flat(1);
  place(solo, 0, 5000, 2, 300);
  step(solo, []);
  assert.equal(seal(solo, 0).catchup, 0);
});

test('catch-up fish: per seat, once each, worth exactly a gold fish; the leader never sees it', () => {
  const fish: SeatPickup = { id: 0, s: 200_000, lane: 2, tier: 1 };
  const st = flat(4, [fish]);
  // leader far ahead; seats 2 and 3 (back half) both cross the fish; seat 1 too but in the front half
  place(st, 0, 500_000, 0, 300);
  place(st, 1, 199_950, 2, 300);
  place(st, 2, 199_800 - 2, 2, 300);
  place(st, 3, 199_900, 2, 300);
  // seat 1 is 2nd of 4: front half, no catch-up even 300 m back
  const before = st.seals.map((x) => ({ fish: x.fish, parts: x.charges * RULES.CHARGE_PARTS + x.chargeProgress }));
  for (const x of st.seals) x.charges = 0;
  step(st, []);
  assert.equal(seal(st, 1).catchup, 0);
  assert.ok(seal(st, 2).catchup >= 1 && seal(st, 3).catchup >= 1);
  assert.equal(seal(st, 1).catchupFish, 0, 'front half: not there for it');
  assert.equal(seal(st, 2).catchupFish, 1);
  assert.equal(seal(st, 3).catchupFish, 1, 'the same fish for the next seal: it never vanishes for others');
  assert.equal(seal(st, 2).fish, before[2]!.fish + 1);
  assert.equal(seal(st, 2).chargeProgress, RULES.FISH_PARTS, 'worth a gold fish (FISH_PARTS), no more');
  assert.equal(st.events.filter((e) => e.type === 'catchup-fish').length, 2);
  assert.ok(pickupTaken(st, 'catchup', 2, 0) && pickupTaken(st, 'catchup', 3, 0) && !pickupTaken(st, 'catchup', 1, 0));
  assert.equal(catchupVisible(st, 2, fish), false, 'gone for the seal that took it');
  // cross it again: nothing more
  place(st, 2, 199_800, 2, 300);
  step(st, []);
  assert.equal(seal(st, 2).catchupFish, 1);
});

test('catch-up fish: a tier above the seal level is not there', () => {
  const fish: SeatPickup = { id: 0, s: 415_000, lane: 2, tier: 5 };
  const st = flat(2, [fish]);
  place(st, 0, 480_000, 0, 300); // 65 m ahead: seat 1 at level 2
  place(st, 1, 414_800, 2, 300);
  step(st, []);
  assert.equal(seal(st, 1).catchup, 2);
  assert.equal(seal(st, 1).catchupFish, 0);
});

test('catch-up guards (the best racer always wins): none before the leader covers CATCHUP_FROM_PCT %, none within CATCHUP_CLEAR_GAP of 1st in the last third', () => {
  const st = flat(2);
  place(st, 0, 400_000, 0, 300); // 44 % of 900 m: too early
  place(st, 1, 100_000, 2, 300);
  step(st, []);
  assert.equal(seal(st, 1).catchup, 0, 'early in the race');
  place(st, 0, 700_000, 0, 300); // last third
  place(st, 1, 700_000 - RULES.CATCHUP_CLEAR_GAP + 2000, 2, 300);
  step(st, []);
  assert.equal(seal(st, 1).catchup, 0, 'within a boost of 1st in the last third');
  place(st, 0, 700_000, 0, 300);
  place(st, 1, 700_000 - 80_000, 2, 300);
  step(st, []);
  assert.ok(seal(st, 1).catchup > 0, 'far back in the last third: still helped');
});

test('coins: every seal takes each coin once, +1 coin and a tiny nudge; nobody can take it away from another', () => {
  const coin: SeatPickup = { id: 0, s: 200_000, lane: 2 };
  const st = flat(3, [], [coin]);
  for (const s of [0, 1, 2]) place(st, s, 199_800 - s, 2, 300);
  step(st, []);
  for (const s of [0, 1, 2]) assert.equal(seal(st, s).coins, 1, `seat ${s}`);
  assert.equal(st.events.filter((e) => e.type === 'coin').length, 3);
  // the glide: COIN_TICKS of a little more push and cap, so a little faster than without the coin
  for (const s of [0, 1, 2]) assert.equal(seal(st, s).coinTicks, RULES.COIN_TICKS);
  const noCoin = createRace({ track: flatTrack(), seats: 3, seed: 1 });
  for (let i = 0; i < COUNTDOWN_TICKS; i++) step(noCoin, []);
  for (const s of [0, 1, 2]) place(noCoin, s, 199_800 - s, 2, 300);
  step(noCoin, []);
  const withCoin = cloneRace(st);
  for (let i = 0; i < 10; i++) {
    step(noCoin, []);
    step(withCoin, []);
  }
  // (seat 0 leads the bunch: the two behind it are drafting, so compare the lead)
  assert.ok(seal(withCoin, 0).v > seal(noCoin, 0).v, 'faster with the coin');
  assert.ok(seal(withCoin, 0).v - seal(noCoin, 0).v <= RULES.COIN_CAP_BONUS, 'only a nudge');
  // again over it: nothing
  place(st, 0, 199_800, 2, 300);
  step(st, []);
  assert.equal(seal(st, 0).coins, 1);
  // another lane: nothing
  const st2 = flat(1, [], [coin]);
  place(st2, 0, 199_800, 4, 300);
  step(st2, []);
  assert.equal(seal(st2, 0).coins, 0);
});

test('coins: an air coin only for an airborne seal; a ground coin not while airborne', () => {
  const st = flat(2, [], [{ id: 0, s: 200_000, lane: 2, air: true }, { id: 1, s: 210_000, lane: 2 }]);
  place(st, 0, 199_800, 2, 300);
  place(st, 1, 199_800, 3, 300);
  seal(st, 0).airTicks = 20;
  step(st, []);
  assert.equal(seal(st, 0).coins, 1);
  place(st, 1, 199_800, 2, 300);
  step(st, []);
  assert.equal(seal(st, 1).coins, 0, 'grounded: the air coin is overhead');
  place(st, 0, 209_800, 2, 300);
  seal(st, 0).airTicks = 20;
  step(st, []);
  assert.equal(seal(st, 0).coins, 1, 'airborne: the ground coin passes below');
});

test('coin value: a coin is worth a small fraction of a gold fish and of a boost (distance gained over 10 s)', () => {
  // the same seal on the same straight, with one coin / one gold fish / one boost, against nothing
  const ride = (what: 'none' | 'coin' | 'boost'): number => {
    const st = flat(1, [], what === 'coin' ? [{ id: 0, s: 300_000, lane: 2 }] : []);
    place(st, 0, 20_000, 2, 0);
    for (let i = 0; i < 600; i++) step(st, []); // settle to cruising speed, still short of the coin
    assert.ok(seal(st, 0).s < 290_000);
    for (let i = 0; i < 900; i++) step(st, what === 'boost' && i === 0 ? [{ tick: st.tick, seat: 0, action: 'boost' }] : []);
    if (what === 'coin') assert.equal(seal(st, 0).coins, 1);
    return seal(st, 0).s;
  };
  const base = ride('none');
  const gain = (what: 'coin' | 'boost'): number => ride(what) - base;
  const coin = gain('coin');
  const boost = gain('boost');
  // a gold fish is FISH_PARTS / CHARGE_PARTS of a charge, i.e. of a boost
  const fish = (boost * RULES.FISH_PARTS) / RULES.CHARGE_PARTS;
  assert.ok(coin > 0, `a coin helps a little (${coin} mm)`);
  assert.ok(coin * 4 < fish, `a coin (${coin} mm) is under a quarter of a gold fish (${fish.toFixed(0)} mm)`);
  assert.ok(coin * 50 < boost, `fifty coins (${coin * 50} mm) are less than one boost (${boost} mm)`);
});

for (const track of TRACKS) {
  test(`${track.id}: full bot races are deterministic and replay to the same hash, with catch-up fish and coins taken`, () => {
    const { st, log } = botRace(SEATS, 4242, track);
    const again = botRace(SEATS, 4242, track);
    assert.equal(hashState(st), hashState(again.st));
    assert.equal(replay(st.config, log).hash, hashState(st));
    const coins = st.seals.reduce((a, x) => a + x.coins, 0);
    const cu = st.seals.reduce((a, x) => a + x.catchupFish, 0);
    assert.ok(coins > 0, 'coins taken');
    assert.ok(cu > 0, 'catch-up fish taken');
  });

  test(`${track.id}: at every tick the leader and the front half have catch-up level 0`, () => {
    const st = createRace({ track, seats: SEATS, seed: 99 });
    while (st.phase !== 'finished') {
      const ins: InputEvent[] = [];
      for (let s = 0; s < SEATS; s++) ins.push(...botInputs(st, s));
      const prev = st.seals.map((x) => (x.finishTick >= 0 ? track.length + 1 : Math.min(sealMainS(track, x), track.length)));
      step(st, ins);
      if (st.phase === 'countdown') continue;
      st.seals.forEach((x) => {
        const ahead = st.seals.filter((o) => (prev[o.seat]! > prev[x.seat]!) || (prev[o.seat] === prev[x.seat] && o.seat < x.seat)).length;
        if (ahead < Math.ceil(SEATS / 2)) assert.equal(x.catchup, 0, `tick ${st.tick} seat ${x.seat} is ${ahead + 1}`);
      });
      for (const e of st.events) if (e.type === 'catchup-fish') assert.ok(seal(st, e.seat).catchup > 0);
    }
  });

  test(`${track.id}: snapshots carry the taken coins and catch-up fish (JSON round trip continues identically)`, () => {
    const st = createRace({ track, seats: SEATS, seed: 5 });
    const drive = (s: RaceState): void => {
      const ins: InputEvent[] = [];
      for (let k = 0; k < SEATS; k++) ins.push(...botInputs(s, k));
      step(s, ins);
    };
    for (let i = 0; i < 60 * 50; i++) drive(st);
    assert.ok(st.coinTaken.some((w) => w !== 0), 'some coins taken by now');
    const back = restoreRace(st.config, JSON.parse(JSON.stringify(raceSnapshot(st))));
    assert.equal(hashState(back), hashState(st));
    for (let i = 0; i < 600; i++) {
      drive(st);
      drive(back);
    }
    assert.equal(hashState(back), hashState(st));
  });
}

test('an old snapshot without the pickup bit sets restores with nothing taken', () => {
  const st = createRace({ track: glacierRun, seats: 4, seed: 1 });
  const snap = raceSnapshot(st) as unknown as Record<string, unknown>;
  delete snap.coinTaken;
  delete snap.catchupTaken;
  const back = restoreRace(st.config, snap as never);
  assert.equal(hashState(back), hashState(st));
});
