/**
 * Quick Race arrival simulation, in process on
 * simulated time: the real RoomManager and matchmaker, stub races of 85–110 s,
 * players arriving as a Poisson process. Deterministic (seeded).
 *
 * Behaviour: 10 % cancel at a random moment before their first race, 5 % drop
 * while waiting (half of those resume 2–15 s later), 30 % leave after each race.
 * Optional: a share of players presses "Start now" when it is offered.
 *
 * Asserts: no room over 10; nobody waits more than 60 s (press → raceLoad) while
 * the server is below its cap; every room starts or closes empty; at most 2
 * rooms filling at once below the cap. Prints wait p50/p90, humans per race,
 * fill rate and room counts per arrival rate.
 *
 *   node --experimental-strip-types scripts/mm-sim.ts [rates=1,5,15,60,300] [hours=2] [startNowShare=0] [seed=1]
 * Settings come from the environment like the server's (SEAL_RACE_PUB_*), e.g. SEAL_RACE_PUB_MERGE_MAX=0 turns merging off.
 */
import { MAX_PLAYERS, PROTOCOL_VERSION, simFingerprint } from '@kasseal/seal-race-net';
import type { ClientMsg, RoomView, ServerMsg } from '@kasseal/seal-race-net';
import { loadConfig } from '../src/config.ts';
import { RoomManager } from '../src/rooms.ts';
import type { Conn } from '../src/rooms.ts';
import { stubRaces } from '../test/stubRace.ts';

const [ratesArg = '1,5,15,60,300', hoursArg = '2', snArg = '0', seedArg = '1'] = process.argv.slice(2);
const RATES = ratesArg.split(',').map(Number);
const SIM_MS = Number(hoursArg) * 3_600_000;
const START_NOW_SHARE = Number(snArg);
const STEP_MS = 100;
const FP = simFingerprint();

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pct = (xs: number[], p: number) => {
  if (!xs.length) return NaN;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

interface SimPlayer {
  n: number;
  ip: string;
  conn: Conn;
  inbox: ServerMsg[];
  pressAt: number;
  /** null until the first raceLoad. */
  firstLoadAt: number | null;
  roomCode: string | null;
  token: string | null;
  gone: boolean;
  cancelAt: number | null;
  dropAt: number | null;
  resumeAt: number | null;
  pressesStartNow: boolean;
  /** Waited while the server was at its cap at some point. */
  sawCap: boolean;
  /** Last room view, and the Start-now offer already answered (its startNowAt). */
  view: RoomView | null;
  pressedFor: number;
  dropped: boolean;
}

function run(ratePerMin: number, seed: number) {
  const rnd = mulberry32(seed * 1000 + ratePerMin);
  let now = 1_000;
  const cfg = {
    ...loadConfig(process.env), metricsPort: null, joinBurst: 1_000_000, createBurst: 1_000_000,
  };
  const mgr = new RoomManager(cfg, () => now, undefined, () => 1, stubRaces(() => 85_000 + Math.floor(rnd() * 25_000)));
  const players: SimPlayer[] = [];
  const live = new Set<SimPlayer>();
  const send = (p: SimPlayer, m: ClientMsg) => mgr.handle(p.conn, m);
  const mkConn = (p: SimPlayer): Conn => {
    const c: Conn = { ip: p.ip, send: (m) => { if (p.conn === c) p.inbox.push(m); } };
    return c;
  };

  // results
  const waits: number[] = [];
  const waitsCapped: number[] = [];
  const waitsDropped: number[] = [];
  const humansPerRace: number[] = [];
  const raceSeen = new Set<string>();
  const roomsSamples: number[] = [];
  const fillingMax = { belowCap: 0, any: 0 };
  let maxRooms = 0, maxPlayersInRoom = 0, maxWaitlist = 0, cancels = 0, drops = 0, resumes = 0, leaves = 0;
  const violations: string[] = [];
  const seenRooms = new Map<string, { opened: number; started: boolean }>();

  let nextArrival = now + (-Math.log(1 - rnd()) * 60_000) / ratePerMin;
  const end = now + SIM_MS;
  const capAt = cfg.maxRooms;

  function depart(p: SimPlayer, how: 'cancel' | 'leave' | 'drop'): void {
    if (p.gone) return;
    p.gone = true;
    live.delete(p);
    if (how === 'cancel') send(p, { t: 'cancel' });
    else if (how === 'leave') send(p, { t: 'leave' });
  }

  function handleInbox(p: SimPlayer): void {
    while (p.inbox.length) {
      const m = p.inbox.shift()!;
      switch (m.t) {
        case 'joined': p.roomCode = m.room.code; p.token = m.you.token; p.view = m.room; break;
        case 'raceLoad':
          if (p.firstLoadAt === null) {
            p.firstLoadAt = now;
            const w = (now - p.pressAt) / 1000;
            // a player who lost the connection may miss a start and race the next one: counted apart
            (p.sawCap ? waitsCapped : p.dropped ? waitsDropped : waits).push(w);
            if (!p.sawCap && !p.dropped && w > cfg.pub.hardMs / 1000 + STEP_MS / 1000) violations.push(`player ${p.n} waited ${w.toFixed(1)} s below the cap`);
          }
          { const k = `${p.roomCode}:${m.race.id}`; if (!raceSeen.has(k)) { raceSeen.add(k); humansPerRace.push(m.race.humans.length); } }
          send(p, { t: 'loaded', race: m.race.id });
          break;
        case 'raceStart':
          // one key press per race (an idle player is removed after two)
          send(p, { t: 'in', race: m.race, i: [[m.race, 400, 0]] });
          break;
        case 'raceEnd':
          if (rnd() < 0.3) { leaves++; depart(p, 'leave'); }
          break;
        case 'room': p.view = m.room; break;
        case 'cancelled': case 'closed': p.gone = true; live.delete(p); break;
        case 'error':
          if (m.code === 'resume-failed' || m.code === 'room-not-found' || m.code === 'room-closed') { p.gone = true; live.delete(p); }
          break;
        default: break;
      }
    }
  }

  while (now < end) {
    now += STEP_MS;
    // arrivals
    while (nextArrival <= now) {
      const n = players.length;
      const p: SimPlayer = {
        n, ip: `10.${(n >> 16) & 255}.${(n >> 8) & 255}.${n & 255}`, conn: null as unknown as Conn, inbox: [], pressAt: now, firstLoadAt: null,
        roomCode: null, token: null, gone: false, cancelAt: null, dropAt: null, resumeAt: null, pressesStartNow: rnd() < START_NOW_SHARE,
        sawCap: mgr.rooms.size >= capAt || mgr.waitList.size > 0, view: null, pressedFor: 0, dropped: false,
      };
      p.conn = mkConn(p);
      const r = rnd();
      if (r < 0.10) p.cancelAt = now + rnd() * 40_000;
      else if (r < 0.15) { p.dropAt = now + rnd() * 40_000; if (rnd() < 0.5) p.resumeAt = p.dropAt + 2_000 + rnd() * 13_000; }
      players.push(p);
      live.add(p);
      send(p, { t: 'queue', v: PROTOCOL_VERSION, fp: FP, name: `Seal ${n % 1000}` });
      handleInbox(p);
      nextArrival += (-Math.log(1 - rnd()) * 60_000) / ratePerMin;
    }
    // scripted cancels, drops, resumes (only before the first race)
    for (const p of live) {
      if (mgr.rooms.size >= capAt || mgr.waitList.size > 0) if (p.firstLoadAt === null) p.sawCap = true;
      if (p.cancelAt !== null && now >= p.cancelAt) {
        p.cancelAt = null;
        if (p.firstLoadAt === null) { cancels++; depart(p, 'cancel'); continue; }
      }
      if (p.dropAt !== null && now >= p.dropAt) {
        p.dropAt = null;
        if (p.firstLoadAt === null) {
          drops++;
          p.dropped = true;
          mgr.disconnect(p.conn);
          p.conn = { ip: p.ip, send: () => {} };
          if (p.resumeAt === null || p.roomCode === null) { p.gone = true; live.delete(p); continue; }
        } else p.resumeAt = null;
      }
      if (p.resumeAt !== null && now >= p.resumeAt) {
        p.resumeAt = null;
        resumes++;
        p.conn = mkConn(p);
        send(p, { t: 'resume', v: PROTOCOL_VERSION, fp: FP, room: p.roomCode!, token: p.token! });
      }
    }
    // some players press "Start now" as soon as it is offered (once per offer)
    if (START_NOW_SHARE > 0) {
      for (const p of live) {
        const pub = p.view?.pub;
        if (!p.pressesStartNow || !pub || pub.startNowAt === 0 || pub.startNowAt === p.pressedFor) continue;
        if (now < pub.startNowAt) continue; // the simulated clock is the server clock
        p.pressedFor = pub.startNowAt;
        send(p, { t: 'startNow', on: true });
      }
    }
    mgr.pump(now);
    for (const p of players.slice(-5000)) if (p.inbox.length) handleInbox(p);
    for (const p of live) if (p.inbox.length) handleInbox(p);

    // invariants, once a second
    if (now % 1000 === 0) {
      let filling = 0;
      for (const r of mgr.rooms.values()) {
        maxPlayersInRoom = Math.max(maxPlayersInRoom, r.players.length);
        if (r.players.length > MAX_PLAYERS) violations.push(`room ${r.code} has ${r.players.length} players`);
        if (!r.pub) continue;
        if (r.pub.phase === 'filling') filling++;
        const s = seenRooms.get(r.code) ?? { opened: r.createdAt, started: false };
        if (r.raceNo > 0) s.started = true;
        seenRooms.set(r.code, s);
        if (!s.started && now - s.opened > cfg.pub.hardMs + cfg.loadTimeoutMs + 2_000) violations.push(`room ${r.code} never started (${r.players.length} players)`);
      }
      const atCap = mgr.rooms.size >= capAt;
      if (!atCap) fillingMax.belowCap = Math.max(fillingMax.belowCap, filling);
      fillingMax.any = Math.max(fillingMax.any, filling);
      if (!atCap && filling > 2) violations.push(`${filling} rooms filling at t=${((now - 1000) / 1000).toFixed(0)} s`);
      roomsSamples.push(mgr.rooms.size);
      maxRooms = Math.max(maxRooms, mgr.rooms.size);
      maxWaitlist = Math.max(maxWaitlist, mgr.waitList.size);
    }
  }
  const closed = ['expired', 'shutdown'].map((reason) => mgr.metrics.roomsClosed.get({ reason }));
  if (closed[0]! + closed[1]! > 0) violations.push(`rooms closed other than empty: expired ${closed[0]}, shutdown ${closed[1]}`);
  const hist = Array.from({ length: MAX_PLAYERS }, (_, i) => humansPerRace.filter((h) => h === i + 1).length);
  const meanH = humansPerRace.reduce((a, b) => a + b, 0) / (humansPerRace.length || 1);
  return {
    rate: ratePerMin, arrivals: players.length, races: humansPerRace.length,
    waitP50: pct(waits, 50), waitP90: pct(waits, 90), waitMax: waits.length ? Math.max(...waits) : NaN,
    cappedWaits: waitsCapped.length, cappedP90: pct(waitsCapped, 90), cappedMax: waitsCapped.length ? Math.max(...waitsCapped) : NaN,
    meanHumans: meanH, fill: meanH / MAX_PLAYERS, full: humansPerRace.filter((h) => h === MAX_PLAYERS).length / (humansPerRace.length || 1),
    hist, roomsAvg: roomsSamples.reduce((a, b) => a + b, 0) / (roomsSamples.length || 1), roomsMax: maxRooms, fillingMax, maxWaitlist,
    maxPlayersInRoom, cancels, drops, resumes, leaves, droppedWaitMax: waitsDropped.length ? Math.max(...waitsDropped) : NaN, startNow: mgr.metrics.mmStartNow.get(), merges: mgr.metrics.mmMerges.get(), mergedPlayers: mgr.metrics.mmMergedPlayers.get(), afk: mgr.metrics.mmAfkRemoved.get(),
    violations,
  };
}

const f = (x: number, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : '-');
{
  const c = loadConfig(process.env).pub;
  console.log(`Quick Race simulation: ${hoursArg} h per rate, Start now share ${START_NOW_SHARE}, seed ${seedArg}; fill ${c.fillMs / 1000} s, busy ${c.busyMs / 1000} s, late ${c.lateMinMs / 1000} s, hard ${c.hardMs / 1000} s, intermission ${c.interMs / 1000} s, merge <= ${c.mergeMaxHumans}`);
}
console.log('| arrivals/min | players | races | wait p50 / p90 / max (s) | humans per race (mean) | full rooms | rooms avg / max | filling max | wait list max | at-cap waits p90 / max (s) | violations |');
console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
let bad = 0;
const hists: string[] = [];
for (const rate of RATES) {
  const r = run(rate, Number(seedArg));
  bad += r.violations.length;
  console.log(`| ${rate} | ${r.arrivals} | ${r.races} | ${f(r.waitP50)} / ${f(r.waitP90)} / ${f(r.waitMax)} | ${f(r.meanHumans, 2)} (${f(r.fill * 100, 0)} %) | ${f(r.full * 100, 0)} % | ${f(r.roomsAvg)} / ${r.roomsMax} | ${r.fillingMax.belowCap} | ${r.maxWaitlist} | ${r.cappedWaits ? `${f(r.cappedP90)} / ${f(r.cappedMax)} (${r.cappedWaits})` : '-'} | ${r.violations.length} |`);
  hists.push(`  ${String(rate).padStart(3)}/min humans per race 1..10: ${r.hist.join(' ')}  (cancels ${r.cancels}, drops ${r.drops}, resumes ${r.resumes} (their longest wait ${f(r.droppedWaitMax)} s), leaves after a race ${r.leaves}, start-now ${r.startNow}, merges ${r.merges} (${r.mergedPlayers} players), afk removed ${r.afk}, max in a room ${r.maxPlayersInRoom})`);
  for (const v of r.violations.slice(0, 5)) hists.push(`    VIOLATION: ${v}`);
}
console.log('\n' + hists.join('\n'));
if (bad > 0) { console.log(`\nFAILED: ${bad} violations`); process.exit(1); }
console.log('\nAll assertions held.');
