/**
 * Race VFX + the look layer.
 *
 * VFX run through one pooled GPU particle system (fx/particles.ts, one draw
 * call) plus the DAG boost trail (fx/dagTrail.ts: blocks + beams, two draws), driven by
 * sim events from `runner.onEvents`
 * and the shared per-frame seal data. Cosmetic only: Math.random here never
 * feeds the simulation.
 *
 *  - snow spray off sliding seals (powder fans, granules + glints, more while boosting)
 *  - boost: teal burst + the DAG trail of blocks and strands (C4b);
 *    camera-attached speed lines (fx/speedLines.ts) and a faint camera buzz
 *  - bump: shock ring + cartoon stars + snow puff; the squash is in Seals;
 *    camera shake (fx/shake.ts) for the player, a softer one for bumps nearby
 *  - ramp tricks (fx/trickFx.ts + the pool): take-off spray off the lip; glowing ribbons traced by the
 *    spinning seal (teal, teal + gold on a x2, gold on a x3); a sparkle pop as each spin completes and a
 *    mote aura while a combo builds; landing: a shockwave ring racing over the snow, a snow crown and
 *    clumps, a streak burst for a landed trick, a gold flash + rising light column for a perfect landing,
 *    a tumbling snow spray for a wipeout; speed lines while the landing burst runs (player)
 *  - hop (Space): a small snow kick at take-off and a puff on landing
 *  - fish: idle twinkle on fish ahead; collect burst (gold, teal for the rare fish)
 *  - dive splash + bubbles (Ice Canyon; `fxDiveSplash` / `fxSurface` are exported)
 *  - finish confetti from the ice cannons
 *
 * The look layer (lighting rig, post-processing, light shafts) is mounted here
 * too, so the scene needs no extra wiring.
 */
import { useContext, useEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Color, Vector2, Vector3 } from 'three';
import { PrepContext, compileForHdr, uploadTexturesSoon, warmLog as sceneWarmLog } from './warm';
import type { PerspectiveCamera } from 'three';
import { frameShared } from './shared';
import { itemWorldPos } from './Items';
import { finishCannonMuzzles } from './Track';
import { archConfettiPoints } from './props/GlacierFinish';
import { Interactions } from './props/Interactions';
import { BonusVista } from './fx/vista';
import { DiveSurface } from './fx/diveSurface';
import { PLAYER_SEAT } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import type { RaceEvent } from '../game/sim';
import { Kind, ParticlePool } from './fx/particles';
import { DAG_TIER_AHEAD_HIGH, DAG_TIER_AHEAD_MEDIUM, DAG_TIER_BEHIND, DAG_TIER_PLAYER, DagTrail, setDagMaxPerSeat } from './fx/dagTrail';
import type { DagTier } from './fx/dagTrail';
import { RULES, TICK_HZ } from '../game/sim';
import { GroundRings, SpinRibbons } from './fx/trickFx';
import { SpeedLines } from './fx/speedLines';
import { BellyTrails } from './fx/bellyTrails';
import { BOOST_FRAMING, cameraTest, kickShake } from './fx/shake';
import { profileFrames, sceneBudget } from './fx/profiler';
import { sealPerf } from './Seals';
import { AutoBlobShadows } from './fx/blobShadow';
import { Lighting, lookTrackOf } from './look/Lighting';
import { PostFX, postDebug } from './look/PostFX';
// the one runtime quality controller (replaces dynres + the PostFX guard)
import { QualityGovernor, governorDebug, governorFreeze } from './look/governor';
import { setReflectionsEnabled } from './look/surfaces/reflection';
import { TrackShafts } from './look/LightShafts';
import { onProfile, profile, setLookTier, useLookQuality } from './look/quality';
import type { QualityProfile } from './look/quality';
import { useUi } from '../store';

const MAX = 2400;

// HDR colours: values above 1 bloom
const SNOW = new Color('#f4f8ff');
const SNOW_BLUE = new Color('#d6e4ff');
// spray reads on white snow only with some shading: lit tops, cool shaded bodies, hot glints that bloom
const SPRAY_LIT = new Color('#ffffff').multiplyScalar(1.15);
const SPRAY_SHADE = new Color('#d4ddf4');
const SPRAY_GRAIN = new Color('#c9d5f0');
const SPRAY_GLINT = new Color('#ffffff').multiplyScalar(2.6);
const SPRAY_TEAL_GLINT = new Color('#3ff0dc').multiplyScalar(2.2);
const TEAL = new Color('#4ff3df');
const TEAL_HOT = new Color('#1fe6cf').multiplyScalar(1.7);
const GOLD = new Color('#ffc56b');
const GOLD_HOT = new Color('#ffb840').multiplyScalar(1.8);
const WHITE_HOT = new Color('#fffaf0').multiplyScalar(1.6);
const STAR_TEAL = new Color('#3fd8c6');
const STAR_GOLD = new Color('#ffd257');
const RING_WHITE = new Color('#c9fff6').multiplyScalar(1.5);
const RING_SNOW = new Color('#eef6ff').multiplyScalar(1.1);
// spin ribbons (additive, a little hot so the core blooms)
const RIB_TEAL = new Color('#3cc8bf').multiplyScalar(1.5);
const RIB_GOLD = new Color('#ffc56b').multiplyScalar(1.4);
const RIB_GREY = new Color('#9fb4c4').multiplyScalar(0.6);
const WATER = new Color('#d9f6ff');
const BUBBLE = new Color('#bff4ff').multiplyScalar(1.4);
const CONFETTI = [new Color('#4ff3df'), new Color('#70c7ba'), new Color('#ffc56b'), new Color('#ffe2a6'), new Color('#ffffff')];

type Fx = ReturnType<typeof makeFx>;
let active: Fx | null = null;
/** Prewarm durations in ms (tests). */
const warmLog: number[] = [];

function makeFx() {
  const pool = new ParticlePool(MAX);
  const dag = new DagTrail();
  const lines = new SpeedLines(90);
  const trails = new BellyTrails();
  const ribbons = new SpinRibbons();
  const rings = new GroundRings();
  // each new block flashes a glint and a few motes as it lands (sparkle on the snow)
  dag.onSpawn = (x, y, z, gold) => {
    // each block pops in with a small spark
    const hot = gold ? GOLD_HOT : TEAL_HOT;
    pool.emit({ x, y, z, life: 0.3, size0: 0.5, size1: 0.05, color: WHITE_HOT, add: 1, kind: Kind.Glint, spin: 3 });
    pool.emit({ x, y, z, life: 0.25, size0: 0.1, size1: 0.55, color: hot, add: 1, kind: Kind.Ring, alpha: 0.8 });
  };
  dag.onDissolve = (x, y, z, gold, size) => {
    // old blocks dissolve into a little cloud of sparkles that drifts up and fades
    const hot = gold ? GOLD_HOT : TEAL_HOT;
    const k = profile().sprayRate < 1 ? 2 : 5;
    for (let j = 0; j < k; j++) {
      pool.emit({
        x: x + (Math.random() - 0.5) * size, y: y + (Math.random() - 0.5) * size, z: z + (Math.random() - 0.5) * size,
        vx: (Math.random() - 0.5) * 0.6, vy: 0.3 + Math.random() * 0.7, vz: (Math.random() - 0.5) * 0.6,
        life: 0.5 + Math.random() * 0.5, size0: 0.1, size1: 0.02, drag: 1.2, grav: -0.3,
        color: j % 2 ? hot : WHITE_HOT, add: 1, kind: j % 3 === 0 ? Kind.Glint : Kind.Mote, spin: 4,
      });
    }
  };
  /** Air ticks last frame per seat (landing puffs). */
  const air = new Int16Array(16);
  /** Per seat, this jump: best combo, a trick landed in time, landing stuck, off a mega ramp (the sim clears them on landing). */
  const jump = { combo: new Uint8Array(16), ok: new Uint8Array(16), stuck: new Uint8Array(16), mega: new Uint8Array(16), hop: new Uint8Array(16) };
  /** Per seat: spin ticks and combo last frame, spin progress last frame (ribbon sub-steps), wipeout time. */
  const spin = { ticks: new Int16Array(16), combo: new Uint8Array(16), u: new Float32Array(16), t: new Float32Array(16), wipeT: new Float32Array(16).fill(-9) };
  const rnd = Math.random;
  const v = new Vector3();

  /** Radial burst on a sphere (or hemisphere when up > 0). */
  const burst = (p: Vector3, n: number, opts: { kind: Kind; color: Color | Color[]; speed: number; size0: number; size1?: number; life: number; grav?: number; drag?: number; add?: number; up?: number; spin?: number; alpha?: number; jitter?: number; anchor?: number }) => {
    for (let k = 0; k < n; k++) {
      const a = rnd() * Math.PI * 2;
      const z = opts.up !== undefined ? rnd() * (1 - opts.up) + opts.up : rnd() * 2 - 1;
      const rr = Math.sqrt(Math.max(0, 1 - z * z));
      const sp = opts.speed * (0.45 + rnd() * 0.75);
      const j = opts.jitter ?? 0.15;
      const c = Array.isArray(opts.color) ? opts.color[k % opts.color.length]! : opts.color;
      pool.emit({
        x: p.x + (rnd() - 0.5) * j, y: p.y + (rnd() - 0.5) * j, z: p.z + (rnd() - 0.5) * j,
        vx: Math.cos(a) * rr * sp, vy: z * sp, vz: Math.sin(a) * rr * sp,
        life: opts.life * (0.65 + rnd() * 0.6), size0: opts.size0, size1: opts.size1 ?? opts.size0, grav: opts.grav ?? 0, drag: opts.drag ?? 1.5,
        color: c, add: opts.add ?? 0, kind: opts.kind, spin: opts.spin !== undefined ? (rnd() - 0.5) * opts.spin : 0, alpha: opts.alpha ?? 1,
        ...(opts.anchor !== undefined ? { anchor: opts.anchor } : {}),
      });
    }
  };

  const ring = (p: Vector3, color: Color, size: number, life: number, add = 0.3, anchor = -1) =>
    pool.emit({ x: p.x, y: p.y, z: p.z, life, size0: size * 0.25, size1: size, color, add, kind: Kind.Ring, alpha: 1, anchor });

  const puff = (p: Vector3, n: number, size: number, spread: number, life: number, anchor = -1) => burst(p, n, {
    kind: Kind.Soft, color: [SNOW, SNOW_BLUE], speed: spread, size0: size * 0.5, size1: size * 1.6, life, grav: 1.2, drag: 3.2, up: 0.1, alpha: 0.9, anchor,
  });

  return {
    pool, dag, lines, trails, ribbons, rings, latPrev: new Float32Array(16), turn: new Float32Array(16), air, jump, spin, burst, ring, puff, finishers: 0,
    diveSplash(p: Vector3, scale = 1) {
      ring(p, RING_WHITE, 4.2 * scale, 0.6, 0.5);
      burst(p, Math.round(40 * scale), { kind: Kind.Drop, color: WATER, speed: 7 * scale, size0: 0.16, size1: 0.1, life: 0.9, grav: 14, drag: 0.6, up: 0.55, add: 0.5 });
      burst(p, Math.round(14 * scale), { kind: Kind.Soft, color: [SNOW, WATER], speed: 2.2, size0: 0.4, size1: 1.4, life: 0.8, grav: 0.5, drag: 2.5, up: 0.3, alpha: 0.7 });
      for (let k = 0; k < Math.round(26 * scale); k++) {
        pool.emit({
          x: p.x + (rnd() - 0.5) * 1.2, y: p.y - 0.3 - rnd() * 0.6, z: p.z + (rnd() - 0.5) * 1.2,
          vx: (rnd() - 0.5) * 0.6, vy: 0.4 + rnd() * 0.8, vz: (rnd() - 0.5) * 0.6,
          life: 1.1 + rnd() * 0.9, size0: 0.05 + rnd() * 0.08, size1: 0.1 + rnd() * 0.1, grav: -1.6, drag: 1.2,
          color: BUBBLE, add: 0.7, kind: Kind.Bubble, delay: rnd() * 0.25,
        });
      }
    },
    /** A trail of bubbles behind a swimming seal (call each frame while under water). */
    bubbles(p: Vector3, n: number) {
      for (let k = 0; k < n; k++) {
        pool.emit({
          x: p.x + (rnd() - 0.5) * 0.5, y: p.y + (rnd() - 0.2) * 0.4, z: p.z + (rnd() - 0.5) * 0.5,
          vx: (rnd() - 0.5) * 0.4, vy: 0.6 + rnd() * 0.8, vz: (rnd() - 0.5) * 0.4,
          life: 0.9 + rnd() * 0.8, size0: 0.04 + rnd() * 0.06, size1: 0.08 + rnd() * 0.08, grav: -1.2, drag: 1.5,
          color: BUBBLE, add: 0.7, kind: Kind.Bubble,
        });
      }
    },
    v,
  };
}

/** Splash + bubbles at a world point (dive entry). Safe to call any time. */
export function fxDiveSplash(p: Vector3, scale = 1): void { active?.diveSplash(p, scale); }
/** Splash when a seal surfaces. */
export function fxSurface(p: Vector3): void { active?.diveSplash(p, 0.7); }
/** Bubbles around a point (call per frame while a seal swims). */
export function fxBubbles(p: Vector3, n = 1): void { active?.bubbles(p, n); }

// ---- interaction pack (props/Interactions.tsx calls these; counts follow the tier like every burst)
const SNOW_HOT = new Color('#ffffff').multiplyScalar(1.5);
const RED_HOT = new Color('#ff4a4a').multiplyScalar(1.8);
const MINT_HOT = new Color('#7dffd8').multiplyScalar(1.6);
/** A few snow sparkles behind a flying snowball (call per frame per snowball). */
export function fxSnowTrail(p: Vector3): void {
  const fx = active; if (!fx) return;
  if (Math.random() > Math.min(1, profile().sprayRate + 0.2)) return;
  fx.burst(p, 1, { kind: Kind.Glint, color: [SNOW_HOT, TEAL_HOT], speed: 0.6, size0: 0.16, size1: 0.03, life: 0.45, drag: 2, grav: 1.5, add: 1, spin: 4 });
}
/** Snowball hit: a snow burst at the victim and a dizzy shimmer of stars round its head. */
export function fxSnowHit(p: Vector3, up: Vector3, seat: number): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.puff(p, n(18), 0.8, 3.2, 0.7, seat);
  fx.burst(p, n(14), { kind: Kind.Glint, color: [SNOW_HOT, WHITE_HOT], speed: 4.5, size0: 0.22, size1: 0.04, life: 0.5, drag: 2.5, add: 1, spin: 4, anchor: seat });
  const head = p.clone().addScaledVector(up, 0.7);
  fx.ring(head, RING_WHITE, 1.4, 0.4, 0.8, seat);
  fx.burst(head, n(8), { kind: Kind.Star, color: [STAR_TEAL, WHITE_HOT], speed: 1.8, size0: 0.3, size1: 0.18, life: 0.45, grav: 0, drag: 1, spin: 12, anchor: seat });
}
/** Snowball miss: a soft puff where it falls. */
export function fxSnowPuff(p: Vector3): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.puff(p, n(14), 0.7, 2.4, 0.7);
}
/** A knocked-loose or claimed charge: the normal gold fish pickup sparkle. */
export function fxGoldClaim(p: Vector3, seat = -1): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.ring(p, GOLD_HOT, 2.2, 0.42, 0.9, seat);
  fx.burst(p, n(18), { kind: Kind.Glint, color: [GOLD_HOT, WHITE_HOT], speed: 3.8, size0: 0.34, size1: 0.06, life: 0.7, drag: 2.2, grav: -0.5, add: 1, spin: 5, anchor: seat });
}
/** Finish lineup: the winner lands on the gold pad. A fountain of teal and gold confetti and a gold ring. */
export function fxConfetti(p: Vector3): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.ring(p, GOLD_HOT, 3.0, 0.5, 1);
  fx.ring(p, TEAL_HOT, 2.0, 0.4, 1);
  const count = n(160);
  for (let k = 0; k < count; k++) {
    const a = Math.random() * Math.PI * 2;
    const out = 1.2 + Math.random() * 3.2;
    fx.pool.emit({
      x: p.x, y: p.y, z: p.z, vx: Math.cos(a) * out, vy: 6.5 + Math.random() * 4.5, vz: Math.sin(a) * out,
      life: 2.4 + Math.random() * 1.4, size0: 0.18 + Math.random() * 0.08, size1: 0.16, grav: 4.2, drag: 1.1, spin: 6 + Math.random() * 10,
      color: CONFETTI[k % CONFETTI.length]!, kind: Kind.Confetti, add: 0, delay: Math.random() * 0.2,
    });
  }
}
/** Revenge: a quick red-gold flash round the avenger. */
export function fxRevenge(p: Vector3, seat: number): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.ring(p, RED_HOT, 3.2, 0.4, 1, seat);
  fx.ring(p, GOLD_HOT, 2.2, 0.35, 1, seat);
  fx.burst(p, n(22), { kind: Kind.Streak, color: [RED_HOT, GOLD_HOT], speed: 9, size0: 0.4, size1: 0.1, life: 0.42, drag: 3.5, add: 1, anchor: seat });
}
/** Train streak / thanks: a mint sparkle between two seals. */
export function fxTrainSpark(p: Vector3, seat: number): void {
  const fx = active; if (!fx) return;
  const n = burstCount(profile());
  fx.burst(p, n(16), { kind: Kind.Glint, color: [MINT_HOT, WHITE_HOT], speed: 2.6, size0: 0.26, size1: 0.05, life: 0.7, drag: 2, add: 1, spin: 5, anchor: seat });
}

/** Burst sizes per tier: full on High, 45 % on Medium, 30 % on Low (sprayRate is the tier's VFX scale). */
function burstCount(p: Readonly<QualityProfile>): (high: number) => number {
  const k = p.sprayRate >= 1 ? 1 : p.sprayRate <= 0.3 ? 0.3 : 0.45;
  return k === 1 ? (h) => h : (h) => Math.ceil(h * k);
}

export function Effects({ runner }: { runner: RaceRunner }) {
  const q = useLookQuality();
  const prep = useContext(PrepContext);
  const getThree = useThree((s) => s.get);
  const fx = useMemo(() => makeFx(), []);
  // a new race: the first finisher gets the big cannon burst again
  useEffect(() => { fx.finishers = 0; }, [runner, fx]);
  const track = lookTrackOf(runner.config.track.id);
  const path = frameShared.path;

  useEffect(() => {
    active = fx;
    return () => { if (active === fx) active = null; fx.pool.dispose(); fx.trails.dispose(); fx.dag.dispose(); fx.lines.dispose(); fx.ribbons.dispose(); fx.rings.dispose(); };
  }, [fx]);
  // instant knobs: the tier and the runtime ladder's overrides
  useEffect(() => onProfile('effects', (p, changed) => {
    if (changed.includes('particles')) fx.pool.setCap(p.particles);
    if (changed.includes('speedLines')) fx.lines.setCount(p.speedLines);
    if (changed.includes('dagPerSeat')) setDagMaxPerSeat(p.dagPerSeat);
  }), [fx]);

  // shader prewarm: compile every material in the scene before the race, so nothing compiles
  // mid-race (each compile is a 50-300 ms stall). three's compile() covers hidden objects too, but
  // the program depends on the render target (the post chain renders into a linear HDR target, the
  // screen is sRGB + tone mapped), so it compiles against a target like the composer's. Runs on
  // mount, again as late layers (impostors, weather) come in, and when the race starts. The scene's
  // own warm-up (render/warm.ts, from the track's first frame) did the bulk; this catches late
  // layers. Textures go up a few per frame, never all in one frame.
  useEffect(() => {
    if (prep) return; // the lobby's off-screen copy is warmed by the lobby
    if (location.search.includes('perfbaseline=1')) return; // test flag: measure without the prewarm
    const warm = () => {
      const t0 = performance.now();
      const { gl, scene, camera } = getThree();
      try {
        compileForHdr(gl, scene, camera);
        uploadTexturesSoon(gl, scene);
      } catch (e) { console.warn('prewarm', e); }
      warmLog.push(Math.round(performance.now() - t0));
    };
    const timers = [400, 2500, 6000].map((ms) => setTimeout(warm, ms));
    const unsub = useUi.subscribe((s, p) => { if (s.screen === 'race' && p.screen !== 'race') warm(); });
    return () => { for (const t of timers) clearTimeout(t); unsub(); };
  }, [getThree, q.tier, runner, prep]);

  const tmp = useMemo(() => ({ fwdCam: new Vector3(), size: new Vector2(), v: new Vector3(), w: new Vector3(), u: new Vector3(), r: new Vector3(), f: new Vector3(), tail: new Vector3(), pu: new Vector3(), off: new Vector3(), piv: new Vector3(), drift: new Vector3() }), []);
  const sealPos = (seat: number, out: Vector3) => {
    out.set(frameShared.pos[seat * 3]!, frameShared.pos[seat * 3 + 1]!, frameShared.pos[seat * 3 + 2]!);
    return out;
  };
  const sealUp = (seat: number, out: Vector3) => out.set(frameShared.up[seat * 3]!, frameShared.up[seat * 3 + 1]!, frameShared.up[seat * 3 + 2]!);

  // ---- ramp tricks
  const scaleFor = (seat: number): number => {
    // the player's full size; rivals smaller, and only near the camera
    if (seat === PLAYER_SEAT) return 1;
    sealPos(seat, tmp.w);
    const cam = getThree().camera.position;
    return tmp.w.distanceToSquared(cam) < 35 * 35 ? 0.5 : 0;
  };
  /** The seal's spin pivot: on the surface + its hop + a little (the belly's centre). */
  const pivotOf = (seat: number, out: Vector3) => {
    sealPos(seat, out);
    return out.addScaledVector(sealUp(seat, tmp.pu), (frameShared.hop[seat] ?? 0) + 0.3);
  };
  const fwdOf = (seat: number, out: Vector3) => out.set(frameShared.fwd[seat * 3]!, frameShared.fwd[seat * 3 + 1]!, frameShared.fwd[seat * 3 + 2]!);
  /** Take-off: powder kicked back off the lip, a teal flick of sparkles and a ring. */
  const takeOff = (seat: number, n: (h: number) => number) => {
    const sc = scaleFor(seat);
    if (sc === 0) return;
    const k = (h: number) => n(Math.round(h * sc));
    sealPos(seat, tmp.v); sealUp(seat, tmp.u); fwdOf(seat, tmp.f);
    tmp.r.set(frameShared.right[seat * 3]!, frameShared.right[seat * 3 + 1]!, frameShared.right[seat * 3 + 2]!);
    tmp.v.addScaledVector(tmp.u, Math.max(0, frameShared.hop[seat] ?? 0) + 0.1);
    const rnd = Math.random;
    for (let i = k(26); i > 0; i--) {
      const side = rnd() < 0.5 ? -1 : 1;
      const out = 0.8 + rnd() * 2.6, back = 2 + rnd() * 3.5, lift = 0.4 + rnd() * 2.2;
      fx.pool.emit({
        x: tmp.v.x + tmp.r.x * side * 0.5, y: tmp.v.y + tmp.r.y * side * 0.5, z: tmp.v.z + tmp.r.z * side * 0.5,
        vx: -tmp.f.x * back + tmp.r.x * side * out + tmp.u.x * lift, vy: -tmp.f.y * back + tmp.r.y * side * out + tmp.u.y * lift, vz: -tmp.f.z * back + tmp.r.z * side * out + tmp.u.z * lift,
        life: 0.55 + rnd() * 0.4, size0: 0.25, size1: 0.8 + rnd() * 0.5, grav: 3, drag: 1.8, color: rnd() < 0.5 ? SPRAY_LIT : SPRAY_SHADE, alpha: 0.6, kind: Kind.Soft, anchor: seat,
      });
    }
    fx.burst(tmp.v, k(16), { kind: Kind.Glint, color: [TEAL_HOT, WHITE_HOT, SPRAY_GLINT], speed: 4, size0: 0.22, size1: 0.04, life: 0.55, drag: 2.4, grav: 3, add: 1, spin: 5, up: 0.1, anchor: seat });
    fx.burst(tmp.v, k(10), { kind: Kind.Streak, color: [TEAL_HOT, WHITE_HOT], speed: 8, size0: 0.32, size1: 0.08, life: 0.3, drag: 4, add: 1, up: 0.2, anchor: seat });
    fx.ring(tmp.v, TEAL_HOT, 1.6 * (0.6 + 0.4 * sc), 0.28, 0.8, seat);
    if (seat === PLAYER_SEAT) kickShake(0.3);
  };
  const comboColors = (combo: number) => combo >= 3 ? [GOLD_HOT, WHITE_HOT, GOLD_HOT] : combo === 2 ? [GOLD_HOT, TEAL_HOT, WHITE_HOT] : [TEAL_HOT, WHITE_HOT, TEAL_HOT];
  /** A trick starts: a quick flick of light round the seal. */
  const spinStart = (seat: number, combo: number, n: (h: number) => number) => {
    const sc = scaleFor(seat);
    if (sc === 0) return;
    pivotOf(seat, tmp.v);
    fx.burst(tmp.v, n(Math.round(6 * sc)), { kind: Kind.Streak, color: comboColors(combo), speed: 6, size0: 0.3, size1: 0.06, life: 0.25, drag: 4, add: 1, anchor: seat });
  };
  /** A spin completes in the air: a sparkle pop in the combo's colours. */
  const spinDone = (seat: number, combo: number, sc: number, n: (h: number) => number) => {
    pivotOf(seat, tmp.v);
    const cols = comboColors(combo);
    fx.ring(tmp.v, cols[0]!, (1.5 + combo * 0.25) * (0.6 + 0.4 * sc), 0.26, 0.8, seat);
    fx.burst(tmp.v, n(Math.round((14 + combo * 8) * sc)), { kind: Kind.Glint, color: cols, speed: 4.5 + combo, size0: 0.3, size1: 0.05, life: 0.6, drag: 2.2, grav: 1.5, add: 1, spin: 6, anchor: seat });
    fx.burst(tmp.v, n(Math.round((6 + combo * 4) * sc)), { kind: Kind.Mote, color: cols, speed: 2.4, size0: 0.16, size1: 0.03, life: 0.8, drag: 1.5, grav: -1, add: 1, anchor: seat });
  };
  /** Landing off a ramp: the impact, by how it went. */
  const landing = (seat: number, d2: number, stunned: boolean, n: (h: number) => number, time: number) => {
    const mine = seat === PLAYER_SEAT;
    const combo = fx.jump.combo[seat]!, ok = fx.jump.ok[seat] === 1, stuck = fx.jump.stuck[seat] === 1, mega = fx.jump.mega[seat] === 1;
    const wipe = stunned && combo >= 2;
    const low = profile().sprayRate <= 0.3;
    const sc = mine ? 1 : d2 < 35 * 35 ? 0.5 : 0;
    sealPos(seat, tmp.v); sealUp(seat, tmp.u); fwdOf(seat, tmp.f);
    tmp.r.set(frameShared.right[seat * 3]!, frameShared.right[seat * 3 + 1]!, frameShared.right[seat * 3 + 2]!);
    if (sc === 0) { fx.puff(tmp.v, n(8), 0.7, 3.2, 0.6, seat); return; }
    if (fx.jump.hop[seat] === 1) {
      // a hop lands softly: a small puff and a faint ring, no trick fanfare
      fx.puff(tmp.v, n(Math.round(10 * sc)), 0.55, 2.6, 0.5, seat);
      if (mine) fx.rings.emit(tmp.v, tmp.u, RING_SNOW, 1.8, 0.35, { alpha: 0.6, width: 0.2, flash: 0.2, time });
      // a small, felt bump on the camera (trauma 0.32: about a tenth of a full hit)
      if (mine) kickShake(0.32);
      return;
    }
    const k = (h: number) => n(Math.round(h * sc));
    const rnd = Math.random;
    const big = mega ? 1 : 0.7;
    // the shockwave over the snow (Low: the player's only)
    if (mine || !low) fx.rings.emit(tmp.v, tmp.u, RING_SNOW, (wipe ? 4.4 : 3.4) * big * (0.6 + 0.4 * sc), 0.55, { alpha: 0.9, width: 0.32, flash: 0.5, time });
    // a crown of snow thrown out round the belly, then heavier clumps
    for (let i = k(wipe ? 30 : 22); i > 0; i--) {
      const a = rnd() * Math.PI * 2;
      const out = (3 + rnd() * 3.5) * big, lift = 1.2 + rnd() * 2.4, c = Math.cos(a), s = Math.sin(a);
      fx.pool.emit({
        x: tmp.v.x + (tmp.r.x * c + tmp.f.x * s) * 0.4, y: tmp.v.y + 0.1, z: tmp.v.z + (tmp.r.z * c + tmp.f.z * s) * 0.4,
        vx: (tmp.r.x * c + tmp.f.x * s) * out - tmp.f.x * 2.5 + tmp.u.x * lift,
        vy: (tmp.r.y * c + tmp.f.y * s) * out - tmp.f.y * 2.5 + tmp.u.y * lift,
        vz: (tmp.r.z * c + tmp.f.z * s) * out - tmp.f.z * 2.5 + tmp.u.z * lift,
        life: 0.5 + rnd() * 0.35, size0: 0.3, size1: 0.9 + rnd() * 0.6, grav: 5, drag: 2.4, color: rnd() < 0.5 ? SPRAY_LIT : SPRAY_SHADE, alpha: 0.7, kind: Kind.Soft, anchor: seat,
      });
    }
    fx.burst(tmp.v, k(wipe ? 18 : 12), { kind: Kind.Soft, color: [SNOW, SPRAY_SHADE], speed: 6 * big, size0: 0.16, size1: 0.1, life: 0.7, grav: 12, drag: 0.8, up: 0.45, alpha: 1, anchor: seat });
    fx.burst(tmp.v, k(10), { kind: Kind.Glint, color: [SPRAY_GLINT, WHITE_HOT], speed: 4.5, size0: 0.2, size1: 0.03, life: 0.45, grav: 6, drag: 2, add: 1, spin: 6, up: 0.3, anchor: seat });
    if (wipe) {
      // a wipeout: a big burst of powder and clumps flung ahead with the seal's momentum, then a tumbling spray
      fx.puff(tmp.v, k(26), 1.1, 4.2, 1.0, seat);
      for (let i = k(16); i > 0; i--) {
        const side = (rnd() - 0.5) * 2;
        fx.pool.emit({
          x: tmp.v.x, y: tmp.v.y + 0.2, z: tmp.v.z,
          vx: tmp.f.x * (2 + rnd() * 5) + tmp.r.x * side * 4 + tmp.u.x * (2 + rnd() * 3), vy: tmp.f.y * (2 + rnd() * 5) + tmp.r.y * side * 4 + tmp.u.y * (2 + rnd() * 3), vz: tmp.f.z * (2 + rnd() * 5) + tmp.r.z * side * 4 + tmp.u.z * (2 + rnd() * 3),
          life: 0.8 + rnd() * 0.4, size0: 0.24, size1: 0.15, grav: 11, drag: 0.7, color: rnd() < 0.5 ? SPRAY_SHADE : SPRAY_GRAIN, alpha: 1, kind: Kind.Soft, anchor: seat,
        });
      }
      fx.spin.wipeT[seat] = time;
      return;
    }
    if (ok) {
      // a landed trick: a teal (gold for a combo) ring behind the snow one, and the burst streaking back
      const cols = comboColors(combo);
      if (mine || !low) fx.rings.emit(tmp.v, tmp.u, combo >= 2 ? GOLD_HOT : TEAL_HOT, (2.8 + combo * 0.6) * (0.6 + 0.4 * sc), 0.5, { alpha: 1, width: 0.22, flash: 0.4, delay: 0.05, time });
      // a V-shaped wake of streaks peeling off both sides (never straight back into the chase camera)
      for (let i = k(12 + combo * 6); i > 0; i--) {
        const side = i % 2 ? 1 : -1, out = 5 + rnd() * 5, back = 2 + rnd() * 3;
        fx.pool.emit({
          x: tmp.v.x + tmp.r.x * side * 0.5, y: tmp.v.y + 0.2 + rnd() * 0.35, z: tmp.v.z + tmp.r.z * side * 0.5,
          vx: -tmp.f.x * back + tmp.r.x * side * out + tmp.u.x * rnd() * 1.5, vy: -tmp.f.y * back + tmp.r.y * side * out + tmp.u.y * rnd() * 1.5, vz: -tmp.f.z * back + tmp.r.z * side * out + tmp.u.z * rnd() * 1.5,
          life: 0.28 + rnd() * 0.15, size0: 0.42, size1: 0.08, drag: 3, color: cols[i % cols.length]!, add: 1, kind: Kind.Streak, anchor: seat,
        });
      }
      fx.burst(tmp.v.addScaledVector(tmp.u, 0.4), k(10 + combo * 6), { kind: Kind.Glint, color: cols, speed: 5, size0: 0.28, size1: 0.05, life: 0.7, grav: 4, drag: 1.8, add: 1, spin: 6, up: 0.25, anchor: seat });
      tmp.v.addScaledVector(tmp.u, -0.4);
    }
    if (stuck) {
      // a perfect landing: a gold flash, a wide gold shockwave and a column of light and sparkles rising
      fx.rings.emit(tmp.v, tmp.u, GOLD_HOT, 5.2 * (0.6 + 0.4 * sc), 0.75, { alpha: 1, width: 0.16, flash: 0.6, time });
      if (!low) fx.rings.emit(tmp.v, tmp.u, WHITE_HOT, 3.6 * (0.6 + 0.4 * sc), 0.55, { alpha: 0.8, width: 0.1, delay: 0.1, time });
      tmp.w.copy(tmp.v).addScaledVector(tmp.u, 0.6);
      fx.ring(tmp.w, GOLD_HOT, 2.4 * (0.6 + 0.4 * sc), 0.22, 0.7, seat);
      for (let i = k(10); i > 0; i--) {
        // a ring of light rising round the seal (not over it: it stays in sight)
        const a = (i / 10) * Math.PI * 2 + rnd() * 0.4, rr = 1.1 + rnd() * 0.4, c = Math.cos(a) * rr, s = Math.sin(a) * rr, up = 6 + rnd() * 5;
        fx.pool.emit({
          x: tmp.v.x + tmp.r.x * c + tmp.f.x * s, y: tmp.v.y + 0.2 + tmp.r.y * c + tmp.f.y * s, z: tmp.v.z + tmp.r.z * c + tmp.f.z * s,
          vx: tmp.u.x * up, vy: tmp.u.y * up, vz: tmp.u.z * up, life: 0.35 + rnd() * 0.2, size0: 0.4, size1: 0.08, drag: 2.5,
          color: i % 3 ? GOLD_HOT : WHITE_HOT, add: 1, kind: Kind.Streak, anchor: seat, delay: rnd() * 0.06,
        });
      }
      fx.burst(tmp.w, k(22), { kind: Kind.Glint, color: [GOLD_HOT, GOLD, TEAL_HOT], speed: 6.5, size0: 0.24, size1: 0.05, life: 1.0, grav: 5, drag: 1.5, add: 1, up: 0.5, spin: 7, anchor: seat, jitter: 1.2 });
      fx.burst(tmp.w, k(16), { kind: Kind.Mote, color: [GOLD_HOT, TEAL_HOT], speed: 2.5, size0: 0.16, size1: 0.03, life: 1.2, grav: -2, drag: 1.2, add: 1, up: 0.3, anchor: seat });
    }
    if (mine) kickShake(stuck ? 0.8 : ok ? 0.5 + combo * 0.08 : mega ? 0.5 : 0.4);
  };
  /** Nose / tail offset of a spinning seal: flips pitch round its right axis, everything else turns round its up. */
  const tipOffset = (kind: number, theta: number, f: Vector3, u: Vector3, r: Vector3, len: number, out: Vector3) => {
    const c = Math.cos(theta) * len, s = Math.sin(theta) * len;
    if (kind === 3) return out.copy(f).multiplyScalar(c).addScaledVector(u, s);
    if (kind === 4) return out.copy(f).multiplyScalar(c).addScaledVector(u, -s);
    return out.copy(f).multiplyScalar(c).addScaledVector(r, kind === 2 ? s : -s);
  };

  /** In the air: the spin ribbons (sub-stepped between frames), a pop as each spin completes, a combo aura. */
  const airTricks = (seat: number, seal: { trick: number; combo: number; trickTicks: number; trickDur: number; trickKind: number }, d2: number, time: number, n: (h: number) => number, P: Readonly<QualityProfile>) => {
    const mine = seat === PLAYER_SEAT;
    const low = P.sprayRate <= 0.3, med = P.sprayRate < 1;
    const near = d2 < (med ? 25 : 35) ** 2;
    const sc = mine ? 1 : near ? 0.5 : 0;
    const prevTicks = fx.spin.ticks[seat]!, prevCombo = fx.spin.combo[seat]!;
    // a spin finished (or the next one of the combo already started)
    if (prevTicks > 0 && seal.trick === 1 && (seal.trickTicks === 0 || seal.combo !== prevCombo) && sc > 0) spinDone(seat, prevCombo, sc, n);
    const newSpin = seal.trickTicks > 0 && (prevTicks === 0 || seal.combo !== prevCombo);
    fx.spin.ticks[seat] = seal.trickTicks; fx.spin.combo[seat] = seal.combo;
    if (sc === 0) return;
    if (seal.trickTicks > 0 && seal.trickDur > 0 && (mine || !low)) {
      const u1 = Math.min(1, Math.max(0, 1 - (seal.trickTicks - frameShared.alpha) / seal.trickDur));
      const u0 = newSpin ? 0 : Math.min(fx.spin.u[seat]!, u1);
      const t0 = newSpin ? time - 1 / 60 : fx.spin.t[seat]!;
      fx.spin.u[seat] = u1; fx.spin.t[seat] = time;
      fwdOf(seat, tmp.f); sealUp(seat, tmp.u);
      tmp.r.set(frameShared.right[seat * 3]!, frameShared.right[seat * 3 + 1]!, frameShared.right[seat * 3 + 2]!);
      const okTrick = seal.trick === 1;
      const combo = Math.max(1, seal.combo);
      const width = (mine ? 0.3 : 0.22) * (okTrick ? 1 : 0.6);
      const steps = low ? 2 : 4;
      for (let k = 1; k <= steps; k++) {
        const uu = u0 + (u1 - u0) * (k / steps);
        const e = uu < 0.5 ? 2 * uu * uu : 1 - Math.pow(-2 * uu + 2, 2) / 2;
        const theta = e * Math.PI * 2;
        const tt = t0 + (time - t0) * (k / steps);
        for (let tip = 0; tip < 2; tip++) {
          tipOffset(seal.trickKind, theta, tmp.f, tmp.u, tmp.r, tip === 0 ? 0.8 : -0.7, tmp.off);
          const col = !okTrick ? RIB_GREY : combo >= 3 ? RIB_GOLD : combo === 2 ? (tip === 0 ? RIB_TEAL : RIB_GOLD) : RIB_TEAL;
          // flips fan their two loops out to the sides (seen from behind a loop is edge-on), spins lift a little
          if (seal.trickKind >= 3) tmp.drift.copy(tmp.r).multiplyScalar(tip === 0 ? 2.2 : -2.2);
          else tmp.drift.copy(tmp.u).multiplyScalar(0.8);
          fx.ribbons.push(seat, tip, tmp.off, tmp.drift, col, width, tt);
        }
      }
    }
    // a combo building: motes swirl round the seal, more for a x3
    if (seal.trick === 1 && seal.combo >= 2 && (mine || !med)) {
      const rate = (seal.combo - 1) * 26 * P.sprayRate * sc;
      if (Math.random() < rate / 60) {
        pivotOf(seat, tmp.piv);
        const a = Math.random() * Math.PI * 2, rr = 0.7 + Math.random() * 0.5;
        sealUp(seat, tmp.u); fwdOf(seat, tmp.f);
        tmp.r.set(frameShared.right[seat * 3]!, frameShared.right[seat * 3 + 1]!, frameShared.right[seat * 3 + 2]!);
        const c = Math.cos(a), s = Math.sin(a);
        fx.pool.emit({
          x: tmp.piv.x + (tmp.r.x * c + tmp.u.x * s) * rr, y: tmp.piv.y + (tmp.r.y * c + tmp.u.y * s) * rr, z: tmp.piv.z + (tmp.r.z * c + tmp.u.z * s) * rr,
          vx: -tmp.f.x * 2, vy: -tmp.f.y * 2 + 0.4, vz: -tmp.f.z * 2, life: 0.5, size0: 0.2, size1: 0.03, drag: 1, grav: -0.5,
          color: seal.combo >= 3 || Math.random() < 0.5 ? GOLD_HOT : TEAL_HOT, add: 1, kind: Math.random() < 0.4 ? Kind.Glint : Kind.Mote, spin: 5, anchor: seat,
        });
      }
    }
  };

  const freeze = useRef(-1);
  const handler = useRef<((events: readonly RaceEvent[]) => void) | null>(null);
  useEffect(() => runner.onEvents(handler.current = (events: readonly RaceEvent[]) => {
    const n = burstCount(profile());
    const p = frameShared.path;
    for (const ev of events) {
      const type = (ev as { type: string }).type;
      if (ev.type === 'boost') {
        sealPos(ev.seat, tmp.v); sealUp(ev.seat, tmp.u);
        tmp.v.addScaledVector(tmp.u, 0.35);
        fx.ring(tmp.v, TEAL_HOT, 2.2, 0.35, 0.9, ev.seat);
        fx.burst(tmp.v, n(26), { kind: Kind.Streak, color: TEAL_HOT, speed: 9, size0: 0.35, size1: 0.1, life: 0.38, drag: 4, add: 1, anchor: ev.seat });
        fx.burst(tmp.v, n(14), { kind: Kind.Glint, color: [TEAL_HOT, WHITE_HOT], speed: 4, size0: 0.18, size1: 0.05, life: 0.6, drag: 2.5, add: 1, spin: 4, anchor: ev.seat });
      } else if (ev.type === 'bump') {
        sealPos(ev.by, tmp.v); sealPos(ev.target, tmp.w); sealUp(ev.by, tmp.u);
        tmp.v.lerp(tmp.w, 0.5).addScaledVector(tmp.u, 0.45);
        fx.ring(tmp.v, RING_WHITE, 3.0, 0.36, 0.6, ev.by);
        fx.burst(tmp.v, n(12), { kind: Kind.Star, color: [STAR_TEAL, STAR_GOLD, STAR_TEAL], speed: 4.6, size0: 0.42, size1: 0.26, life: 0.85, grav: 5, drag: 1.2, up: 0.25, spin: 9, anchor: ev.by });
        fx.burst(tmp.v, n(10), { kind: Kind.Glint, color: WHITE_HOT, speed: 3.4, size0: 0.26, size1: 0.04, life: 0.4, drag: 3, add: 1, spin: 3, anchor: ev.by });
        fx.puff(tmp.v.addScaledVector(tmp.u, -0.3), n(10), 0.55, 2.2, 0.6, ev.by);
        if (ev.by === PLAYER_SEAT || ev.target === PLAYER_SEAT) kickShake(0.85);
        else {
          // a bump right next to the player still rattles the camera a little
          sealPos(PLAYER_SEAT, tmp.w);
          const d = tmp.w.distanceTo(tmp.v);
          if (d < 7) kickShake(0.35 * (1 - d / 7));
        }
      } else if (ev.type === 'hit') {
        sealPos(ev.seat, tmp.v); sealUp(ev.seat, tmp.u);
        tmp.v.addScaledVector(tmp.u, 0.3);
        fx.puff(tmp.v, n(22), 0.75, 3.4, 0.8, ev.seat);
        fx.burst(tmp.v, n(10), { kind: Kind.Glint, color: [WHITE_HOT, SNOW], speed: 4, size0: 0.14, size1: 0.04, life: 0.5, drag: 2, grav: 4, add: 0.8, anchor: ev.seat });
        if (ev.item >= 0) fx.burst(tmp.v, n(6), { kind: Kind.Star, color: [STAR_GOLD, STAR_TEAL], speed: 3.4, size0: 0.36, size1: 0.22, life: 0.8, grav: 4, up: 0.3, spin: 8, anchor: ev.seat });
        if (ev.seat === PLAYER_SEAT) kickShake(1.0);
      } else if (ev.type === 'fish' && p) {
        const item = runner.config.track.items[ev.item];
        if (item) itemWorldPos(p, item, tmp.v); else sealPos(ev.seat, tmp.v);
        const hot = ev.teal ? TEAL_HOT : GOLD_HOT;
        fx.ring(tmp.v, hot, ev.teal ? 3.0 : 2.2, 0.42, 0.9, ev.seat);
        fx.burst(tmp.v, n(ev.teal ? 30 : 18), { kind: Kind.Glint, color: [hot, WHITE_HOT], speed: ev.teal ? 4.8 : 3.8, size0: 0.34, size1: 0.06, life: 0.7, drag: 2.2, grav: -0.5, add: 1, spin: 5, anchor: ev.seat });
        fx.burst(tmp.v, n(ev.teal ? 22 : 12), { kind: Kind.Mote, color: hot, speed: 2.2, size0: 0.18, size1: 0.03, life: 0.9, drag: 1.5, grav: -2.5, up: 0.2, add: 1, anchor: ev.seat });
      } else if (ev.type === 'finish' && p) {
        // the finish cannons fire from their muzzles: a big burst when the leader crosses the line,
        // a small one for every finisher after
        const big = fx.finishers === 0;
        fx.finishers++;
        // Glacier Run: the ice arch's crown bursts too (teal, gold and white confetti raining over the line)
        if (p.data.style !== 'canyon') {
          for (const c of archConfettiPoints(p)) {
            const count = n(big ? 60 : 14);
            for (let k = 0; k < count; k++) {
              const sp = 4 + Math.random() * 5;
              fx.pool.emit({
                x: c.p.x, y: c.p.y, z: c.p.z,
                vx: (c.d.x + (Math.random() - 0.5) * 0.9) * sp, vy: (c.d.y + (Math.random() - 0.5) * 0.4) * sp, vz: (c.d.z + (Math.random() - 0.5) * 0.9) * sp,
                life: 2.8 + Math.random() * 1.4, size0: 0.2 + Math.random() * 0.08, size1: 0.18, grav: 3.6, drag: 1.3, spin: 6 + Math.random() * 10,
                color: CONFETTI[k % CONFETTI.length]!, kind: Kind.Confetti, add: 0, delay: Math.random() * (big ? 0.3 : 0.1),
              });
            }
          }
        }
        for (const c of finishCannonMuzzles(p)) {
          fx.burst(c.p, n(big ? 14 : 5), { kind: Kind.Streak, color: [TEAL_HOT, GOLD_HOT, WHITE_HOT], speed: big ? 10 : 7, size0: 0.5, size1: 0.15, life: 0.5, drag: 3, add: 1, up: 0.5 });
          const count = n(big ? 150 : 36);
          for (let k = 0; k < count; k++) {
            // a cone round the barrel axis
            const sp = (big ? 9 : 6) + Math.random() * (big ? 7 : 4);
            const jx = (Math.random() - 0.5) * 0.7, jy = (Math.random() - 0.5) * 0.5, jz = (Math.random() - 0.5) * 0.7;
            fx.pool.emit({
              x: c.p.x, y: c.p.y, z: c.p.z, vx: (c.d.x + jx) * sp, vy: (c.d.y + jy) * sp + 2, vz: (c.d.z + jz) * sp,
              life: 2.6 + Math.random() * 1.4, size0: 0.2 + Math.random() * 0.08, size1: 0.18, grav: 4.2, drag: 1.1, spin: 6 + Math.random() * 10,
              color: CONFETTI[k % CONFETTI.length]!, kind: Kind.Confetti, add: 0, delay: Math.random() * (big ? 0.25 : 0.1),
            });
          }
        }
      } else if (ev.type === 'hop') {
        // a hop (Space): a small kick of snow off the belly at take-off (the landing puff is in the frame loop)
        sealPos(ev.seat, tmp.v); sealUp(ev.seat, tmp.u);
        tmp.v.addScaledVector(tmp.u, 0.15);
        fx.puff(tmp.v, n(8), 0.45, 2.0, 0.45, ev.seat);
      } else if (ev.type === 'ramp') {
        takeOff(ev.seat, n);
      } else if (ev.type === 'trick') {
        if (ev.ok) spinStart(ev.seat, ev.combo, n);
      } else if (ev.type === 'dash') {
        sealPos(ev.seat, tmp.v);
        fx.puff(tmp.v, n(10), 0.5, 2.2, 0.5, ev.seat);
      } else if (type === 'dive' || type === 'surface') {
        const seat = (ev as { seat?: number }).seat;
        if (seat !== undefined) { sealPos(seat, tmp.v); fx.diveSplash(tmp.v, type === 'dive' ? 1 : 0.7); }
      }
    }
  }), [runner, fx, tmp]);

  // test hook for screenshots (dev server, or any build with ?lookfx=1): fire an event's VFX on any seat
  useEffect(() => {
    if (prep || (!import.meta.env.DEV && !location.search.includes('lookfx=1'))) return;
    const w = window as unknown as { __lookFx?: unknown };
    w.__lookFx = {
      fire: (type: string, seat = PLAYER_SEAT, extra: Record<string, unknown> = {}) => {
        const ev = { type, tick: runner.state.tick, seat, by: seat, target: seat === 0 ? 1 : 0, item: -1, teal: false, good: true, place: 1, ...extra } as unknown as RaceEvent;
        handler.current?.([ev]);
      },
      splash: () => { sealPos(PLAYER_SEAT, tmp.v); fx.diveSplash(tmp.v); },
      lines: fx.lines,
      /** The race scene (layout checks). */
      scene: () => getThree().scene,
      /** Frame profile over n frames: per-pass draw calls, triangles, CPU and GPU time. */
      profile: (frames = 120) => profileFrames(getThree().gl, frames),
      /** Triangles in the scene by object name. */
      budget: () => sceneBudget(getThree().scene),
      /** Hide / show scene objects whose name or material name contains `part` (returns the count). */
      hide: (part: string, hidden = true) => {
        let n = 0;
        getThree().scene.traverse((o) => {
          const m = (o as unknown as { material?: { name?: string } }).material;
          if (o.name.includes(part) || (m && !Array.isArray(m) && (m.name ?? '').includes(part))) { o.visible = !hidden; n++; }
        });
        return n;
      },
      /** Freeze the sun shadow map (measures its per-frame cost). */
      shadowUpdate: (on: boolean) => { getThree().gl.shadowMap.autoUpdate = on; getThree().gl.shadowMap.needsUpdate = true; },
      dag: fx.dag,
      /** Player seal and camera in world space (framing checks). */
      where: () => {
        const cam = getThree().camera as PerspectiveCamera;
        const p = PLAYER_SEAT * 3;
        return { s: frameShared.s[PLAYER_SEAT], pos: [frameShared.pos[p], frameShared.pos[p + 1], frameShared.pos[p + 2]], fwd: [frameShared.fwd[p], frameShared.fwd[p + 1], frameShared.fwd[p + 2]], cam: cam.position.toArray(), fov: cam.fov };
      },
      /** Test camera offset (reference shots). */
      camera: cameraTest,
      framing: BOOST_FRAMING,
      /** Profiling switches: post chain pieces, reflections. */
      post: postDebug,
      reflections: (on: boolean) => setReflectionsEnabled(on),
      warmLog,
      /** Spread warm-up jobs (lobby prep and race mount): ms, programs, uploads, draw batches, frames. */
      warm: () => sceneWarmLog.slice(),
      /** Runtime quality controller: rung, scale, windows, step log; `dynresFreeze(true)` holds it (old names kept for scripts). */
      dynres: () => governorDebug(),
      dynresFreeze: (on: boolean) => governorFreeze(on),
      /** Old seal path on/off (before/after timing). */
      baseline: (on: boolean) => { sealPerf.baseline = on; },
      /** Switch High/Medium from tests. */
      tier: (t: 'high' | 'medium') => setLookTier(t),
      pool: fx.pool,
      /** Snapshot of the live VFX state (tests). */
      debug: () => {
        const me = runner.state.seals[PLAYER_SEAT]!;
        return {
          lines: fx.lines.mesh.material.uniforms.uIntensity!.value, linesVisible: fx.lines.mesh.visible, speed: frameShared.speed[PLAYER_SEAT],
          boostTicks: me.boostTicksLeft, phase: runner.state.phase, poolTime: fx.pool.time, shake: frameShared.shake,
        };
      },
      /** Freeze the VFX clock after `ms` (screenshots are slow); `hold(-1)` releases. */
      hold: (ms: number) => { if (ms < 0) { freeze.current = -1; return; } freeze.current = performance.now() + ms; },
    };
    return () => { delete w.__lookFx; };
  }, [runner, fx, tmp, prep]);

  const seen = useMemo(() => new Set<number>(), []);
  useFrame((state, dtRaw) => {
    const dt = Math.min(dtRaw, 0.05);
    const cam = state.camera.position;
    const st = runner.state;
    const rnd = Math.random;
    const racing = st.phase !== 'countdown';
    const P = profile();
    const med = P.sprayRate < 1;
    const n = burstCount(P);
    let rivalTrails = 0;
    const time = fx.pool.time;
    seen.clear();
    const camFwd = state.camera.getWorldDirection(tmp.fwdCam);
    for (let seat = 0; seat < runner.seats; seat++) fx.pool.setAnchor(seat, frameShared.pos[seat * 3]!, frameShared.pos[seat * 3 + 1]!, frameShared.pos[seat * 3 + 2]!);

    for (let seat = 0; seat < runner.seats; seat++) {
      const seal = st.seals[seat]!;
      const speed = frameShared.speed[seat]!;
      sealPos(seat, tmp.v);
      const d2 = tmp.v.distanceToSquared(cam);
      tmp.f.set(frameShared.fwd[seat * 3]!, frameShared.fwd[seat * 3 + 1]!, frameShared.fwd[seat * 3 + 2]!);
      tmp.r.set(frameShared.right[seat * 3]!, frameShared.right[seat * 3 + 1]!, frameShared.right[seat * 3 + 2]!);
      sealUp(seat, tmp.u);
      const boosting = racing && (seal.boostTicksLeft > 0 || seal.anim === 'boost');

      tmp.tail.copy(tmp.v).addScaledVector(tmp.f, -1.45).addScaledVector(tmp.u, 0.26);
      // DAG boost trail. Priority: rivals AHEAD in view (the long bright braid, the star) > the
      // player (lifted, streaming past the lower screen) > rivals behind (short; none on Medium)
      {
        const left = seal.boostTicksLeft;
        const total = seal.boostTicksTotal;
        const dagOn = racing && seal.route === 0 && seal.finishTick < 0 && left > 0;
        const startTick = left > 0 && total > 0 ? st.tick - (total - left) : null;
        let tier: DagTier | null = null;
        if (seat === PLAYER_SEAT) tier = DAG_TIER_PLAYER;
        else if (rivalTrails < P.dagRivals) {
          const ahead = frameShared.s[seat]! > frameShared.s[PLAYER_SEAT]! - 0.5;
          tmp.w.copy(tmp.v).sub(cam);
          const inView = d2 < 60 * 60 && tmp.w.dot(camFwd) > 0;
          if (ahead && inView) tier = med ? DAG_TIER_AHEAD_MEDIUM : DAG_TIER_AHEAD_HIGH;
          else if (!ahead && !med && d2 < 25 * 25) tier = DAG_TIER_BEHIND;
          if (tier && dagOn) rivalTrails++;
        }
        fx.dag.feed(seat, runner.config.seed, st.tick, frameShared.alpha, TICK_HZ, fx.pool.time, dagOn, false,
          frameShared.s[seat]!, frameShared.lat[seat]!, speed, tier, startTick);
      }

      // ramp tricks: track the jump (the sim clears it on landing), ribbons and pops while spinning, the landing
      const wasAir = fx.air[seat]! > 0;
      fx.air[seat] = seal.airTicks;
      if (seal.airTicks > 0) {
        if (!wasAir) { fx.jump.combo[seat] = 0; fx.jump.ok[seat] = 0; fx.jump.stuck[seat] = 0; }
        fx.jump.mega[seat] = seal.airMax >= RULES.MEGA_AIR_TICKS ? 1 : 0;
        fx.jump.hop[seat] = seal.hopAir ? 1 : 0;
        if (seal.trick === 1) { fx.jump.ok[seat] = 1; fx.jump.combo[seat] = Math.max(fx.jump.combo[seat]!, seal.combo); }
        if (seal.land === 1) fx.jump.stuck[seat] = 1;
        if (racing) airTricks(seat, seal, d2, time, n, P);
      } else { fx.spin.ticks[seat] = 0; fx.spin.combo[seat] = 0; }
      if (wasAir && seal.airTicks === 0 && racing && d2 < 60 * 60) landing(seat, d2, seal.stunTicks > 0, n, time);
      // a wipeout tumble: snow sprays off the rolling seal for a moment
      const sinceWipe = time - fx.spin.wipeT[seat]!;
      if (sinceWipe >= 0 && sinceWipe < 0.75 && d2 < 40 * 40) {
        const k = (seat === PLAYER_SEAT ? 1 : 0.5) * P.sprayRate * (1 - sinceWipe / 0.75);
        if (rnd() < k) fx.puff(tmp.v, 2, 0.6, 2.6, 0.5, seat);
        if (rnd() < k) fx.burst(tmp.v, 2, { kind: Kind.Soft, color: [SPRAY_SHADE, SPRAY_GRAIN], speed: 4.5, size0: 0.14, size1: 0.1, life: 0.55, grav: 11, drag: 0.8, up: 0.4, alpha: 1, anchor: seat });
      }

      // the groove the belly presses into the snow (on the snow only: not in the air, swimming or diving)
      fx.trails.feed(seat, time, tmp.v, tmp.r, tmp.u, racing && speed > 2 && seal.airTicks === 0 && frameShared.hop[seat]! < 0.12
        && seal.anim !== 'dive' && seal.finishTick < 0);

      // lane changes and bends throw more snow: the seal's sideways speed, smoothed
      const lat = frameShared.lat[seat]!;
      const side = dt > 0 ? Math.min(1.5, Math.abs(lat - fx.latPrev[seat]!) / dt / 3) : 0;
      fx.latPrev[seat] = lat;
      fx.turn[seat]! += (side - fx.turn[seat]!) * Math.min(1, dt * 8);

      // snow spray off the belly: powder fans to both sides, granules and glints
      if (!racing || speed < 4 || seal.airTicks > 0 || d2 > 60 * 60) continue;
      const near = d2 < 25 * 25;
      const rate = (med ? 18 : 44) * P.sprayRate * (speed / 18) * (boosting ? 1.8 : 1) * (1 + 1.2 * fx.turn[seat]!) * (near ? 1 : 0.35);
      const nf = rate * dt;
      let count = Math.floor(nf) + (rnd() < nf - Math.floor(nf) ? 1 : 0);
      while (count-- > 0) {
        const side = rnd() < 0.5 ? -1 : 1;
        const roll = rnd();
        const kind = roll < 0.45 ? 0 : roll < 0.8 ? 1 : 2; // fan puff, granule, glint
        const out = kind === 0 ? 2.4 + rnd() * 2.4 : 2.0 + rnd() * 3.4;
        // from the belly's sides, just behind the flippers
        const bx = tmp.v.x - tmp.f.x * (0.3 + rnd() * 0.3) + tmp.r.x * side * 0.4;
        const by = tmp.v.y + 0.08;
        const bz = tmp.v.z - tmp.f.z * (0.3 + rnd() * 0.3) + tmp.r.z * side * 0.4;
        // carried with the seal (anchored): the chase camera rides along at the same speed, so
        // world-space spray would vanish behind the lens in a few frames; relative to the seal
        // it peels back and out, like the art
        const lift = kind === 0 ? 1.1 + rnd() * 1.5 : 1.8 + rnd() * 2.6;
        const backV = (kind === 0 ? 0.8 + rnd() * 2.0 : 1.5 + rnd() * 2.5) * Math.min(1.4, speed / 18);
        const vx = -tmp.f.x * backV + tmp.r.x * side * out + tmp.u.x * lift;
        const vy = -tmp.f.y * backV + tmp.r.y * side * out + tmp.u.y * lift;
        const vz = -tmp.f.z * backV + tmp.r.z * side * out + tmp.u.z * lift;
        if (kind === 0) {
          fx.pool.emit({
            x: bx, y: by, z: bz, vx, vy, vz, life: 0.45 + rnd() * 0.3, size0: 0.14, size1: 0.45 + rnd() * 0.35,
            grav: 2.4, drag: 1.6, color: boosting && rnd() < 0.3 ? TEAL : rnd() < 0.4 ? SPRAY_LIT : SPRAY_SHADE,
            alpha: boosting ? 0.5 : 0.45, add: boosting ? 0.12 : 0, kind: Kind.Soft, anchor: seat,
          });
        } else if (kind === 1) {
          fx.pool.emit({
            x: bx, y: by, z: bz, vx, vy, vz, life: 0.35 + rnd() * 0.3, size0: 0.06 + rnd() * 0.04, size1: 0.025,
            grav: 7, drag: 1.6, color: SPRAY_GRAIN, alpha: 1, add: 0, kind: Kind.Mote, anchor: seat,
          });
        } else {
          fx.pool.emit({
            x: bx, y: by, z: bz, vx, vy, vz, life: 0.3 + rnd() * 0.25, size0: 0.11, size1: 0.02,
            grav: 5, drag: 2.2, color: boosting ? SPRAY_TEAL_GLINT : SPRAY_GLINT, alpha: 1, add: 1, kind: Kind.Glint, spin: 6, anchor: seat,
          });
        }
      }
    }

    // fish twinkle: glints around uncollected fish ahead of the player
    const p = frameShared.path;
    if (p && rnd() < (med ? 0.5 : 1)) {
      const ps = frameShared.s[PLAYER_SEAT]!;
      const items = runner.config.track.items;
      for (let tries = 0; tries < (med ? 2 : 5); tries++) {
        const it = items[Math.floor(rnd() * items.length)];
        if (!it || (it.kind !== 'fish' && it.kind !== 'teal-fish')) continue;
        const s = it.s / 1000;
        if (s < ps || s > ps + 60 || (st.claimed[it.id] ?? -1) >= 0) continue;
        itemWorldPos(p, it, tmp.w);
        const teal = it.kind === 'teal-fish';
        fx.pool.emit({
          x: tmp.w.x + (rnd() - 0.5) * 0.8, y: tmp.w.y + (rnd() - 0.4) * 0.7, z: tmp.w.z + (rnd() - 0.5) * 0.8,
          vy: 0.35, life: 0.55 + rnd() * 0.3, size0: teal ? 0.3 : 0.24, size1: 0.02, drag: 0.5,
          color: teal ? TEAL_HOT : GOLD_HOT, add: 1, kind: Kind.Glint, spin: 3,
        });
      }
    }

    const frozen = freeze.current > 0 && performance.now() >= freeze.current;
    fx.pool.update(frozen ? 0 : dt);
    fx.trails.update(fx.pool.time);
    fx.ribbons.update(fx.pool.time, pivotOf, fwdOf, cam);
    fx.rings.update(fx.pool.time);
    if (frameShared.path) {
      const sz = state.gl.getDrawingBufferSize(tmp.size);
      fx.dag.update(fx.pool.time, frameShared.path, sz.x, sz.y, true, state.camera.position);
    }

    // speed lines while the player boosts, a hint at top speed
    const me = st.seals[PLAYER_SEAT]!;
    const results = useUi.getState().screen === 'results';
    const meBoost = racing && !results && me.finishTick < 0 && me.boostTicksLeft > 0;
    const topSpeed = Math.max(0, Math.min(1, (frameShared.speed[PLAYER_SEAT]! - 22) / 6)) * 0.25;
    // the burst after a landed trick or a dash panel streaks too, a little lighter than a boost
    const meDash = racing && !results && me.finishTick < 0 && me.dashTicks > 0 ? 0.55 : 0;
    const lineTarget = meBoost ? 0.8 : racing && !results && me.route === 0 ? Math.max(topSpeed, meDash) : meDash;
    fx.lines.update(frozen ? 0 : dt, fx.pool.time, state.camera as PerspectiveCamera, lineTarget, false);
  });

  return (
    <group>
      <primitive object={fx.trails.mesh} />
      <primitive object={fx.pool.mesh} />
      <primitive object={fx.dag.blocks} />
      <primitive object={fx.dag.strands} />
      <primitive object={fx.lines.mesh} />
      <primitive object={fx.ribbons.mesh} />
      <primitive object={fx.rings.mesh} />
      {path && <Interactions runner={runner} />}
      {track === 'glacier' && <BonusVista />}
      {track === 'canyon' && path && path.branches.some((b) => b.kind === 'dive') && <DiveSurface path={path} />}
      <Lighting track={track} />
      {path && <TrackShafts path={path} track={track} />}
      <AutoBlobShadows scene={getThree().scene} />
      {!prep && <PostFX track={track} />}
      {!prep && <QualityGovernor />}
    </group>
  );
}
