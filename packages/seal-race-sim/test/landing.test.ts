/** Ramp air grows with launch speed; a hop or a ramp flight never comes down on an obstacle. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  RULES,
  glacierRun,
  iceCanyon,
  landHalf,
  moverLaneX,
  rampAir,
  sealLaneX,
  step,
  type ItemKind,
  type RaceState,
  type TrackDef,
  type TrackItem,
} from '../src/index.ts';
import { act, parkAll, place, racing, seal } from './helpers.ts';

test('rampAir: base air at or under top speed, up to +RAMP_AIR_PCT % at boost speed, no more beyond', () => {
  assert.equal(rampAir(RULES.MEGA_AIR_TICKS, 200), RULES.MEGA_AIR_TICKS);
  assert.equal(rampAir(RULES.MEGA_AIR_TICKS, RULES.MAX_V), RULES.MEGA_AIR_TICKS);
  const boosted = rampAir(RULES.MEGA_AIR_TICKS, RULES.BOOST_MAX_V);
  assert.ok(boosted >= Math.trunc((RULES.MEGA_AIR_TICKS * 125) / 100) && boosted <= Math.trunc((RULES.MEGA_AIR_TICKS * 135) / 100), `mega boosted ${boosted}`);
  assert.equal(rampAir(RULES.MEGA_AIR_TICKS, 600), boosted, 'capped');
  assert.ok(rampAir(RULES.AIR_TICKS, RULES.BOOST_MAX_V) < RULES.MEGA_AIR_TICKS, 'a normal ramp never reads as a mega one');
  let prev = 0;
  for (let v = 0; v <= 500; v += 5) {
    const a = rampAir(RULES.MEGA_AIR_TICKS, v);
    assert.ok(a >= prev, 'grows with speed');
    prev = a;
  }
});

/** Fly a seal off the first mega ramp at speed v in its lane; the air it got and where it landed. */
function megaFlight(v: number): { air: number; landS: number; rampS: number } {
  const st = racing(1, 7);
  parkAll(st);
  const ramp = glacierRun.items.find((i) => i.kind === 'mega-ramp')!;
  place(st, 0, ramp.s - v * 3, ramp.lanes[0]!, v);
  const x = seal(st, 0);
  if (v > RULES.MAX_V) { x.boostTicksLeft = 200; x.boostTicksTotal = 200; }
  let air = 0;
  for (let i = 0; i < 400; i++) {
    const was = x.airTicks;
    step(st, []);
    if (x.airTicks > 0 && air === 0) air = x.airMax;
    if (was > 0 && x.airTicks === 0) return { air, landS: x.s, rampS: ramp.s };
  }
  throw new Error('never landed');
}

test('a boosted seal off a mega ramp flies about 30 % longer and lands clearly further on', () => {
  const normal = megaFlight(RULES.MAX_V);
  const boosted = megaFlight(RULES.BOOST_MAX_V);
  assert.equal(normal.air, RULES.MEGA_AIR_TICKS);
  assert.ok(boosted.air >= normal.air + Math.trunc(normal.air / 4), `air ${normal.air} -> ${boosted.air}`);
  const dn = normal.landS - normal.rampS;
  const db = boosted.landS - boosted.rampS;
  assert.ok(db > (dn * 150) / 100, `flight ${dn} -> ${db} mm`);
});

const KINDS: ItemKind[] = ['snowball', 'ice-block', 'ice-chunk', 'log', 'icicle', 'boulder'];
const AT = 60_000;

/** Glacier Run with only the given items (no branches, no pickups in the way). */
function only(items: TrackItem[]): TrackDef {
  const { branches: _b, ...rest } = glacierRun;
  return { ...rest, items };
}

function hopRace(track: TrackDef): RaceState {
  const st = racing(1, 7, track);
  parkAll(st);
  return st;
}

/** Hop `lead` ticks before reaching s = AT in lane 2 at speed v; hits taken and the landing s. */
function hopOver(track: TrackDef, lead: number, v: number, lane = 2): { hits: number; landS: number; air: number; t: number } {
  const st = hopRace(track);
  place(st, 0, AT - v * lead, lane, v);
  const x = seal(st, 0);
  let hits = 0;
  step(st, [act(st, 0, 'hop')]);
  const air = x.airMax;
  let landS = -1;
  let landT = -1;
  for (let i = 0; i < 200; i++) {
    const was = x.airTicks;
    step(st, []);
    hits += st.events.filter((e) => e.type === 'hit' && e.seat === 0).length;
    if (was > 0 && x.airTicks === 0 && landS < 0) { landS = x.s; landT = st.tick; }
    if (landS >= 0 && x.s > AT + 8000) break;
  }
  return { hits, landS, air, t: landT };
}

test('a hop over each obstacle kind: no hit, and it lands with the whole seal past it', () => {
  for (const kind of KINDS) {
    const track = only([{ id: 0, kind, s: AT, lanes: [2] }]);
    const half = landHalf(track.items[0]!);
    assert.ok(half > 0, kind);
    for (const v of [180, 250, RULES.MAX_V, RULES.BOOST_MAX_V]) {
      // every take-off that crosses the obstacle's middle in the air
      for (let lead = 2; lead < RULES.HOP_TICKS; lead++) {
        const r = hopOver(track, lead, v);
        assert.equal(r.hits, 0, `${kind} v ${v} lead ${lead}: hit`);
        assert.ok(r.landS - RULES.SEAL_HALF >= AT + half, `${kind} v ${v} lead ${lead}: landed at ${r.landS}, tail over it`);
        assert.ok(r.air <= RULES.HOP_AIR_MAX, 'within the hop limit');
      }
    }
  }
});

test('a hop that clears nothing is the plain HOP_TICKS; one that would land on an obstacle runs on just enough', () => {
  const track = only([{ id: 0, kind: 'boulder', s: AT, lanes: [2] }]);
  const v = RULES.MAX_V;
  // far before it: lands short, plain hop (and then slides into it: too early)
  const early = hopOver(track, RULES.HOP_TICKS + 6, v);
  assert.equal(early.air, RULES.HOP_TICKS);
  assert.equal(early.hits, 1, 'landed short: a hit');
  // close to it: the plain hop would come down over it; the air runs on a few ticks
  const lead = RULES.HOP_TICKS - 2;
  const late = hopOver(track, lead, v);
  const plainLand = AT - v * lead + v * RULES.HOP_TICKS;
  const clear = AT + landHalf(track.items[0]!) + RULES.SEAL_HALF + RULES.LAND_CLEAR;
  assert.ok(plainLand > AT - landHalf(track.items[0]!) && plainLand < clear);
  assert.equal(late.hits, 0);
  assert.equal(late.air, RULES.HOP_TICKS + Math.ceil((clear - plainLand) / v));
  // another lane: nothing under it, plain hop
  assert.equal(hopOver(track, 2, v, 4).air, RULES.HOP_TICKS);
});

test('a hop over a rolling snowball: no hit, and it never lands with the ball under it', () => {
  const roll = glacierRun.items.find((i) => i.roll !== undefined)!.roll!;
  const ball: TrackItem = { id: 0, kind: 'snowball', s: AT, lanes: [roll.fromLane, roll.toLane], roll };
  const track = only([ball]);
  for (let lead = 2; lead < RULES.HOP_TICKS; lead++) {
    for (const lane of [roll.fromLane, roll.toLane]) {
      const r = hopOver(track, lead, RULES.MAX_V, lane);
      assert.equal(r.hits, 0, `lead ${lead} lane ${lane}`);
    }
  }
  // landing check against where the ball is at the landing tick
  const st = hopRace(track);
  place(st, 0, AT - RULES.MAX_V * 2, roll.fromLane, RULES.MAX_V);
  step(st, [act(st, 0, 'hop')]);
  const x = seal(st, 0);
  while (x.airTicks > 0) step(st, []);
  const over = x.s - RULES.SEAL_HALF < AT + landHalf(ball) && x.s > AT - landHalf(ball);
  assert.ok(!over || Math.abs(sealLaneX(x) - moverLaneX(ball, st.tick)) >= RULES.MOVER_HIT_HALF, 'ball not under the seal');
});

test('a pillar cannot be hopped: a hop into one hits it', () => {
  const track = only([{ id: 0, kind: 'pillar', s: AT, lanes: [2] }]);
  for (const lead of [3, 10, 20]) assert.equal(hopOver(track, lead, RULES.MAX_V).hits, 1, `lead ${lead}`);
  // the lane beside it is free
  assert.equal(hopOver(track, 10, RULES.MAX_V, 3).hits, 0);
});

test('mega ramp flights on both tracks land clear of every obstacle and before the line, at any speed and lane', () => {
  for (const track of [glacierRun, iceCanyon]) {
    for (const ramp of track.items.filter((i) => i.kind === 'mega-ramp' && (i.route ?? 0) === 0)) {
      for (const lane of ramp.lanes) {
        for (const v of [200, 280, RULES.MAX_V, 360, RULES.BOOST_MAX_V, 440]) {
          const st = racing(1, 7, track);
          parkAll(st);
          place(st, 0, ramp.s - v * 2, lane, v);
          const x = seal(st, 0);
          let flew = false;
          for (let i = 0; i < 300 && !(flew && x.airTicks === 0); i++) {
            x.v = v; // hold the speed: the boost cap, a dash, a slingshot
            step(st, []);
            if (x.airTicks > 0) flew = true;
          }
          assert.ok(flew, `${track.id} ramp ${ramp.id}`);
          assert.ok(x.s < track.length, `${track.id} ramp ${ramp.id} v ${v}: landed past the line`);
          for (const it of track.items) {
            const half = landHalf(it);
            if (half === 0 || (it.route ?? 0) !== 0 || it.roll !== undefined || !it.lanes.includes(x.lane)) continue;
            const overIt = x.s > it.s - half && x.s - RULES.SEAL_HALF < it.s + half;
            assert.ok(!overIt, `${track.id} ramp ${ramp.id} lane ${lane} v ${v}: landed at ${x.s} on ${it.kind} at ${it.s}`);
          }
        }
      }
    }
  }
});
