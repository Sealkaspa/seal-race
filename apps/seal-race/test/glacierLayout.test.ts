/**
 * Glacier Run landmark layout (src/render/props/glacierLayout.ts): every placement stays off the road and out of
 * the lanes (the arches only overhead, high enough), nothing cuts the chase camera's view of the road ahead, the
 * orca's arc clears the road by 6 m or more, every boost pickup has a barrel group beside it, and the layout is
 * the same every time (seeded).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { readFileSync } from 'node:fs';

// the render modules import each other without file extensions (the bundler's style): resolve them to .ts here
const hook = `
export async function resolve(spec, ctx, next) {
  if ((spec.startsWith('./') || spec.startsWith('../')) && !/\\.[a-z]+$/i.test(spec)) {
    try { return await next(spec + '.ts', ctx); } catch {}
  }
  return next(spec, ctx);
}`;
register('data:text/javascript,' + encodeURIComponent(hook));

const { buildTrackPath, frameAt, makeFrame } = await import('../src/render/trackPath.ts');
const { glacierRun } = await import('../src/game/sim.ts');
const { glacierLayout, boostPickups, roadHalf, orcaArcAt, MODEL_BOX } = await import('../src/render/props/glacierLayout.ts');
const { layoutViolations, placementBoxes, roadClearance, OVERHEAD_MIN } = await import('../src/render/props/glacierLayoutCheck.ts');
const { sideTerrainAt } = await import('../src/render/terrain/glacier.ts');

const data = JSON.parse(readFileSync(new URL('../src/tracks/glacier-run.json', import.meta.url), 'utf8'));
const path = buildTrackPath(glacierRun, data);
const layout = glacierLayout(path);

test('every kind is placed, in sensible numbers', () => {
  assert.equal(layout.finishArch.length, 1);
  assert.ok(layout.straightArches.length >= 1 && layout.straightArches.length <= 2);
  assert.ok(layout.grandstands.length >= 2);
  assert.ok(layout.crystals.length >= 30 && layout.crystals.length <= 60, `crystals ${layout.crystals.length}`);
  assert.equal(layout.sealStatues.length, 3);
  assert.ok(layout.signposts.length >= 5 && layout.signposts.every((p) => typeof p.text === 'string' && p.text.length > 0));
  assert.ok(layout.chevrons.length >= 15);
  assert.equal(layout.lighthouse.length, 1);
  assert.equal(layout.orca.length, 1);
  // puffins: on the fence posts every few posts, plus small groups near the finish, 0.35-0.45 m
  const onPost = layout.puffins.filter((p) => p.onPost), onBank = layout.puffins.filter((p) => !p.onPost);
  assert.ok(onPost.length >= 60, `puffins on posts ${onPost.length}`);
  assert.ok(onBank.length >= 6 && onBank.every((p) => p.s > path.length - 80 && p.s < path.length + 30));
  assert.ok(layout.puffins.every((p) => p.scale >= 0.35 && p.scale <= 0.45));
  // frozen waterfalls: 1-2, 15-25 m wide, set into the bank (front facing the road)
  assert.ok(layout.waterfall.length >= 1 && layout.waterfall.length <= 2);
  assert.ok(layout.waterfall.every((p) => p.scale >= 15 && p.scale <= 25));
  // three crystal sizes (about 1, 2.5 and 5 m)
  for (const [lo, hi] of [[0.8, 1.2], [2.1, 2.9], [4.2, 5.8]]) assert.ok(layout.crystals.some((p) => p.scale >= lo! && p.scale <= hi!), `a crystal of ${lo}-${hi} m`);
});

test('no placement on the road or in the lanes; the arches only overhead, at least 6 m up', () => {
  const lanesHalf = data.laneWidth * 2.5;
  for (const kind of Object.keys(layout) as (keyof typeof layout)[]) {
    if (kind === 'orca' || kind === 'orcaPool') continue;
    layout[kind].forEach((p, i) => {
      const boxes = placementBoxes(kind, p);
      assert.deepEqual(roadClearance(path, boxes, roadHalf), [], `${kind}[${i}]`);
      // and directly: the near side of a ground box is beyond the lane corridor
      // (the box corners measured across the road at the placement's own s)
      const f = frameAt(path, p.s, makeFrame());
      const rn = Math.hypot(f.r.x, f.r.z);
      for (const b of boxes) {
        if (b.overhead) continue;
        const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
        for (const [lx, lz] of [[-b.hx, -b.hz], [-b.hx, b.hz], [b.hx, -b.hz], [b.hx, b.hz]] as const) {
          const x = b.c[0] + c * lx + s * lz, z = b.c[2] - s * lx + c * lz;
          const lat = ((x - f.p.x) * f.r.x + (z - f.p.z) * f.r.z) / rn;
          assert.ok(Math.abs(lat) > lanesHalf + 0.5, `${kind}[${i}] corner at lat ${lat.toFixed(2)}`);
        }
      }
    });
  }
  for (const a of [...layout.finishArch, ...layout.straightArches]) {
    const crown = placementBoxes('finishArch', a).find((b) => b.overhead)!;
    const f = frameAt(path, a.s, makeFrame());
    assert.ok(crown.y0 - f.p.y >= OVERHEAD_MIN, `arch at ${a.s}: crown ${(crown.y0 - f.p.y).toFixed(1)} m up`);
    assert.ok(crown.hx >= roadHalf(path, a.s) + 1.5, `arch at ${a.s}: opening ${crown.hx.toFixed(1)} m half`);
  }
});

test('the finish arch stands at the line, its front face on it', () => {
  const a = layout.finishArch[0]!;
  const front = a.s - (a.scale * MODEL_BOX.finishArch[2]) / 2;
  assert.ok(Math.abs(front - path.length) < 0.5, `front at ${front}`);
  assert.ok(a.scale * 0.273 * 2 >= 14.5, 'about 15 m clear');
});

test('the full check passes: road, lanes, chase camera sightlines, orca arc, barrels', () => {
  assert.deepEqual(layoutViolations(path, layout, roadHalf), []);
});

test('every boost pickup has a barrel group of 2-3 beside it, on a bank, never in a lane', () => {
  const pickups = boostPickups(path);
  assert.ok(pickups.length >= 60, `${pickups.length} pickups`);
  for (const p of pickups) {
    const near = layout.fishBarrels.filter((b) => Math.abs(b.s - p.s) <= 14);
    assert.ok(near.length >= 2, `pickup at ${p.s}: ${near.length} barrels`);
    for (const b of near) assert.ok(Math.abs(b.lat) > roadHalf(path, b.s) + 0.3, `barrel at ${b.s} lat ${b.lat}`);
  }
  // the pickups themselves are the sim's (glacierRun), untouched: 52 fish and teal fish + 13 catch-up fish
  assert.equal(pickups.length, glacierRun.items.filter((i) => i.kind === 'fish' || i.kind === 'teal-fish').length + (glacierRun.catchupFish?.length ?? 0));
});

test('chevrons stand on the outside of their bend and point the way it turns', () => {
  for (const c of layout.chevrons) {
    const sp = path.spans.find((x) => c.s >= x.from && c.s < x.to)!;
    const turn = Math.sign(sp.turnDeg);
    assert.equal(Math.sign(c.lat), -turn, `chevron at ${c.s}`);
    assert.equal(!!c.mirror, turn < 0);
  }
  assert.ok(layout.chevrons.filter((c) => path.spans.find((x) => c.s >= x.from && c.s < x.to)!.kind === 'hairpin').length >= 4);
});

test('the orca jumps over the road from water to water, at least 6 m above it, seen 40-80 m ahead', () => {
  const o = layout.orca[0]!;
  assert.ok(o.minClear >= OVERHEAD_MIN, `min clear ${o.minClear}`);
  assert.ok(o.apexH >= 8 && o.apexH <= 10);
  assert.ok(o.leadM >= 40 && o.leadM <= 80);
  assert.ok(o.triggerS < o.crossS - o.leadM);
  // the river is on both banks at the crossing (no pool needed), or a pool stands in for it
  for (const side of [-1, 1]) assert.ok(sideTerrainAt(path, o.crossS, side)?.type === 'river' || layout.orcaPool.length > 0);
  // ends in the water, off the road; the middle over the road
  const f = frameAt(path, o.crossS, makeFrame());
  const latOf = (p: number[]) => ((p[0]! - f.p.x) * f.r.x + (p[2]! - f.p.z) * f.r.z) / Math.hypot(f.r.x, f.r.z);
  assert.ok(latOf(o.launch) < -(roadHalf(path, o.crossS) + 3) && latOf(o.land) > roadHalf(path, o.crossS) + 3);
  assert.ok(Math.abs(latOf(orcaArcAt(o, 0.5))) < 2);
});

test('the layout is deterministic', async () => {
  const again = glacierLayout(buildTrackPath(glacierRun, data));
  assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(layout)));
});

test('the checks catch a prop on the road and one in the camera view', async () => {
  const { blockedSightline, cameraSightlines } = await import('../src/render/props/glacierLayoutCheck.ts');
  const f = frameAt(path, 600, makeFrame());
  const onRoad = { pos: [f.p.x + f.r.x * 4, f.p.y, f.p.z + f.r.z * 4] as [number, number, number], rotY: 0, scale: 0.9, s: 600, lat: 4 };
  assert.ok(roadClearance(path, placementBoxes('fishBarrels', onRoad), roadHalf).length > 0);
  // a 5 m crystal on the inside shoulder of the hairpin hides the road beyond the bend
  const g = frameAt(path, 216, makeFrame());
  const inside = { pos: [g.p.x + g.r.x * 9, g.p.y, g.p.z + g.r.z * 9] as [number, number, number], rotY: 0, scale: 5, s: 216, lat: 9 };
  assert.notEqual(blockedSightline(cameraSightlines(path, roadHalf), placementBoxes('crystals', inside)), null);
});
