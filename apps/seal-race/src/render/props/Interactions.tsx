/**
 * The interaction pack, client side (the sim's interaction pack API):
 *  - snowball pickups on the track: a glowing snowball over a little ice pedestal, a soft pulse, hidden
 *    while claimed (they respawn);
 *  - thrown snowballs (`state.snowballs`): the snowball, small, flying a low arc along its route
 *    and lane, interpolated like the seals, with a trail of snow sparkles; hit = a snow burst and a dizzy
 *    shimmer on the victim, miss = a puff where it falls;
 *  - knocked-loose charges (`state.drops`): a golden fish pops out of the victim in a short arc, lands in
 *    its lane ahead, glows and bobs, with a shrinking gold ring showing the time left; a claim = the
 *    normal fish pickup sparkle;
 *  - the revenge mark: the seal that last bumped the LOCAL player gets a faint red fresnel outline (not on
 *    LOW) and a small red triangle above it while the mark lasts; a revenge = a red-gold flash;
 *  - Seal Train streaks and "thanks for the ride": a mint sparkle (the HUD shows the banners).
 * HUD pops ("-1/3 charge", "Revenge!", train banners) go through `ui/InteractPops.tsx`. Sounds are AUDIO's.
 * Everything reads the sim state and events; nothing here feeds back into the race.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, Color, CylinderGeometry, DoubleSide, Group, InstancedMesh, Matrix4, MeshBasicMaterial, MeshStandardMaterial,
  Quaternion, RingGeometry, ShaderMaterial, SphereGeometry, Sprite, SpriteMaterial, Vector3,
} from 'three';
import type { Material } from 'three';
import { getModel } from '../models/ModelLibrary';
import { slideHandWorld } from '../seal/slide';
import { frameAt, lateralOfLane, makeFrame, routeS } from '../trackPath';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';
import type { RaceRunner } from '../../game/loop';
import { profile } from '../look/quality';
import { fxGoldClaim, fxRevenge, fxSnowHit, fxSnowPuff, fxSnowTrail, fxTrainSpark } from '../Effects';
import { interactPop } from '../../ui/InteractPops';

/** Sim state of the pack (typed loosely until every client build has the new sim types). */
interface Snowball { id: number; seat: number; route: number; s: number; laneX: number; dLaneX: number; v: number; ticksLeft: number }
interface Drop { id: number; route: number; s: number; lane: number; parts: number; expires: number; from: number }
interface PackState { snowballs?: Snowball[]; drops?: Drop[] }
interface PackSeal { mark?: number; markTicks?: number }
type PackEvent = { type: string; seat?: number; target?: number; by?: number; id?: number; drop?: number; partner?: number; leader?: number; seconds?: number; item?: number };

const MAX_BALLS = 16, MAX_DROPS = 16;
const THROW_TICKS = 48;
/** Target sizes (m): the flying snowball, the one on the pickup pedestal, a knocked-loose fish. */
const BALL_SIZE = 0.34, PICKUP_BALL = 0.42, DROP_FISH = 0.62;

/** Scale that makes a library model `size` metres across (models differ in their own units). */
function fitScale(name: string, size: number): number {
  let r = 0;
  for (const p of getModel(name).parts) { p.geometry.computeBoundingSphere(); r = Math.max(r, p.geometry.boundingSphere?.radius ?? 0); }
  return r > 0 ? size / (2 * r) : size;
}

function triangleTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  g.fillStyle = 'rgba(255,72,72,1)';
  g.strokeStyle = 'rgba(255,240,220,0.95)';
  g.lineWidth = 5;
  g.beginPath(); g.moveTo(32, 54); g.lineTo(8, 12); g.lineTo(56, 12); g.closePath();
  g.fill(); g.stroke();
  return new CanvasTexture(c);
}

/** Additive red fresnel shell: the cheap, instancing-friendly "outline" of the marked seal. */
function markShellMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    uniforms: { uColor: { value: new Color('#ff3b3b').multiplyScalar(1.6) }, uAlpha: { value: 0 } },
    vertexShader: /* glsl */ `
      varying vec3 vN; varying vec3 vV;
      void main() {
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        vN = normalize(normalMatrix * normal); vV = normalize(-mv.xyz);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: /* glsl */ `
      uniform vec3 uColor; uniform float uAlpha;
      varying vec3 vN; varying vec3 vV;
      void main() {
        float f = pow(clamp(1.0 - abs(dot(normalize(vN), normalize(vV))), 0.0, 1.0), 2.5);
        gl_FragColor = vec4(uColor * f * uAlpha, 1.0);
      }`,
    transparent: true, depthWrite: false, blending: AdditiveBlending,
  });
}

function instancedParts(name: string, cap: number, mat?: (m: Material) => Material): InstancedMesh[] {
  return getModel(name).parts.map((p) => {
    const m = new InstancedMesh(p.geometry, mat ? mat(p.material) : p.material, cap);
    m.count = 0;
    m.frustumCulled = false;
    return m;
  });
}

export function Interactions({ runner }: { runner: RaceRunner }) {
  const setup = useMemo(() => {
    const g = new Group();
    g.name = 'interactions';
    // pickups: the static items of kind 'snowball-pickup'
    const items = runner.config.track.items.filter((it) => (it.kind as string) === 'snowball-pickup');
    const pickupBall = instancedParts('snowball', Math.max(1, items.length));
    const pedestalMat = new MeshStandardMaterial({ color: '#c7f2ff', roughness: 0.25, emissive: '#2fe6d6', emissiveIntensity: 0.6, transparent: true, opacity: 0.92 });
    pedestalMat.name = 'pickup/pedestal';
    const pedestal = new InstancedMesh(new CylinderGeometry(0.28, 0.4, 0.42, 14, 1).translate(0, 0.21, 0), pedestalMat, Math.max(1, items.length));
    const f = makeFrame();
    const bases = items.map((it) => {
      const lat = it.lanes.reduce((a, l) => a + lateralOfLane(l), 0) / Math.max(1, it.lanes.length);
      frameAt(frameShared.path!, routeS(it.route ?? 0, it.s / 1000), f);
      const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
      return { id: it.id, p: f.p.clone().addScaledVector(f.r, lat), q, up: f.u.clone() };
    });
    bases.forEach((b, i) => pedestal.setMatrixAt(i, new Matrix4().compose(b.p, b.q, new Vector3(1, 1, 1))));
    pedestal.count = bases.length;
    pedestal.computeBoundingSphere();
    for (const m of pickupBall) { m.count = bases.length; m.frustumCulled = false; }
    // projectiles and drops
    const balls = instancedParts('snowball', MAX_BALLS);
    const dropMat = new Map<Material, Material>();
    const fishFor = (m: Material) => {
      let x = dropMat.get(m);
      if (!x) { const c = (m as MeshStandardMaterial).clone(); c.emissive = new Color('#ffb840'); c.emissiveIntensity = 0.8; c.name = 'drop/fish'; x = c; dropMat.set(m, x); }
      return x;
    };
    const fish = instancedParts('fish', MAX_DROPS, fishFor);
    // one pass (forceSinglePass): additive, so three's back-then-front passes drew the same image and flipped the program
    const ringMat = new MeshBasicMaterial({ color: new Color('#ffc56b').multiplyScalar(1.8), transparent: true, opacity: 0.85, depthWrite: false, blending: AdditiveBlending, side: DoubleSide, toneMapped: false, forceSinglePass: true });
    const rings = new InstancedMesh(new RingGeometry(0.5, 0.62, 40).rotateX(-Math.PI / 2), ringMat, MAX_DROPS);
    rings.count = 0; rings.frustumCulled = false;
    // the mark
    const shellMat = markShellMaterial();
    const shell = new InstancedMesh(new SphereGeometry(1, 20, 12), shellMat, 1);
    shell.count = 0; shell.frustumCulled = false;
    const tri = new Sprite(new SpriteMaterial({ map: triangleTexture(), depthTest: false, transparent: true }));
    tri.scale.set(0.3, 0.3, 1); tri.visible = false; tri.renderOrder = 20;
    for (const m of [...pickupBall, ...balls, ...fish]) g.add(m);
    g.add(pedestal, rings, shell, tri);
    const k = { ball: fitScale('snowball', BALL_SIZE), pickup: fitScale('snowball', PICKUP_BALL), fish: fitScale('fish', DROP_FISH) };
    return {
      k, g, bases, pickupBall, pedestal, pedestalMat, balls, fish, rings, shell, shellMat, tri,
      ballPos: new Map<number, Vector3>(), dropPos: new Map<number, Vector3>(),
      dropSeen: new Map<number, { t0: number; from: Vector3; total: number }>(),
      m: new Matrix4(), q: new Quaternion(), v: new Vector3(), w: new Vector3(), s: new Vector3(), f: makeFrame(), zero: new Matrix4().makeScale(0, 0, 0),
      hidden: new Uint8Array(Math.max(1, items.length)).fill(2),
    };
  }, [runner]);

  useEffect(() => () => {
    setup.pedestal.geometry.dispose(); setup.pedestalMat.dispose(); setup.rings.geometry.dispose(); (setup.rings.material as Material).dispose();
    setup.shell.geometry.dispose(); setup.shellMat.dispose(); (setup.tri.material as SpriteMaterial).map?.dispose(); (setup.tri.material as SpriteMaterial).dispose();
    for (const m of [...setup.pickupBall, ...setup.balls, ...setup.fish]) m.dispose();
  }, [setup]);

  // events: FX at the right spots, and the HUD pops for the local player
  // test hook (dev only): window.__interactTest = { fire(event), fake: { snowballs?, drops?, mark?, held? } }
  const fake = useMemo(() => ({ snowballs: null as Snowball[] | null, drops: null as Drop[] | null, mark: -1 }), []);
  const handle = useMemo(() => ({ fn: null as ((events: readonly unknown[]) => void) | null }), []);
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    const w = window as unknown as { __interactTest?: unknown };
    w.__interactTest = { fire: (ev: PackEvent) => handle.fn?.([{ tick: runner.state.tick, ...ev }]), fake };
    return () => { delete w.__interactTest; };
  }, [runner, fake, handle]);

  useEffect(() => runner.onEvents(handle.fn = (events) => {
    const seatPos = (seat: number, out: Vector3) => out.set(frameShared.pos[seat * 3]!, frameShared.pos[seat * 3 + 1]!, frameShared.pos[seat * 3 + 2]!);
    const seatUp = (seat: number, out: Vector3) => out.set(frameShared.up[seat * 3]!, frameShared.up[seat * 3 + 1]!, frameShared.up[seat * 3 + 2]!);
    const me = PLAYER_SEAT;
    for (const raw of events) {
      const ev = raw as unknown as PackEvent;
      // dev/test counter: window.__interact[type] (headless checks)
      if (import.meta.env.DEV) { const w = window as unknown as { __interact?: Record<string, number> }; (w.__interact ??= {})[ev.type] = (w.__interact[ev.type] ?? 0) + 1; }
      switch (ev.type) {
        case 'throw':
          if (ev.seat !== undefined) { seatPos(ev.seat, setup.v); seatUp(ev.seat, setup.w); fxSnowPuff(setup.v.addScaledVector(setup.w, 0.6)); }
          break;
        case 'snow-hit':
          if (ev.target !== undefined) { seatPos(ev.target, setup.v); seatUp(ev.target, setup.w); fxSnowHit(setup.v.addScaledVector(setup.w, 0.35), setup.w, ev.target); }
          if (ev.target === me) interactPop('Snowball!', 'bad');
          break;
        case 'snow-miss': {
          const p = ev.id !== undefined ? setup.ballPos.get(ev.id) : undefined;
          if (p) fxSnowPuff(p);
          break;
        }
        case 'bump-knock':
          if (ev.target === me) interactPop('-1/3 charge', 'bad');
          break;
        case 'drop-claim': {
          const p = ev.drop !== undefined ? setup.dropPos.get(ev.drop) : undefined;
          if (ev.seat !== undefined) { if (p) setup.v.copy(p); else seatPos(ev.seat, setup.v); fxGoldClaim(setup.v, ev.seat); }
          if (ev.seat === me) interactPop('+1/3 charge', 'gold');
          break;
        }
        case 'revenge':
          if (ev.seat !== undefined) { seatPos(ev.seat, setup.v); seatUp(ev.seat, setup.w); fxRevenge(setup.v.addScaledVector(setup.w, 0.4), ev.seat); }
          if (ev.seat === me) interactPop('Revenge!', 'revenge');
          break;
        case 'train-streak':
          if (ev.seat !== undefined && ev.partner !== undefined) {
            seatPos(ev.seat, setup.v); seatPos(ev.partner, setup.w); fxTrainSpark(setup.v.lerp(setup.w, 0.5), ev.seat);
            if (ev.seat === me) {
              const k = Math.max(1, Math.round((ev.seconds ?? 5) / 5));
              interactPop(`Train streak ×${k}`, 'mint', `${runner.seatName(ev.seat)} + ${runner.seatName(ev.partner)}`);
            }
          }
          break;
        case 'train-thanks':
          if (ev.seat === me) interactPop('Thanks for the ride!', 'mint');
          else if (ev.leader === me && ev.seat !== undefined) interactPop(`${runner.seatName(ev.seat)} says thanks for the ride!`, 'mint-small');
          if (ev.seat !== undefined) { seatPos(ev.seat, setup.v); fxTrainSpark(setup.v, ev.seat); }
          break;
        case 'pickup':
          if (ev.seat !== undefined) { seatPos(ev.seat, setup.v); seatUp(ev.seat, setup.w); fxTrainSpark(setup.v.addScaledVector(setup.w, 0.5), ev.seat); }
          if (ev.seat === me) interactPop('Snowball ready: E', 'info');
          break;
        default:
          break;
      }
    }
  }), [runner, setup, handle]);

  useFrame((state) => {
    const path = frameShared.path;
    if (!path) return;
    const st = runner.state as unknown as PackState & { tick: number; claimed: Int32Array | number[]; seals: PackSeal[] };
    const alpha = runner.alphaHint;
    const t = state.clock.elapsedTime;
    const { m, q, v, s, f } = setup;

    // pickups: bob and spin the snowball, pulse the pedestal; hide while claimed
    setup.pedestalMat.emissiveIntensity = 0.45 + 0.35 * (0.5 + 0.5 * Math.sin(t * 2.6));
    setup.bases.forEach((b, i) => {
      const gone = (st.claimed[b.id] ?? -1) >= 0;
      if (gone) {
        if (setup.hidden[i] !== 1) {
          setup.pedestal.setMatrixAt(i, setup.zero); setup.pedestal.instanceMatrix.needsUpdate = true;
          for (const mm of setup.pickupBall) { mm.setMatrixAt(i, setup.zero); mm.instanceMatrix.needsUpdate = true; }
          setup.hidden[i] = 1;
        }
        return;
      }
      if (setup.hidden[i] !== 0) { setup.pedestal.setMatrixAt(i, m.compose(b.p, b.q, s.set(1, 1, 1))); setup.pedestal.instanceMatrix.needsUpdate = true; setup.hidden[i] = 0; }
      v.copy(b.p).addScaledVector(b.up, 0.78 + Math.sin(t * 2.2 + b.id) * 0.08);
      q.copy(b.q).multiply(setup.q.setFromAxisAngle(s.set(0, 1, 0), t * 1.4 + b.id));
      m.compose(v, q, s.setScalar(setup.k.pickup));
      for (const mm of setup.pickupBall) { mm.setMatrixAt(i, m); mm.instanceMatrix.needsUpdate = true; }
    });

    // thrown snowballs: interpolated along route and lane, a low arc, spinning, with sparkles
    const balls = fake.snowballs ?? st.snowballs ?? [];
    let nb = 0;
    setup.ballPos.clear();
    for (const b of balls) {
      if (nb >= MAX_BALLS) break;
      const sM = routeS(b.route, (b.s + b.v * alpha) / 1000);
      const lat = lateralOfLane((b.laneX + b.dLaneX * alpha) / 1000);
      frameAt(path, sM, f);
      const k = Math.min(1, Math.max(0, 1 - (b.ticksLeft - alpha) / THROW_TICKS));
      const h = 0.7 + 3.4 * k * (1 - k);
      const p = new Vector3().copy(f.p).addScaledVector(f.r, lat).addScaledVector(f.u, h);
      // SEAL (marked edit): for the first moments the ball leaves the thrower's raised flipper (the
      // throw pose's hand), blending onto the sim's arc
      if (k < 0.25 && slideHandWorld(b.seat, v)) p.lerp(v, 1 - k / 0.25);
      setup.ballPos.set(b.id, p);
      q.setFromAxisAngle(f.r, -t * 14);
      m.compose(p, q, s.setScalar(setup.k.ball));
      for (const mm of setup.balls) mm.setMatrixAt(nb, m);
      fxSnowTrail(p);
      nb++;
    }
    for (const mm of setup.balls) { mm.count = nb; mm.instanceMatrix.needsUpdate = true; }

    // drops: pop out of the victim in an arc, then bob in place with a shrinking ring
    const drops = fake.drops ?? st.drops ?? [];
    let nd = 0;
    const now = performance.now() / 1000;
    const live = new Set<number>();
    setup.dropPos.clear();
    for (const d of drops) {
      if (nd >= MAX_DROPS) break;
      live.add(d.id);
      frameAt(path, routeS(d.route, d.s / 1000), f);
      const ground = new Vector3().copy(f.p).addScaledVector(f.r, lateralOfLane(d.lane));
      let seen = setup.dropSeen.get(d.id);
      if (!seen) {
        const from = new Vector3(frameShared.pos[d.from * 3]!, frameShared.pos[d.from * 3 + 1]!, frameShared.pos[d.from * 3 + 2]!).addScaledVector(f.u, 0.6);
        seen = { t0: now, from, total: Math.max(1, d.expires - st.tick) };
        setup.dropSeen.set(d.id, seen);
      }
      const a = Math.min(1, (now - seen.t0) / 0.45);
      const rest = v.copy(ground).addScaledVector(f.u, 0.5 + Math.sin(t * 3 + d.id) * 0.08);
      const p = new Vector3().lerpVectors(seen.from, rest, a).addScaledVector(f.u, a < 1 ? 1.6 * a * (1 - a) * 2 : 0);
      setup.dropPos.set(d.id, p);
      q.setFromRotationMatrix(setup.m.makeBasis(f.r.clone().negate(), f.u, f.t)).multiply(setup.q.setFromAxisAngle(s.set(0, 1, 0), t * 2.4 + d.id));
      m.compose(p, q, s.setScalar(setup.k.fish));
      for (const mm of setup.fish) mm.setMatrixAt(nd, m);
      const left = Math.max(0, Math.min(1, (d.expires - st.tick - alpha) / seen.total));
      q.setFromRotationMatrix(setup.m.makeBasis(f.r.clone().negate(), f.u, f.t));
      m.compose(v.copy(ground).addScaledVector(f.u, 0.04), q, s.set(0.4 + 0.8 * left, 1, 0.4 + 0.8 * left));
      setup.rings.setMatrixAt(nd, m);
      nd++;
    }
    for (const id of setup.dropSeen.keys()) if (!live.has(id)) setup.dropSeen.delete(id);
    for (const mm of setup.fish) { mm.count = nd; mm.instanceMatrix.needsUpdate = true; }
    setup.rings.count = nd; setup.rings.instanceMatrix.needsUpdate = true;

    // the local player's mark: a red rim on that seal (not on LOW) and a red triangle above it
    const mine = st.seals[PLAYER_SEAT];
    const mark = fake.mark >= 0 ? fake.mark : mine && (mine.markTicks ?? 0) > 0 ? (mine.mark ?? -1) : -1;
    if (mark >= 0 && mark !== PLAYER_SEAT) {
      const o = mark * 3;
      const p = v.set(frameShared.pos[o]!, frameShared.pos[o + 1]!, frameShared.pos[o + 2]!);
      const up = setup.w.set(frameShared.up[o]!, frameShared.up[o + 1]!, frameShared.up[o + 2]!);
      const fw = new Vector3(frameShared.fwd[o]!, frameShared.fwd[o + 1]!, frameShared.fwd[o + 2]!);
      setup.tri.visible = true;
      setup.tri.position.copy(p).addScaledVector(up, 1.55 + Math.sin(t * 4) * 0.05);
      // smaller when close (it was large at chase-camera range), never below a readable size far off
      const dc = state.camera.position.distanceTo(setup.tri.position);
      setup.tri.scale.setScalar(Math.min(0.42, Math.max(0.2, dc * 0.03)));
      if (profile().tier !== 'low') {
        const r = new Vector3().crossVectors(up, fw).normalize();
        q.setFromRotationMatrix(setup.m.makeBasis(r, up, fw));
        m.compose(p.clone().addScaledVector(up, 0.32), q, s.set(0.62, 0.48, 1.05));
        setup.shell.setMatrixAt(0, m);
        setup.shell.count = 1;
        setup.shell.instanceMatrix.needsUpdate = true;
        setup.shellMat.uniforms.uAlpha!.value = 0.55 + 0.25 * Math.sin(t * 5);
      } else setup.shell.count = 0;
    } else {
      setup.tri.visible = false;
      setup.shell.count = 0;
    }
  });

  return <primitive object={setup.g} />;
}
