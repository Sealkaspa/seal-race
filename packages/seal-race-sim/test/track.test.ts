import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LANES, SEATS, glacierRun, isObstacle } from '../src/index.ts';

test('Glacier Run: sections in the planned order (90 s layout) and lengths add up', () => {
  assert.deepEqual(
    glacierRun.sections.map((s) => s.kind),
    ['start', 'downhill', 'hairpin', 'obstacles', 'fish', 'fish', 'tunnel', 'sbends', 'sbends', 'sbends', 'icefield', 'bonus', 'straight', 'finish'],
  );
  // The S-bends alternate.
  const sb = glacierRun.sections.filter((s) => s.kind === 'sbends');
  for (let i = 1; i < sb.length; i++) assert.ok((sb[i]?.turnDeg ?? 0) * (sb[i - 1]?.turnDeg ?? 0) < 0, 'S-bends alternate');
  // The fish river is an S: two consecutive fish sections that turn opposite ways.
  const fish = glacierRun.sections.filter((s) => s.kind === 'fish');
  assert.equal(fish.length, 2);
  assert.ok((fish[0]?.turnDeg ?? 0) * (fish[1]?.turnDeg ?? 0) < 0, 'opposite turns');
  assert.equal(glacierRun.length, glacierRun.sections.reduce((a, s) => a + s.length, 0));
  const hairpin = glacierRun.sections.find((s) => s.kind === 'hairpin');
  assert.ok(hairpin && Math.abs(hairpin.turnDeg) >= 170);
  for (const s of glacierRun.sections) {
    for (const v of [s.length, s.slope, s.turnDeg, s.bankDeg, s.drop, s.flatStart ?? 0, s.flatEnd ?? 0]) {
      assert.ok(Number.isSafeInteger(v));
    }
    assert.ok((s.flatStart ?? 0) + (s.flatEnd ?? 0) < s.length);
  }
});

test('items: ids are indices, in s order, valid lanes, on the track', () => {
  let prev = -1;
  glacierRun.items.forEach((item, i) => {
    assert.equal(item.id, i);
    assert.ok(item.s >= prev);
    prev = item.s;
    assert.ok(item.s > 0 && item.s < glacierRun.length);
    assert.ok(item.lanes.length >= 1);
    for (const l of item.lanes) assert.ok(Number.isInteger(l) && l >= 0 && l < LANES);
  });
  const kinds = new Set(glacierRun.items.map((i) => i.kind));
  for (const k of ['fish', 'teal-fish', 'ice-block', 'snowball', 'log', 'mega-ramp', 'mirror-ice', 'ice-chunk']) assert.ok(kinds.has(k as never), k);
  const teal = glacierRun.items.filter((i) => i.kind === 'teal-fish').length;
  assert.ok(teal >= 1 && teal <= 3);
  for (const log of glacierRun.items.filter((i) => i.kind === 'log')) assert.equal(log.lanes.length, 2);
  for (const ice of glacierRun.items.filter((i) => i.kind === 'mirror-ice')) assert.equal(ice.lanes.length, 1, 'one lane per patch');
});

test('rolling items: at least one in the obstacle stretch; lanes list its whole swept path', () => {
  let start = 0;
  let obsFrom = 0;
  let obsTo = 0;
  for (const sec of glacierRun.sections) {
    if (sec.kind === 'obstacles') {
      obsFrom = start;
      obsTo = start + sec.length;
    }
    start += sec.length;
  }
  const rollers = glacierRun.items.filter((i) => i.roll !== undefined);
  assert.ok(rollers.some((i) => i.kind === 'snowball' && i.s >= obsFrom && i.s < obsTo));
  for (const item of rollers) {
    const r = item.roll;
    assert.ok(r);
    assert.ok(r.period > 0 && r.period % 2 === 0 && Number.isSafeInteger(r.phase));
    const lo = Math.min(r.fromLane, r.toLane);
    const hi = Math.max(r.fromLane, r.toLane);
    assert.ok(lo >= 0 && hi < LANES);
    const swept: number[] = [];
    for (let l = lo; l <= hi; l++) swept.push(l);
    assert.deepEqual([...item.lanes].sort(), swept);
  }
});

test('never an impossible wall: obstacles (rollers by their swept path) within any 6 m window leave a lane clear', () => {
  const hazards = glacierRun.items.filter(isObstacle);
  for (const h of hazards) {
    const blocked = new Set<number>();
    for (const o of hazards) if (o.s >= h.s && o.s < h.s + 6000) for (const l of o.lanes) blocked.add(l);
    assert.ok(blocked.size < LANES, `wall at ${h.s}`);
  }
});

test('SEATS (10) spawn slots, two rows of five (one pod per lane), no two seals on the same spot', () => {
  assert.equal(SEATS, 10);
  assert.equal(glacierRun.spawnSlots.length, SEATS);
  const spots = new Set(glacierRun.spawnSlots.map((p) => `${p.lane}:${p.s}`));
  assert.equal(spots.size, SEATS);
  for (const row of [0, 1]) {
    const r = glacierRun.spawnSlots.filter((p) => p.row === row);
    assert.equal(r.length, LANES);
    assert.deepEqual(r.map((p) => p.lane).sort(), [0, 1, 2, 3, 4]);
    assert.deepEqual(r.map((p) => p.pod).sort(), [0, 1, 2, 3, 4]);
  }
  const first = glacierRun.items[0];
  for (const p of glacierRun.spawnSlots) assert.ok(p.s >= 0 && first !== undefined && p.s < first.s);
});
