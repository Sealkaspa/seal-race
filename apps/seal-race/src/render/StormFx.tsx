/**
 * Final sprint DAG storm, the 3-D side. The sim decides
 * everything (RaceState.stormTick, SealState.stormGrant, events 'storm' and
 * 'storm-charge'); this draws it:
 *  - every DAG trail ~1.8x brighter and ~2x longer while the storm runs
 *    (fx/dagTrail.ts setDagStorm, eased in over STORM_IN s and out at the end);
 *  - light sparks drifting down around the camera (one Points draw; the count
 *    follows the tier's particle budget, so LOW stays cheap);
 *  - for a receiver: a glowing gold charge orb drops beside the player's seal
 *    and is absorbed (one sprite);
 *  - the HUD state (ui/stormStore.ts) for the banner, the timer chip, the toast
 *    and the boost ring flash.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, BufferAttribute, BufferGeometry, CanvasTexture, Color, Points, ShaderMaterial, Sprite, SpriteMaterial, Vector3,
} from 'three';
import { RULES, TICK_HZ } from '../game/sim';
import type { RaceState } from '../game/sim';
import { PLAYER_SEAT } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import { setDagStorm } from './fx/dagTrail';
import { frameShared } from './shared';
import { profile } from './look/quality';
import { resetStorm, useStorm } from '../ui/stormStore';
import type { StormRole } from '../ui/stormStore';

/** Ease in / out of the storm look, seconds. */
const STORM_IN = 1.2;
const STORM_OUT = 1.5;
/** Sparks: the most there are (HIGH), and the box round the camera they drift through (metres). */
const SPARKS_MAX = 160;
const BOX = { x: 14, yLo: -1, yHi: 9, zNear: 1, zFar: 34 };
/** The receiver's charge orb: drop, glow, absorb (seconds). */
const ORB_DROP = 0.7;
const ORB_HOLD = 0.35;
const ORB_IN = 0.35;

const SPARK_VERT = /* glsl */ `
attribute float aSeed;
uniform float uSize;
uniform float uLevel;
varying float vSeed;
void main() {
  vSeed = aSeed;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_Position = projectionMatrix * mv;
  gl_PointSize = uSize * (0.6 + 0.8 * fract(aSeed * 7.13)) * uLevel / max(1.0, -mv.z) * 10.0;
}`;
const SPARK_FRAG = /* glsl */ `
uniform float uTime;
uniform float uLevel;
varying float vSeed;
void main() {
  vec2 d = gl_PointCoord - 0.5;
  float r = length(d) * 2.0;
  float a = (1.0 - smoothstep(0.15, 1.0, r)) * (0.55 + 0.45 * sin(uTime * 7.0 + vSeed * 40.0));
  // teal mostly, some gold, a few violet
  float k = fract(vSeed * 3.7);
  vec3 c = k < 0.6 ? vec3(0.45, 1.0, 0.92) : k < 0.85 ? vec3(1.0, 0.8, 0.42) : vec3(0.72, 0.6, 1.0);
  gl_FragColor = vec4(c * a * 1.6 * uLevel, 0.0);
}`;

function orbTexture(): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grd.addColorStop(0, 'rgba(255,255,240,1)');
  grd.addColorStop(0.22, 'rgba(255,214,120,1)');
  grd.addColorStop(0.5, 'rgba(255,170,60,0.45)');
  grd.addColorStop(1, 'rgba(255,150,40,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  return new CanvasTexture(c);
}

function roleOf(st: RaceState): StormRole {
  const me = st.seals[PLAYER_SEAT];
  if (!me) return 'none';
  if (me.stormGrant === 1) return 'receiver';
  if (me.stormGrant === 2) return 'full';
  return me.finishTick >= 0 && me.finishTick < st.stormTick ? 'none' : 'front';
}

export function StormFx({ runner }: { runner: RaceRunner }) {
  const setup = useMemo(() => {
    const geo = new BufferGeometry();
    const pos = new Float32Array(SPARKS_MAX * 3);
    const seed = new Float32Array(SPARKS_MAX);
    for (let i = 0; i < SPARKS_MAX; i++) seed[i] = (i * 0.618034) % 1;
    geo.setAttribute('position', new BufferAttribute(pos, 3));
    geo.setAttribute('aSeed', new BufferAttribute(seed, 1));
    geo.setDrawRange(0, 0);
    const mat = new ShaderMaterial({
      name: 'storm-sparks', vertexShader: SPARK_VERT, fragmentShader: SPARK_FRAG,
      uniforms: { uSize: { value: 9 }, uTime: { value: 0 }, uLevel: { value: 0 } },
      transparent: true, depthWrite: false, blending: AdditiveBlending,
    });
    const sparks = new Points(geo, mat);
    sparks.name = 'storm-sparks';
    sparks.frustumCulled = false;
    sparks.visible = false;
    sparks.userData.roadCheckSkip = true;
    const orbMat = new SpriteMaterial({ map: orbTexture(), color: new Color('#ffffff'), blending: AdditiveBlending, depthWrite: false, transparent: true });
    orbMat.name = 'storm-orb';
    const orb = new Sprite(orbMat);
    orb.name = 'storm-orb';
    orb.visible = false;
    orb.renderOrder = 21;
    orb.userData.roadCheckSkip = true;
    // sparks live in world space; each keeps a velocity and is put back ahead of the camera when it leaves the box
    const vel = new Float32Array(SPARKS_MAX * 3);
    return { sparks, geo, pos, vel, orb, orbMat, seeded: false, orbAt: -1, level: 0 };
  }, []);

  // perf test hook (dev only): every seal boosts now (`window.__stormTest.boostAll()`; breaks the replay check of that race)
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    (window as unknown as { __stormTest?: unknown }).__stormTest = {
      boostAll: () => { for (const x of runner.state.seals) if (x.finishTick < 0) { x.boostTicksLeft = RULES.BOOST_TICKS; x.boostTicksTotal = RULES.BOOST_TICKS; } },
      stormTick: () => runner.state.stormTick,
    };
  }, [runner]);

  useEffect(() => {
    resetStorm();
    setDagStorm(0);
    const off = runner.onEvents((events, st) => {
      for (const ev of events) {
        if (ev.type === 'storm' && useStorm.getState().tick !== ev.tick) {
          useStorm.setState({ active: true, tick: ev.tick, role: roleOf(st), startedAt: performance.now() });
        } else if (ev.type === 'storm-charge' && ev.seat === PLAYER_SEAT && ev.kept) {
          if (setup.orbAt < 0) setup.orbAt = performance.now() / 1000;
          useStorm.setState({ role: 'receiver', gainAt: performance.now() });
        }
      }
    });
    return () => {
      off();
      setDagStorm(0);
      resetStorm();
      setup.geo.dispose();
      (setup.sparks.material as ShaderMaterial).dispose();
      setup.orbMat.map?.dispose();
      setup.orbMat.dispose();
    };
  }, [runner, setup]);

  const tmp = useMemo(() => ({ fwd: new Vector3(), right: new Vector3(), up: new Vector3(0, 1, 0), v: new Vector3(), a: new Vector3(), b: new Vector3() }), []);

  useFrame((state, dt) => {
    const st = runner.state;
    const ui = useStorm.getState();
    // a resync or a seek can land after the storm started: pick it up from the state
    if (st.stormTick >= 0 && ui.tick !== st.stormTick) useStorm.setState({ active: true, tick: st.stormTick, role: roleOf(st), startedAt: performance.now() });
    else if (st.stormTick < 0 && ui.tick >= 0) resetStorm();
    let target = 0;
    if (st.stormTick >= 0) {
      const sec = (st.tick + runner.alphaHint - st.stormTick) / TICK_HZ;
      const end = RULES.STORM_TICKS / TICK_HZ;
      target = Math.min(1, sec / STORM_IN) * (sec > end ? Math.max(0, 1 - (sec - end) / STORM_OUT) : 1);
      const on = sec <= end;
      if (ui.active !== on) useStorm.setState({ active: on });
    }
    setup.level = target;
    setDagStorm(target);

    // ---- sparks
    const cam = state.camera;
    const n = Math.round(Math.min(SPARKS_MAX, Math.max(16, profile().particles / 15)));
    const mat = setup.sparks.material as ShaderMaterial;
    setup.sparks.visible = target > 0.01;
    if (setup.sparks.visible) {
      cam.getWorldDirection(tmp.fwd);
      tmp.right.crossVectors(tmp.fwd, tmp.up).normalize();
      const p = setup.pos, v = setup.vel;
      const respawn = (i: number, anywhere: boolean) => {
        const z = anywhere ? BOX.zNear + Math.random() * (BOX.zFar - BOX.zNear) : BOX.zFar * (0.6 + Math.random() * 0.4);
        tmp.a.copy(cam.position).addScaledVector(tmp.fwd, z).addScaledVector(tmp.right, (Math.random() * 2 - 1) * BOX.x)
          .addScaledVector(tmp.up, BOX.yLo + Math.random() * (BOX.yHi - BOX.yLo));
        p[i * 3] = tmp.a.x; p[i * 3 + 1] = tmp.a.y; p[i * 3 + 2] = tmp.a.z;
        // falling, with a slant across the view
        tmp.b.copy(tmp.right).multiplyScalar(0.8 + Math.random() * 0.8).addScaledVector(tmp.up, -(1.6 + Math.random() * 1.4));
        v[i * 3] = tmp.b.x; v[i * 3 + 1] = tmp.b.y; v[i * 3 + 2] = tmp.b.z;
      };
      if (!setup.seeded) { for (let i = 0; i < SPARKS_MAX; i++) respawn(i, true); setup.seeded = true; }
      const step = Math.min(dt, 0.05);
      for (let i = 0; i < n; i++) {
        p[i * 3] = p[i * 3]! + v[i * 3]! * step; p[i * 3 + 1] = p[i * 3 + 1]! + v[i * 3 + 1]! * step; p[i * 3 + 2] = p[i * 3 + 2]! + v[i * 3 + 2]! * step;
        tmp.a.set(p[i * 3]!, p[i * 3 + 1]!, p[i * 3 + 2]!).sub(cam.position);
        const z = tmp.a.dot(tmp.fwd), x = tmp.a.dot(tmp.right), y = tmp.a.dot(tmp.up);
        if (z < BOX.zNear || z > BOX.zFar + 4 || Math.abs(x) > BOX.x + 2 || y < BOX.yLo - 1) respawn(i, false);
      }
      (setup.geo.getAttribute('position') as BufferAttribute).needsUpdate = true;
      setup.geo.setDrawRange(0, n);
      mat.uniforms.uLevel!.value = target;
      mat.uniforms.uTime!.value = state.clock.elapsedTime;
      mat.uniforms.uSize!.value = 9 * Math.min(2, state.size.height / 900) * state.gl.getPixelRatio();
    }

    // ---- the receiver's charge orb, beside the player's seal
    const orb = setup.orb;
    if (setup.orbAt >= 0) {
      const k = performance.now() / 1000 - setup.orbAt;
      const s = PLAYER_SEAT * 3;
      const P = tmp.a.set(frameShared.pos[s]!, frameShared.pos[s + 1]!, frameShared.pos[s + 2]!);
      const R = tmp.b.set(frameShared.right[s]!, frameShared.right[s + 1]!, frameShared.right[s + 2]!);
      const U = tmp.v.set(frameShared.up[s]!, frameShared.up[s + 1]!, frameShared.up[s + 2]!);
      if (k > ORB_DROP + ORB_HOLD + ORB_IN) { orb.visible = false; setup.orbAt = -2; }
      else {
        orb.visible = true;
        let side = 0.95, h: number, size: number, alpha = 1;
        if (k < ORB_DROP) { const u = k / ORB_DROP; h = 3.4 - 2.6 * (1 - (1 - u) * (1 - u)); size = 0.45 + 0.25 * u; }
        else if (k < ORB_DROP + ORB_HOLD) { const u = (k - ORB_DROP) / ORB_HOLD; h = 0.8 + 0.06 * Math.sin(u * Math.PI * 2); size = 0.7 + 0.25 * Math.sin(u * Math.PI); }
        else { const u = (k - ORB_DROP - ORB_HOLD) / ORB_IN; side *= 1 - u; h = 0.8 - 0.25 * u; size = 0.7 * (1 - u * 0.7); alpha = 1 - u * 0.6; }
        orb.position.copy(P).addScaledVector(R, side).addScaledVector(U, h);
        orb.scale.setScalar(size);
        setup.orbMat.opacity = alpha;
      }
    } else orb.visible = false;
  });

  return (
    <group name="storm-fx" userData={{ roadCheckSkip: true }}>
      <primitive object={setup.sparks} />
      <primitive object={setup.orb} />
    </group>
  );
}
