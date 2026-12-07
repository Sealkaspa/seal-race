/**
 * Race audio: turns the sim's events and the per-frame race state into
 * sound. Mounted once by the HUD (`<RaceAudio />`) while the race screen is up.
 *
 *  - events (the runner's feed): fish, boost, Lucky Flop, bumps, hits, the
 *    Seal Train, splits, dives, the finish and the interaction pack, for the
 *    player at full level and for other seals as positional sounds;
 *  - continuous beds updated ~30 times a second: belly-slide hiss (speed,
 *    mirror ice, airborne), boost sustain, the train rope hum,
 *    tunnel wind + room, underwater muffling + bubbles, per-track ambience
 *    (wind, birds, crowd, creaks, drips, lake hum, waterfall);
 *  - the DAG trail ticks at Kaspa's 10 blocks per second while boosting;
 *  - the race music: starts at GO, builds with progress, lifts for the
 *    final 15 s.
 *
 * Nothing here allocates per frame (scalars and reused loops only).
 */
import { useEffect } from 'react';
import { useUi } from '../store';
import { COUNTDOWN_TICKS, RULES, sealMainS, trainMeter } from '../game/sim';
import type { RaceEvent, SealState, TrackDef } from '../game/sim';
import { PLAYER_SEAT, getRunner } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import { frameShared } from '../render/shared';
import { obstacleFx } from '../render/props/ObstacleItems';
import type { ObstacleFxEvent } from '../render/props/ObstacleItems';
import { spectateTarget, metresToGo, raceEndsIn } from '../game/spectate';
import { tunnelAmount } from '../ui/tunnel';
import { engine } from './engine';
import type { Loop } from './engine';
import type { SoundId } from './sounds.ts';

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
/** A line of Kaspa coins climbs this pentatonic run (semitones above the coin's own pitch). */
const COIN_RUN: readonly number[] = [0, 2, 4, 7, 9, 12];

/* ---------------- positional helpers ---------------- */

const where = { x: 0, y: 0, z: 0, closing: 0 };
let listenerSeat = 0;

function seatWhere(seat: number): typeof where {
  const p = frameShared.pos;
  where.x = p[seat * 3]!; where.y = p[seat * 3 + 1]!; where.z = p[seat * 3 + 2]!;
  // closing speed (m/s): positive when the seal and the listener draw together
  const rel = frameShared.s[seat]! - frameShared.s[listenerSeat]!;
  const vs = frameShared.speed[seat]!, vl = frameShared.speed[listenerSeat]!;
  where.closing = rel > 0 ? vl - vs : vs - vl;
  return where;
}

/** Full level for the listener's own seal, positional for everyone else. */
function seatSound(id: SoundId, seat: number, gain = 1, remoteGain = 0.6, rate = 1): void {
  if (seat === listenerSeat) engine.play(id, { gain, rate });
  else engine.playAt(id, seatWhere(seat), { gain: gain * remoteGain, rate });
}

/* ---------------- track geometry for ambience ---------------- */

interface TrackInfo { len: number; waterfall: [number, number] | null; lake: [number, number] | null }
const trackInfo = new Map<string, TrackInfo>();
function infoOf(track: TrackDef): TrackInfo {
  const hit = trackInfo.get(track.id);
  if (hit) return hit;
  let acc = 0;
  let waterfall: [number, number] | null = null, lake: [number, number] | null = null;
  for (const sec of track.sections) {
    const a = acc / 1000, b = (acc + sec.length) / 1000;
    if ((sec.kind as string) === 'waterfall') waterfall = [a, b];
    if ((sec.kind as string) === 'lake') lake = [a, b];
    acc += sec.length;
  }
  const info = { len: track.length / 1000, waterfall, lake };
  trackInfo.set(track.id, info);
  return info;
}

/* ---------------- the component ---------------- */

/** Main-thread cost of the race audio (read by tests through window.__audio.racePerf). */
export const racePerf = { frames: 0, ms: 0, maxMs: 0, events: 0, eventMs: 0 };
const perf = racePerf;

/** Interaction-pack events (SIM), typed loosely so older sim builds compile too. */
interface AnyEv { type: string; tick: number; seat?: number; target?: number; by?: number; leader?: number }

export function RaceAudio(): null {
  useEffect(() => {
    const st = new RaceAudioState();
    return () => st.dispose();
  }, []);
  return null;
}

class RaceAudioState {
  private raf = 0;
  private lastT = 0;
  private runner: RaceRunner | null = null;
  private offEvents: () => void = () => {};
  private offObstacles: (() => void)[] = [];
  private offUi: () => void;
  private follow: ReturnType<typeof setInterval>;
  private readonly loops: Record<string, Loop>;
  // per-frame memory (scalars only)
  private prevLane = -1;
  private prevBoost = false;
  private prevAnim = '';
  private wasHop = false;
  /** The boost's DAG ticks: the next one's index and audio time. */
  private dagI = 0;
  private dagNext = 0;
  private nextBird = 0;
  private nextCreak = 0;
  private nextDrip = 0;
  private finishedAt = -1;
  private lifted = false;
  private seen: string[] = [];

  constructor() {
    const L = (id: string, filter?: BiquadFilterType) => engine.loop(id, filter ? { filter } : {});
    this.loops = {
      slide: L('slide', 'lowpass'), ice: L('ice'), boost: L('boost-loop'), rope: L('rope'),
      windLight: L('wind-light'), windDeep: L('wind-deep'), tunnel: L('tunnel-wind'), crowd: L('crowd'),
      waterfall: L('waterfall', 'lowpass'), lake: L('lake'), bubbles: L('bubbles'),
    };
    // countdown beeps and GO from the HUD summary (it ticks the visible countdown)
    let prevCount = useUi.getState().hud.countdown, prevPhase = useUi.getState().hud.phase;
    if (prevPhase === 'countdown' && prevCount > 0 && prevCount <= 3) engine.play('beep');
    this.offUi = useUi.subscribe((s) => {
      const h = s.hud;
      if (h.phase === 'countdown' && h.countdown !== prevCount && h.countdown > 0 && h.countdown <= 3) engine.play('beep', { rate: h.countdown === 1 ? 1.06 : 1 });
      if (prevPhase === 'countdown' && h.phase === 'racing') this.onGo();
      prevCount = h.countdown; prevPhase = h.phase;
    });
    this.follow = setInterval(() => this.followRunner(), 200);
    this.followRunner();
    this.offObstacles.push(
      obstacleFx.on('shatter', (e) => this.obstacle('ice-shatter', e)),
      obstacleFx.on('snowburst', (e) => this.obstacle('snow-whump', e)),
    );
    const loop = () => {
      this.raf = requestAnimationFrame(loop);
      const t0 = performance.now();
      this.frame();
      const dt = performance.now() - t0;
      perf.frames++; perf.ms += dt; if (dt > perf.maxMs) perf.maxMs = dt;
    };
    loop();
  }

  private followRunner(): void {
    const r = getRunner();
    if (!r || r === this.runner) return;
    this.offEvents();
    this.runner = r;
    this.finishedAt = -1; this.lifted = false; this.prevLane = -1; this.prevBoost = false;
    this.offEvents = r.onEvents((evs) => this.events(evs, r));
    // a race already under way (rejoin): start the music now; a fresh countdown (restart): silence it
    if (r.state.phase === 'racing') engine.playSong('race');
    else if (engine.music?.song === 'race') engine.stopSong(0.5);
  }

  /** Coin run: the step within the current line of coins, and when the last coin chimed (ms). */
  private coinStep = 0;
  private coinAt = -1e9;
  private coinChime(): void {
    const now = performance.now();
    this.coinStep = now - this.coinAt < 700 ? Math.min(this.coinStep + 1, COIN_RUN.length - 1) : 0;
    this.coinAt = now;
    engine.play('coin', { rate: Math.pow(2, (COIN_RUN[this.coinStep] ?? 0) / 12) });
  }

  private onGo(): void {
    engine.play('go');
    engine.duck('big', 0.6);
    engine.playSong('race', 0.05);
    if (engine.music) engine.music.composer.intensity = 1;
  }

  private obstacle(id: SoundId, e: ObstacleFxEvent): void {
    if (e.seat === listenerSeat || e.player) engine.play(id);
    else {
      where.x = e.pos.x; where.y = e.pos.y; where.z = e.pos.z; where.closing = 0;
      engine.playAt(id, where, { gain: 0.6 });
    }
  }

  /** Drop events already heard (a networked runner can replay a tick). */

  private fresh(ev: AnyEv): boolean {
    const sig = `${ev.type}:${ev.tick}:${ev.seat ?? ev.by ?? -1}:${ev.target ?? -1}`;
    if (this.seen.includes(sig)) return false;
    this.seen.push(sig);
    if (this.seen.length > 48) this.seen.shift();
    return true;
  }

  private events(evs: readonly RaceEvent[], r: RaceRunner): void {
    const t0 = performance.now();
    this.eventsInner(evs, r);
    perf.eventMs += performance.now() - t0;
    perf.events += evs.length;
  }

  private eventsInner(evs: readonly RaceEvent[], r: RaceRunner): void {
    const P = listenerSeat;
    for (const raw of evs) {
      const ev = raw as unknown as AnyEv;
      if (!this.fresh(ev)) continue;
      const seat = ev.seat ?? -1;
      switch (ev.type) {
        case 'fish': {
          if (seat !== P) break;
          const teal = (raw as Extract<RaceEvent, { type: 'fish' }>).teal;
          engine.play(teal ? 'teal-fish' : 'fish');
          break;
        }
        case 'boost':
          if (seat === P) {
            engine.play('boost-start'); engine.duck('small', 0.3);
          } else engine.playAt('boost-start', seatWhere(seat), { gain: 0.35 });
          break;
        case 'hop':
          if (seat === P) engine.play('hop');
          else seatSound('hop', seat, 1, 0.3);
          break;
        case 'bump': {
          const by = ev.by ?? -1, target = ev.target ?? -1;
          const mine = by === P || target === P;
          if (mine) {
            engine.play('thud');
            // the bumped seal squeaks: you, or the one you shoved (from its side)
            if (target === P) engine.play('squeak', { rate: 0.92 });
            else engine.playAt('squeak', seatWhere(target), { gain: 1.4 });
          } else {
            engine.playAt('thud', seatWhere(target), { gain: 0.7 });
            engine.playAt('squeak', seatWhere(target), { gain: 0.6 });
          }
          break;
        }
        case 'hit': {
          const item = (raw as Extract<RaceEvent, { type: 'hit' }>).item;
          const kind = item >= 0 ? r.config.track.items.find((it) => it.id === item)?.kind : undefined;
          // ice blocks, ice chunks and snowballs come from obstacleFx (with their position)
          const id: SoundId | null = kind === 'log' ? 'log-thump' : kind === 'boulder' ? 'rock-thud'
            : kind === 'icicle' ? 'ice-shatter' : kind === 'pillar' ? 'rock-thud' : null;
          if (id) seatSound(id, seat, 1, 0.6);
          if (kind === 'pillar') seatSound('ice-shatter', seat, 0.5, 0.5);
          break;
        }
        case 'ramp': if (seat === P) engine.play('ramp'); break;
        case 'shortcut': {
          // smashing through a cracked wall (the waterfall shortcut has its own ambience)
          const e = ev as unknown as { enter: boolean; route: number };
          if (e.enter && seat === P && frameShared.path?.branches[e.route - 1]?.kind === 'crack') { engine.play('knock-pop', { gain: 0.9, rate: 0.7 }); engine.play('snow-hit', { gain: 0.8 }); engine.duck('small', 0.25); }
          break;
        }
        case 'dash': if (seat === P) { engine.play('boost-start', { gain: 0.6, rate: 1.25 }); engine.duck('small', 0.2); } break;
        case 'trick': {
          // a combo climbs in pitch with every trick
          const e = ev as unknown as { ok: boolean; combo: number };
          if (seat === P) engine.play('swish', { gain: e.ok ? 0.9 : 0.5, rate: e.ok ? 1.15 + Math.max(0, e.combo - 1) * 0.15 : 0.85 });
          break;
        }
        case 'wipeout': if (seat === P) { engine.play('faceplant', { gain: 0.9 }); engine.duck('small', 0.3); } break;
        case 'stick': if (seat === P && (ev as unknown as { ok: boolean }).ok) { engine.play('split', { gain: 0.8, rate: 1.2 }); engine.play('thud', { gain: 0.5 }); } break;
        case 'trickLand': if (seat === P) { engine.play('coin', { rate: 1.5 }); engine.play('boost-start', { gain: 0.5, rate: 1.4 }); } break;
        case 'train-link': {
          const leader = ev.leader ?? -1;
          if (seat === P || leader === P) engine.play('link');
          else engine.playAt('link', seatWhere(seat), { gain: 0.6 });
          break;
        }
        case 'train-slingshot':
          if (seat === P) { engine.play('sling'); engine.duck('small', 0.3); } else engine.playAt('sling', seatWhere(seat), { gain: 0.5 });
          break;
        case 'split': if (seat === P) engine.play('split'); break;
        case 'dive': seatSound('splash', seat, 1, 0.6); break;
        case 'surface': seatSound('surface', seat, 1, 0.6); break;
        case 'finish':
          if (seat === PLAYER_SEAT) {
            const place = (raw as Extract<RaceEvent, { type: 'finish' }>).place;
            engine.play('fanfare', { variant: place <= 3 ? 1 : 0, exact: true });
            engine.play('cheer');
            engine.duck('big', 2.4);
            this.finishedAt = engine.now();
          }
          break;
        /* ---- interaction pack ---- */
        case 'throw': seatSound('throw', seat, 1, 0.6); break;
        case 'snow-hit': {
          const target = ev.target ?? -1;
          if (target === P) engine.play('snow-hit');
          else engine.playAt('snow-hit', seatWhere(target), { gain: seat === P ? 1.3 : 0.6 });
          break;
        }
        case 'snow-miss': seatSound('snow-puff', seat, 0.7, 0.6); break;
        case 'bump-knock': {
          const by = ev.by ?? -1, target = ev.target ?? -1;
          if (by === P || target === P) engine.play('knock-pop', { rate: target === P ? 0.94 : 1 });
          else engine.playAt('knock-pop', seatWhere(target), { gain: 0.6 });
          break;
        }
        case 'drop-claim': if (seat === P) engine.play('fish', { rate: 1.12, gain: 0.8 }); break;
        // catch-up fish: the player's own extra fish, the gold fish sound a touch softer
        case 'catchup-fish': if (seat === P) engine.play('fish', { rate: 1.06, gain: 0.85 }); break;
        // Kaspa coin: a chime that climbs a pentatonic step per coin of a line (a run), back to the root after a pause
        case 'coin': if (seat === P) this.coinChime(); break;
        // the final sprint DAG storm: a low swell for everyone, the whoosh + chime for a receiver
        case 'storm': engine.play('storm-start'); engine.duck('small', 0.6); break;
        case 'storm-charge': if (seat === P && (raw as Extract<RaceEvent, { type: 'storm-charge' }>).kept) engine.play('storm-charge'); break;
        case 'pickup': if (seat === P) engine.play('pickup'); break;
        case 'revenge': if (seat === P || ev.target === P) { engine.play('revenge'); engine.duck('small', 0.5); } break;
        case 'train-streak': if (seat === P) engine.play('streak'); break;
        case 'train-thanks': if (seat === P || ev.leader === P) engine.play('thanks', { rate: seat === P ? 1 : 0.94 }); break;
        default: break;
      }
    }
  }

  private frame(): void {
    const r = this.runner;
    const now = engine.now();
    if (!r || !engine.ctx) return;
    // ~30 Hz is plenty for beds; the DAG clock is scheduled ahead, so it stays exact
    const t = performance.now();
    if (t - this.lastT < 30) return;
    this.lastT = t;
    if (!engine.running()) return;

    const st = r.state;
    const watch = spectateTarget();
    listenerSeat = watch >= 0 ? watch : PLAYER_SEAT;
    const L = listenerSeat;
    const p = frameShared.pos, rt = frameShared.right, fw = frameShared.fwd;
    engine.setListener(p[L * 3]!, p[L * 3 + 1]!, p[L * 3 + 2]!, rt[L * 3]!, rt[L * 3 + 1]!, rt[L * 3 + 2]!, fw[L * 3]!, fw[L * 3 + 1]!, fw[L * 3 + 2]!);

    const me = st.seals[L];
    if (!me) return;
    const racing = st.phase === 'racing';
    const speed = frameShared.speed[L] ?? 0;
    const sp = clamp01(speed / 28);
    const under = frameShared.underwater;
    const tunnel = tunnelAmount(r);
    const info = infoOf(r.config.track);
    const sMain = sealMainS(r.config.track, me) / 1000;
    const finished = me.finishTick >= 0;

    // belly slide: hiss with speed, smooth "skate" on mirror ice, silent in the air and under water
    const onGround = me.airTicks <= 0 && under < 0.5 && racing;
    const slick = me.slickTicks > 0;
    const slideLvl = onGround ? (0.25 + 0.75 * sp) * (finished ? 0.6 : 1) : 0;
    this.loops.slide!.set(slick ? slideLvl * 0.35 : slideLvl, 0.82 + 0.4 * sp, 1800 + 9000 * sp);
    this.loops.ice!.set(slick && onGround ? 0.4 + 0.6 * sp : 0, 0.9 + 0.25 * sp);

    // lane change swish
    if (this.prevLane >= 0 && me.lane !== this.prevLane && racing && onGround) engine.play('swish', { pan: Math.sign(me.lane - this.prevLane) * 0.3, gain: 0.6 + 0.4 * sp });
    this.prevLane = me.lane;

    // boost sustain, end, and the DAG ticks (10 per second, scheduled ahead on the audio clock)
    const boosting = me.boostTicksLeft > 0;
    this.loops.boost!.set(boosting ? 1 : 0, 1, 0, 0.05);
    if (boosting && !this.prevBoost) { this.dagI = 0; this.dagNext = now + 0.08; }
    if (!boosting && this.prevBoost) engine.play('boost-end');
    if (boosting) {
      while (this.dagNext < now + 0.1) {
        if (this.dagNext >= now - 0.02) engine.dagTick(this.dagI, false, 1, ((this.dagI * 0.37) % 1) - 0.5, this.dagNext);
        this.dagI++;
        this.dagNext += 0.1;
      }
    }
    this.prevBoost = boosting;

    // spin-out (a hit or a snowball stun)
    if (me.anim === 'spin' && this.prevAnim !== 'spin') engine.play('spin');
    // a hop lands with a soft puff of snow
    if (this.wasHop && me.airTicks === 0 && racing) engine.play('snow-puff', { gain: 0.7 });
    this.wasHop = me.hopAir && me.airTicks > 0;
    this.prevAnim = me.anim;

    // Seal Train rope: hums while linked, tightening as the link meter fills
    const linked = me.trainState === 'linked' ? 1 : me.trainState === 'linking' ? 0.5 : 0;
    this.loops.rope!.set(linked, 0.85 + 0.45 * trainMeter(me) / 1000);

    // the world: underwater muffle, tunnel / cavern room
    engine.setWorld(under, Math.max(tunnel, under * 0.5));
    this.loops.bubbles!.set(under);
    this.loops.tunnel!.set(tunnel * (0.7 + 0.3 * sp) * (1 - under));

    // per-track ambience
    const canyon = r.config.track.id === 'ice-canyon';
    const open = 1 - Math.max(tunnel, under);
    this.loops.windLight!.set(canyon ? 0 : 0.85 * open + 0.1);
    this.loops.windDeep!.set(canyon ? 0.8 * open + 0.15 : 0);
    // crowd: murmur at the start, a swell as you near the finish, the cheer after it
    const nearStart = clamp01(1 - (sMain - 30) / 70);
    const nearFinish = clamp01((sMain - (info.len - 230)) / 210);
    let crowd = Math.max(nearStart * 0.9, nearFinish * 1.3);
    if (this.finishedAt > 0) crowd = Math.max(0.5, 1.3 - (now - this.finishedAt) * 0.08);
    this.loops.crowd!.set(crowd * (1 - under * 0.7));
    if (canyon && info.waterfall) {
      const [a, b] = info.waterfall;
      const d = sMain < a ? a - sMain : sMain > b ? sMain - b : 0;
      const near = Math.pow(clamp01(1 - d / 80), 2);
      const inside = frameShared.shortcut;
      this.loops.waterfall!.set(Math.max(near, inside * 1.2), 1, 900 + 9000 * Math.max(near, inside));
    } else this.loops.waterfall!.set(0);
    if (canyon && info.lake) {
      const [a, b] = info.lake;
      const k = clamp01(Math.min(sMain - a + 20, b - sMain + 20) / 30);
      this.loops.lake!.set(k * 0.9);
    } else this.loops.lake!.set(0);

    // one-shot ambience on timers (sparser on LOW)
    const slow = engine.low ? 1.8 : 1;
    if (!canyon && open > 0.7 && now > this.nextBird) {
      if (this.nextBird > 0) engine.play('bird', { pan: Math.random() * 1.6 - 0.8, gain: 0.5 + Math.random() * 0.5 });
      this.nextBird = now + (3 + Math.random() * 6) * slow;
    }
    if (canyon && now > this.nextCreak) {
      if (this.nextCreak > 0) engine.play('creak', { pan: Math.random() * 1.6 - 0.8, gain: 0.5 + Math.random() * 0.5 });
      this.nextCreak = now + (4 + Math.random() * 7) * slow;
    }
    if (canyon && now > this.nextDrip) {
      if (this.nextDrip > 0) engine.play('drip', { pan: Math.random() * 1.6 - 0.8, gain: 0.4 + Math.random() * 0.6 });
      this.nextDrip = now + (tunnel > 0.3 ? 0.7 + Math.random() * 1.8 : 5 + Math.random() * 7) * slow;
    }

    // music: builds past 45 % of the track, lifts for the final 15 s
    const m = engine.music;
    if (m && m.song === 'race' && racing) {
      if (finished) { m.composer.intensity = 1; if (now - this.finishedAt > 3) m.composer.lift = false; }
      else {
        m.composer.intensity = sMain / info.len > 0.45 ? 2 : 1;
        const toGo = metresToGo(st, PLAYER_SEAT);
        const ends = raceEndsIn(st);
        if (!this.lifted && (toGo / Math.max(8, speed) < 15 || (ends >= 0 && ends < 15))) this.lifted = true;
        m.composer.lift = this.lifted;
      }
    }
  }

  dispose(): void {
    cancelAnimationFrame(this.raf);
    clearInterval(this.follow);
    this.offEvents();
    this.offUi();
    for (const off of this.offObstacles) off();
    for (const l of Object.values(this.loops)) l.fadeOut(0.5);
    engine.setWorld(0, 0);
  }
}
