# Game design

The rules below are what `packages/seal-race-sim` does. That package is the referee: every number that can change a
result is an integer (millimetres, ticks, mm per tick, and accelerations in mm/tick² × 1000), and the tuning constants
are in [`packages/seal-race-sim/src/rules.ts`](../packages/seal-race-sim/src/rules.ts) (`RULES`). Real units below
assume 60 ticks per second.

## Race flow

| Phase | Length | Notes |
| --- | --- | --- |
| countdown | 180 ticks (3 s, 3-2-1) | seals sit on their pods; inputs are ignored; moving items already move |
| racing | until everyone finishes | ends when every seal has finished, 30 s after the first human finished (`FINISH_WINDOW_TICKS`), or at the 180 s hard cap |
| finished | – | seals still racing are DNF, ranked behind every finisher by distance, then seat |

A seal's race time is `(finishTick + 1 − 180) / 60` seconds: the clock starts at the green light.

Ten seals race (`SEATS`) on five lanes (`LANES`). Lanes are 1.8 m apart in the renderer; the sim only knows lane
indexes and the progress of a lane change.

### Order inside one tick

1. Inputs are sorted by seat, then by action (`left, right, boost, dive, hop, train-on, train-off, throw`); duplicates
   are dropped. Lane changes and bumps resolve here, one seat at a time.
2. Catch-up levels, drafting and Seal Train links come from the positions at the start of the tick.
3. Physics runs seat by seat: timers, speed, lane progress, movement, items crossed, the finish line. Pickups crossed
   during the tick are settled after every seal has moved.
4. Places for this tick's finishers come from the exact crossing time (cross-multiplied, no division); ties go to the
   lower seat.
5. The tick advances and the end of the race is checked.

`step(state, inputs)` applies the inputs it is given to the current tick. An input log stamps each input with
`state.tick` when `step` runs, and `replay` groups the log by that field.

## Speed

Each tick: `v += slope + push + bonuses − v² / 80`, then the cap. A sub-unit remainder is kept so small accelerations
add up exactly.

| Quantity | Sim value | Real units |
| --- | --- | --- |
| Push (always on while not stunned) | 500 | 1.8 m/s² |
| Drag | v² / 80 | terminal speed depends on the slope |
| Top speed | 325 mm/tick | 19.5 m/s |
| Above the cap | 1/16 of the excess lost per tick | |

## Abilities

| Ability | Key | Rule |
| --- | --- | --- |
| Boost | ↑ / W | spends one charge: 5 s of +3600 push and a 400 mm/tick (24 m/s) cap |
| Lane change | ← → / A D | 12 ticks (200 ms); a seal counts in the new lane past the halfway point; one more press can be queued |
| Belly Bump | (lane change) | starting a change into a lane where another seal is within 1.2 m shoves it one lane on and slows it |
| Drafting | – | up to 3 m directly behind a seal in the same lane: +240 push and +8 mm/tick on the cap |
| Seal Train | hold Shift | links to a seal up to 5.5 m ahead within one lane; the follower tucks into its lane, holds about 3.4 m behind and gains up to +7 % top speed, the leader a little pull; releasing after 2 s linked slingshots (0.7 s at up to 365 mm/tick). Never beats boosting |
| Hop | Space | a short airborne hop (0.45 s) that clears ground items and other seals; 1.2 s cooldown |
| Tricks | arrow keys in the air | off a ramp: corkscrews, flips and barrel rolls; landed early enough they pay a burst on landing; off a mega ramp up to 3 can chain into a combo; a late trick wipes out |
| Dive | ↓ / S | Ice Canyon only: within 8 m before a dive hole, in its lane, the seal drops into the underwater route |
| Throw | E (with a snowball) | lobs a held snowball about 25 m ahead; the first seal it hits is stunned briefly and its boost paused |

### Boost charges

Seals hold 0 to 3 charges and start full. A golden fish is one part of a charge (15 parts make a charge); a teal fish
is a full charge plus a free 0.8 s boost. A fish taken at 3 charges still counts but its charge is lost. Taken fish
come back after one second, so the leaders cannot strip a line bare.

### Interactions

- **Train streak:** time two seals spend linked as a pair adds up; both earn charge parts (capped per race). A
  slingshot that passes its leader rewards the leader too.
- **Targeted bump:** a faster seal bumping a rival level with or just ahead of it knocks charge parts loose; they drop
  ahead in the victim's lane as a fish anyone can take.
- **Revenge:** bumping back the seal that bumped you last gives a short mini-boost.

### Catch-up and coins

- **Catch-up fish** are extra golden fish placed along each track, each with a tier. A seal sees the tiers up to its
  catch-up level, which grows with its gap behind the leader once the leader has covered half the track; the front
  half of the field gets none. The best racer still wins.
- **Kaspa coins** line both tracks: a tiny speed bonus and a count shown in the HUD and on the leaderboards.

### Final sprint DAG storm

Once, when the leader comes within 150 m of the finish, the storm shows for 15 s and every seal in the back half of
the field gets one storm charge. A storm boost that brings its seal level with the leader loses its extra speed, so it
can carry a seal up to second but never into first.

## Obstacles and surfaces

Ice blocks, snowballs (some rolling across lanes), logs, icicles, ice chunks and pillars stun on contact (1 s, keeping
30 % of speed). Mirror ice delays steering. Ramps give air and a small speed bonus; dash panels give a short burst.
Hops and air clear what is under them.

## Tracks

| Track | Length | Sections |
| --- | --- | --- |
| Glacier Run | 1,718 m | start, downhill, hairpin, obstacles, fish river, tunnel, three S-bends, ice field, bonus split, straight, finish |
| Ice Canyon | 1,667 m | start, three canyons, six zigzag switchbacks, obstacles, the frozen lake with two dive tubes, the waterfall bend with its shortcut, two fish sections, two pillar sections, straight, finish |

Both tracks take about 80 s for a skilled racer and about 90 s for an average one. Track definitions are in
`packages/seal-race-sim/src/tracks/`; the presentation-only fields (turn, bank, drop, spline shape) are read by the
client to build the 3-D course and never affect a result.

Ice Canyon has routes: branches off the main track (the dive tubes under the lake and the shortcut behind the
waterfall). A seal on a branch carries its progress along that branch; `routeMainS` maps it back to the main track.

## Bots

Bots are test fillers: they fill empty seats in private rooms (when the host wants them), in Quick Race rooms and in
offline practice, and they are labelled as bots. A bot's inputs are a pure function of the race state and its seed
(`botInputs`), so every client computes them locally. `expertInputs` drives the skilled profile used in tests and
tuning.

## Determinism

- `hashState` covers every field that can change a result.
- `cloneRace`, `copyRaceInto`, `raceSnapshot` and `restoreRace` copy the state exactly (rollback and resync).
- `replay(config, inputs)` reproduces a race bit for bit; the tests replay races on both tracks and compare hashes,
  and `forbidden.test.ts` scans the source for floating-point maths, clocks and engine randomness.
- `simFingerprint()` (in `@kasseal/seal-race-net`) hashes the protocol version, the rules, the tracks and a short
  fixed bot race per track, so a client with different physics is told to reload.

## Tuning tools

```sh
pnpm -C packages/seal-race-sim race-length           # finish times per driver profile and track (40 seeds)
cd packages/seal-race-sim
node --experimental-strip-types tools/balance.ts 200                      # catch-up fish and coins in all-bot fields
node --experimental-strip-types tools/winner.ts 200 all "STORM_DIST=0" "" # does a rule change who wins?
```
