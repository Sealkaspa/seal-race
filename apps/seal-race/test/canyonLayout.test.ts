/**
 * Ice Canyon landmark layout (src/render/props/canyonLayout.ts): every placement stays off the road and out of the
 * lanes (the arches, the bridges and their penguins only overhead, at least 6 m up), nothing cuts the chase camera's
 * view of the road ahead (the zigzags and the spiral included) or of the waterfall shortcut, nothing stands on the
 * shortcut, the dive holes stay clear, every group of boost pickups has a barrel, the shipwreck is in view for a
 * stretch, and the layout is the same every time (seeded).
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

const { buildTrackPath, frameAt, makeFrame, spansOf } = await import('../src/render/trackPath.ts');
const { iceCanyon } = await import('../src/game/sim.ts');
const { canyonLayout, pickupGroups, mainBoostPickups, roadHalf, band, MODEL_BOX, ARCH_DEPTH, BRIDGE_TOWER_X, bridgeDeckY } = await import('../src/render/props/canyonLayout.ts');
const { canyonViolations, canyonBoxes, canyonSightlines, blockedCanyon, nearBranch, overheadClear, hasGround, OVERHEAD_MIN, narwhalRoadGap, NARWHAL_GAP_MIN } = await import('../src/render/props/canyonLayoutCheck.ts');
const { narwhalArcAt, narwhalBoxes, terrainType, PLATFORM_TOP, NARWHAL_LEN } = await import('../src/render/props/canyonLayout.ts');
const { roadClearance } = await import('../src/render/props/glacierLayoutCheck.ts');

const data = JSON.parse(readFileSync(new URL('../src/tracks/ice-canyon.json', import.meta.url), 'utf8'));
const path = buildTrackPath(iceCanyon, data);
const layout = canyonLayout(path);
const kinds = Object.keys(layout).filter((k) => k !== 'narwhal') as Exclude<keyof typeof layout, 'narwhal'>[];
const overhead = new Set(['finishArch', 'straightArches', 'bridges', 'penguins']);

test('every kind is placed, in sensible (sparse) numbers', () => {
  assert.equal(layout.finishArch.length, 1);
  assert.equal(layout.straightArches.length, 1);
  assert.ok(layout.bridges.length >= 1 && layout.bridges.length <= 2, `bridges ${layout.bridges.length}`);
  assert.ok(layout.penguins.length >= 5 * layout.bridges.length, `penguins ${layout.penguins.length}`);
  assert.equal(layout.shipwreck.length, 1);
  assert.ok(layout.shipwreck[0]!.scale >= 20 && layout.shipwreck[0]!.scale <= 30, 'the wreck is 20-30 m long');
  assert.equal(layout.sealStatues.length, 3);
  const texts = layout.signposts.map((p) => p.text);
  for (const t of ['ZIGZAGS', 'DIVE HOLE', 'WATERFALL SHORTCUT', 'FINISH 500 m']) assert.ok(texts.includes(t), `signpost ${t}`);
  assert.ok(layout.chevrons.length >= 3);
  assert.ok(layout.crystals.length >= 8 && layout.crystals.length <= 30, `crystals ${layout.crystals.length}`);
  // puffins on some of the fence posts only (sparse: the canyon is narrow)
  assert.ok(layout.puffins.length >= 20 && layout.puffins.length <= 90, `puffins ${layout.puffins.length}`);
  assert.ok(layout.puffins.every((p) => p.onPost && p.scale >= 0.35 && p.scale <= 0.45));
});

test('no ground placement on the road or in the lanes; the overhead pieces at least 6 m over the road', () => {
  const lanesHalf = data.laneWidth * 2.5;
  for (const kind of kinds) {
    layout[kind].forEach((p, i) => {
      const boxes = canyonBoxes(kind, p);
      assert.deepEqual(roadClearance(path, boxes, roadHalf), [], `${kind}[${i}]`);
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
    if (!overhead.has(kind)) continue;
    layout[kind].forEach((p, i) => {
      const clear = overheadClear(path, kind, p);
      assert.ok(clear >= OVERHEAD_MIN, `${kind}[${i}] at s ${p.s.toFixed(0)}: ${clear.toFixed(2)} m over the road`);
    });
  }
});

test('the full check passes: road, lanes, chase camera (spiral and zigzags included), the shortcut, barrels', () => {
  assert.deepEqual(canyonViolations(path, layout), []);
});

test('the finish arch is the gate: its front face on the line, the road clear under it', () => {
  const a = layout.finishArch[0]!;
  const front = a.s - (a.scale * MODEL_BOX.finishArch[2] * ARCH_DEPTH) / 2;
  assert.ok(Math.abs(front - path.length) < 0.5, `front at ${front}`);
  assert.ok(Math.abs(a.lat) < 0.01);
  const [left, right] = canyonBoxes('finishArch', a).filter((b) => !b.overhead);
  const f = frameAt(path, a.s, makeFrame());
  const latOf = (c: number[]) => ((c[0]! - f.p.x) * f.r.x + (c[2]! - f.p.z) * f.r.z) / Math.hypot(f.r.x, f.r.z);
  for (const b of [left!, right!]) assert.ok(Math.abs(latOf(b.c)) - b.hx >= roadHalf(path, a.s) + 0.3, 'pillars off the road');
  // the straight's arch clear of the mega ramp's air (the ramp and 60 m after it)
  const ramp = iceCanyon.items.filter((it) => it.kind === 'mega-ramp' && !(it.route ?? 0)).map((it) => it.s / 1000);
  for (const s of layout.straightArches.map((p) => p.s)) for (const r of ramp) assert.ok(s < r - 8 || s > r + 60, `arch at ${s} vs ramp at ${r}`);
});

test('the bridges span the gorge: towers in the walls, deck over the road, penguins on the deck', () => {
  for (const b of layout.bridges) {
    const kind = spansOf(path, 'canyon').find((sp) => b.s >= sp.from && b.s < sp.to);
    assert.ok(kind, `bridge at ${b.s} is over a canyon gorge`);
    for (const side of [-1, 1] as const) {
      // the tower's inner face is beyond the shoulder's end (in the wall), on both sides
      assert.ok(BRIDGE_TOWER_X * b.scale > band(path, b.s, side)[1], `tower in the wall at ${b.s}`);
    }
  }
  for (const p of layout.penguins) {
    const b = layout.bridges.find((x) => x.s === p.s)!;
    assert.ok(b, 'a penguin belongs to a bridge');
    const c = Math.cos(b.rotY), s = Math.sin(b.rotY);
    const dx = p.pos[0] - b.pos[0], dz = p.pos[2] - b.pos[2];
    const lx = (c * dx - s * dz) / b.scale, lz = (s * dx + c * dz) / b.scale;
    assert.ok(Math.abs(lx) <= 0.32 && Math.abs(lz) <= 0.08, `penguin on the deck (${lx.toFixed(2)}, ${lz.toFixed(2)})`);
    assert.ok(Math.abs(p.pos[1] - (b.pos[1] + bridgeDeckY(lx) * b.scale)) < 0.15, 'standing on the deck');
  }
});

test('the shipwreck is in the chase camera\'s view for a stretch of the lake', () => {
  const w = layout.shipwreck[0]!;
  const f = makeFrame();
  let seen = 0;
  for (let s = w.s - 160; s < w.s; s += 2) {
    frameAt(path, s, f);
    const dx = w.pos[0] - f.p.x, dz = w.pos[2] - f.p.z;
    const d = Math.hypot(dx, dz);
    const ang = Math.acos((dx * f.t.x + dz * f.t.z) / (d * Math.hypot(f.t.x, f.t.z)));
    if (d < 170 && ang < 0.55) seen += 2;
  }
  assert.ok(seen >= 60, `in view for ${seen} m`);
  // locked in the lake ice beside the road, not on it
  assert.ok(Math.abs(w.lat) > roadHalf(path, w.s) + 8);
});

test('every group of main-route boost pickups with ground beside it has a barrel; the pickups are the sim\'s', () => {
  const groups = pickupGroups(path);
  for (const g of groups) {
    if (!hasGround(path, (g[0]!.s + g[g.length - 1]!.s) / 2)) continue;
    assert.ok(layout.fishBarrels.some((b) => b.s >= g[0]!.s - 14 && b.s <= g[g.length - 1]!.s + 14), `group at ${g[0]!.s}`);
  }
  // at most two barrels a group (sparse), never in a lane
  assert.ok(layout.fishBarrels.length <= groups.length * 2);
  for (const b of layout.fishBarrels) assert.ok(Math.abs(b.lat) > roadHalf(path, b.s) + 0.3);
  const main = iceCanyon.items.filter((i) => (i.kind === 'fish' || i.kind === 'teal-fish') && !(i.route ?? 0)).length;
  assert.equal(mainBoostPickups(path).length, main + (iceCanyon.catchupFish ?? []).filter((c) => !(c.route ?? 0)).length);
});

test('the dive holes and the waterfall shortcut stay readable', () => {
  // nothing within 20 m before a dive hole on the road's own sightlines (the full check covers the view); and nothing
  // standing on or beside the shortcut's causeway
  for (const kind of kinds) layout[kind].forEach((p, i) => assert.equal(nearBranch(path, canyonBoxes(kind, p)), false, `${kind}[${i}]`));
  const pool = (s: number) => path.branches.some((b) => b.kind === 'waterfall' && s > b.fromS - 6 && s < b.toS + 6);
  for (const kind of kinds) {
    for (const p of layout[kind]) if (pool(p.s)) assert.ok(!(p.lat > 0 && Math.abs(p.lat) < 30), `${kind} at s ${p.s.toFixed(0)} by the shortcut`);
  }
});

test('the layout is deterministic', () => {
  const again = canyonLayout(buildTrackPath(iceCanyon, data));
  assert.deepEqual(JSON.parse(JSON.stringify(again)), JSON.parse(JSON.stringify(layout)));
});

test('the checks catch a low bridge, a prop on the shortcut and one in the spiral\'s view', () => {
  const set = canyonSightlines(path);
  // a bridge 3 m over the gorge road
  const b = layout.bridges[0]!;
  const low = { ...b, pos: [b.pos[0], b.pos[1] - 4, b.pos[2]] as [number, number, number] };
  assert.ok(roadClearance(path, canyonBoxes('bridges', low), roadHalf).some((v) => v.startsWith('overhead')));
  // a barrel on the waterfall shortcut's causeway
  const br = path.branches.find((x) => x.kind === 'waterfall')!;
  const f = frameAt(path, br.id * 10000 + br.length / 2, makeFrame());
  const onCut = { pos: [f.p.x + f.r.x * br.latC, f.p.y, f.p.z + f.r.z * br.latC] as [number, number, number], rotY: 0, scale: 0.9, s: (br.fromS + br.toS) / 2, lat: br.latC };
  assert.ok(nearBranch(path, canyonBoxes('fishBarrels', onCut)));
  // a 5 m crystal on the spiral's inside lip hides the road round the bend
  const zig = spansOf(path, 'zigzag')[1]!;
  const s = (zig.from + zig.to) / 2;
  const g = frameAt(path, s, makeFrame());
  const inside = Math.sign(path.curv[Math.round((s - path.s0) / path.step)] ?? 1) || 1; // curvature > 0: turning right
  const lip = { pos: [g.p.x + g.r.x * 8 * inside, g.p.y, g.p.z + g.r.z * 8 * inside] as [number, number, number], rotY: 0, scale: 5, s, lat: 8 * inside };
  assert.notEqual(blockedCanyon(set, canyonBoxes('crystals', lip)), null);
});

test('the narwhal leaps out of an ice hole in the lake beside the road, ahead of the player, never over the road', () => {
  assert.equal(layout.narwhal.length, 1);
  const n = layout.narwhal[0]!;
  assert.ok(NARWHAL_LEN >= 5 && NARWHAL_LEN <= 6, 'about 5-6 m with the tusk');
  // on the frozen lake, both holes on the lake ice
  const lake = spansOf(path, 'lake')[0]!;
  assert.ok(n.crossS > lake.from && n.crossS < lake.to);
  const side = (Math.sign(n.lat) || 1) as -1 | 1;
  assert.equal(terrainType(path, n.crossS, side), 'lake');
  assert.equal(layout.iceHoles.length, 2);
  // its body stays beyond the road edge by NARWHAL_GAP_MIN all through the leap, and the arc tops out over the ice
  assert.ok(narwhalRoadGap(path, n) >= NARWHAL_GAP_MIN, `gap ${narwhalRoadGap(path, n)}`);
  assert.deepEqual(roadClearance(path, narwhalBoxes(n), roadHalf), []);
  assert.equal(blockedCanyon(canyonSightlines(path), narwhalBoxes(n)), null);
  assert.ok(Math.abs(narwhalArcAt(n, 0.5)[1] - (n.water + n.apexH)) < 0.01 && n.apexH >= 4);
  assert.ok(narwhalArcAt(n, 0)[1] < n.water && narwhalArcAt(n, 1)[1] < n.water, 'from and back under the ice');
  // triggered by the player's own distance, once, ahead of the apex; the tease before it
  assert.ok(n.teaseS < n.triggerS && n.triggerS < n.crossS - n.leadM);
  assert.ok(n.leadM >= 20 && n.leadM <= 60);
});

test('the ice platforms: perches on the lake ice or set into the gorge walls, with penguins on their slabs', () => {
  assert.ok(layout.platforms.length >= 3 && layout.platforms.length <= 8, `platforms ${layout.platforms.length}`);
  for (const p of layout.platforms) {
    const side = (Math.sign(p.lat) || 1) as -1 | 1;
    const type = terrainType(path, p.s, side);
    assert.ok(type === 'lake' || type === 'wall', `platform at ${p.s.toFixed(0)} on ${type}`);
    assert.ok(Math.abs(p.lat) > roadHalf(path, p.s) + 3, 'off the road and its curb');
  }
  // one beside the narwhal's launch hole
  const n = layout.narwhal[0]!;
  assert.ok(layout.platforms.some((p) => Math.hypot(p.pos[0] - n.launch[0], p.pos[2] - n.launch[2]) < 14), 'a perch by the narwhal hole');
  assert.ok(layout.perchPenguins.length >= 2 * layout.platforms.length);
  for (const q of layout.perchPenguins) {
    const p = layout.platforms.find((x) => x.s === q.s && x.lat === q.lat)!;
    assert.ok(p, 'a penguin belongs to a platform');
    assert.ok(Math.abs(q.pos[1] - (p.pos[1] + PLATFORM_TOP * p.scale)) < 0.2, 'standing on the slab');
  }
});
