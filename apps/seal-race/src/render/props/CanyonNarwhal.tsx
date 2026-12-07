/**
 * Ice Canyon's narwhal (the canyon-narwhal model, about 5.6 m with its tusk): the canyon's signature moment,
 * a 4 s scene once per race, started by the local player's own distance along the track on the frozen lake.
 * Scenery only: no collision, no camera move, nothing the sim reads. Where and when: canyonLayout.ts `narwhal`.
 *  1. the tease: the water in the launch hole stirs (bubbles and spray puffs, rings on the hole);
 *  2. the leap: out of the hole beside the road and ahead of the player, along the road with a slight twist, its
 *     tusk glinting (a soft star at the tusk that flares as it turns), a spray trail off its tail;
 *  3. the splash: into the second hole: a spray burst, ripple rings, a heavy splash and the crowd's cheer.
 * The two ice holes stay in the lake ice all race (dark water in a snowy rim). The particles are the existing
 * dive-splash and surface puffs, fewer on Low.
 */
import { useEffect, useMemo, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, CircleGeometry, Group, Matrix4, Mesh, MeshBasicMaterial, MeshStandardMaterial, RingGeometry, Sprite,
  SpriteMaterial, Vector3,
} from 'three';
import type { BufferGeometry } from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { getModel } from '../models/ModelLibrary';
import { mainSOf } from '../trackPath';
import type { TrackPath } from '../trackPath';
import { frameShared } from '../shared';
import { PLAYER_SEAT } from '../../game/loop';
import { fxDiveSplash, fxSurface } from '../Effects';
import { profile } from '../look/quality';
import { playSound, playSoundAt } from '../../audio';
import { NARWHAL_BOX, NARWHAL_LEN, canyonLayout, narwhalArcAt } from './canyonLayout';
import type { NarwhalLeap } from './canyonLayout';

const NARWHAL = 'canyon-narwhal';
/** Model units: the body's half height (the pivot is the base), and the tusk's glint spot (nose and tusk at -X). */
const MID = NARWHAL_BOX[1] / 2;
const GLINT: [number, number, number] = [-0.4, 0.29, 0];
const TEASE_T = 1.4;
const SPLASH_T = 1.8;

/** A soft four-point star (additive) for the tusk's glint. */
function glintSprite(): Sprite {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grd = g.createRadialGradient(32, 32, 0, 32, 32, 30);
  grd.addColorStop(0, 'rgba(255,255,255,1)');
  grd.addColorStop(0.18, 'rgba(220,250,255,0.4)');
  grd.addColorStop(1, 'rgba(200,240,255,0)');
  g.fillStyle = grd;
  g.fillRect(0, 0, 64, 64);
  g.fillStyle = 'rgba(255,255,255,0.9)';
  g.beginPath(); g.moveTo(32, 0); g.lineTo(35, 32); g.lineTo(32, 64); g.lineTo(29, 32); g.closePath(); g.fill();
  g.beginPath(); g.moveTo(0, 32); g.lineTo(32, 29); g.lineTo(64, 32); g.lineTo(32, 35); g.closePath(); g.fill();
  const s = new Sprite(new SpriteMaterial({ map: new CanvasTexture(c), transparent: true, depthWrite: false, blending: AdditiveBlending, toneMapped: false }));
  s.name = 'narwhal-glint';
  s.visible = false;
  return s;
}

function rippleMesh(): Mesh {
  const m = new Mesh(new RingGeometry(0.82, 1, 48).rotateX(-Math.PI / 2), new MeshBasicMaterial({ color: '#e9fbff', transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending }));
  m.name = 'narwhal-ripple';
  m.visible = false;
  return m;
}

/** The two ice holes in the lake ice: dark open water inside a snowy rim (one draw each for both holes). */
function holeMeshes(n: NarwhalLeap, d: number): { water: Mesh; rim: Mesh } {
  const both = (make: () => BufferGeometry, lift: number) => {
    const parts = [n.launch, n.land].map((p) => make().rotateX(-Math.PI / 2).translate(p[0], p[1] + lift, p[2]));
    const g = mergeGeometries(parts)!;
    for (const x of parts) x.dispose();
    return g;
  };
  const water = new Mesh(both(() => new CircleGeometry(d / 2, 40), 0.04), new MeshStandardMaterial({
    color: '#0d4f66', roughness: 0.08, metalness: 0, emissive: '#06303e', emissiveIntensity: 0.4, polygonOffset: true, polygonOffsetFactor: -3,
  }));
  const rim = new Mesh(both(() => new RingGeometry(d / 2 - 0.05, d / 2 + 0.45, 40), 0.07), new MeshStandardMaterial({ color: '#f2f8fc', roughness: 0.7 }));
  water.name = 'narwhal-holes';
  rim.name = 'narwhal-hole-rims';
  for (const m of [water, rim]) { m.receiveShadow = true; m.renderOrder = 1; }
  return { water, rim };
}

export function CanyonNarwhal({ path }: { path: TrackPath }) {
  const leap = useMemo(() => canyonLayout(path).narwhal[0] ?? null, [path]);
  const built = useMemo(() => {
    const model = getModel(NARWHAL);
    if (!leap || model.source !== 'glb') return null;
    const root = new Group();
    root.name = 'narwhal-scene';
    const body = new Group();
    body.name = 'narwhal';
    body.matrixAutoUpdate = false;
    body.visible = false;
    for (const p of model.parts) body.add(new Mesh(p.geometry, p.material));
    const glint = glintSprite();
    const rings = [rippleMesh(), rippleMesh()];
    const holes = holeMeshes(leap, canyonLayout(path).iceHoles[0]?.scale ?? 3.6);
    root.add(body, glint, holes.water, holes.rim, ...rings);
    return { root, body, glint, rings, holes };
  }, [leap, path]);
  useEffect(() => () => {
    if (!built) return;
    for (const m of [...built.rings, built.holes.water, built.holes.rim]) { m.geometry.dispose(); (m.material as MeshBasicMaterial).dispose(); }
    const sm = built.glint.material as SpriteMaterial;
    sm.map?.dispose(); sm.dispose();
  }, [built]);
  // t: seconds since the tease started (-1: waiting for the player)
  const st = useRef({ t: -1, done: false, cues: new Set<string>(), drip: 0, stir: 0, leap: -1, hold: NaN });
  const tmp = useMemo(() => ({ p: new Vector3(), f: new Vector3(), q: new Vector3(), x: new Vector3(), y: new Vector3(), z: new Vector3(), m: new Matrix4(), k: new Vector3(NARWHAL_LEN, NARWHAL_LEN, NARWHAL_LEN), g: new Vector3() }), []);
  useEffect(() => {
    if (!import.meta.env.DEV && !location.search.includes('lookfx=1')) return;
    const w = window as unknown as { __narwhal?: unknown };
    // test hook: start the scene now (frame shots)
    w.__narwhal = {
      fire: () => { st.current = { t: 0, done: true, cues: new Set(), drip: 0, stir: 0, leap: -1, hold: NaN }; },
      // hold the scene at a time (s since the tease; the leap at TEASE_T * 2 when fired here), NaN to let it run
      hold: (t: number) => { st.current = { t, done: true, cues: new Set(), drip: 0, stir: 0, leap: TEASE_T * 2, hold: t }; },
      leap, at: () => st.current.t,
    };
    return () => { delete w.__narwhal; };
  }, [leap]);

  useFrame((_, dt) => {
    if (!built || !leap) return;
    const S = st.current;
    // the main-track distance (in a dive tube the player's s is the route's)
    const ps = mainSOf(path, frameShared.s[PLAYER_SEAT] ?? 0);
    if (S.t < 0) {
      if (S.done || !(ps > leap.teaseS && ps < leap.teaseS + 60)) return;
      S.done = true;
      S.t = 0;
    }
    if (Number.isNaN(S.hold)) S.t += Math.min(dt, 0.05);
    else S.t = S.hold;
    const light = profile().gfx === 0;
    const once = (k: string) => (S.cues.has(k) ? false : (S.cues.add(k), true));
    built.body.visible = false;
    built.glint.visible = false;
    const t = S.t;
    const from = tmp.q.set(...leap.launch);
    // 1. the tease: the launch hole stirs until the player reaches the trigger
    if (S.leap < 0 && (ps >= leap.triggerS || t > TEASE_T * 2)) S.leap = t;
    if (S.leap < 0) {
      S.stir += dt;
      if (S.stir > (light ? 0.25 : 0.12)) {
        S.stir = 0;
        fxSurface(from.clone().setY(leap.water + 0.15).add(new Vector3((Math.random() - 0.5) * 1.6, 0, (Math.random() - 0.5) * 1.6)));
      }
      if (once('stir')) playSoundAt('swish', from.x, from.y, from.z, { rate: 0.35, gain: 0.7 });
      const r = built.rings[0]!;
      const w = (t % 0.9) / 0.9;
      r.visible = true;
      r.position.copy(from).setY(leap.water + 0.08);
      r.scale.setScalar(0.4 + w * 1.4);
      (r.material as MeshBasicMaterial).opacity = 0.45 * (1 - w);
      return;
    }
    // 2. the leap, 3. the splash
    const tj = t - S.leap;
    if (tj < leap.flightS) {
      built.rings[0]!.visible = false;
      const u = tj / leap.flightS;
      const a = narwhalArcAt(leap, u), b = narwhalArcAt(leap, Math.min(1, u + 0.01));
      tmp.p.set(...a);
      tmp.f.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]).normalize();
      if (u >= 0.99) tmp.f.set(leap.land[0] - leap.launch[0], -1.6, leap.land[2] - leap.launch[2]).normalize();
      const roll = Math.sin(u * Math.PI) * 0.45;
      // the model's nose (and tusk) is -X, its back +Y
      tmp.x.copy(tmp.f).negate();
      tmp.y.set(0, 1, 0).addScaledVector(tmp.f, -tmp.f.y).normalize().applyAxisAngle(tmp.f, roll);
      tmp.z.crossVectors(tmp.x, tmp.y).normalize();
      tmp.m.makeBasis(tmp.x, tmp.y, tmp.z).scale(tmp.k).setPosition(tmp.p.clone().addScaledVector(tmp.y, -MID * NARWHAL_LEN));
      built.body.matrix.copy(tmp.m);
      built.body.matrixWorldNeedsUpdate = true;
      built.body.visible = true;
      // the tusk glints as it turns in the light (and it is out of the water)
      tmp.g.set(...GLINT).applyMatrix4(tmp.m);
      if (tmp.g.y > leap.water + 0.2) {
        built.glint.visible = true;
        built.glint.position.copy(tmp.g);
        const flare = 0.5 + 1.1 * Math.max(0, Math.sin(u * Math.PI * 3 + 0.4)) ** 3;
        built.glint.scale.setScalar(0.42 * flare);
        built.glint.material.rotation = u * 2.5;
      }
      if (once('out')) {
        fxDiveSplash(from.clone().setY(leap.water + 0.2), light ? 1.6 : 2.4);
        playSoundAt('swish', from.x, from.y, from.z, { rate: 0.6, gain: 1.5 });
      }
      // (no spray trail while a test holds the scene still: it would pile up in one spot)
      if (Number.isNaN(S.hold)) S.drip += dt;
      if (tmp.p.y > leap.water + 0.5 && S.drip > (light ? 0.12 : 0.05)) {
        S.drip = 0;
        fxSurface(tmp.p.clone().addScaledVector(tmp.f, -0.45 * NARWHAL_LEN));
      }
      if (u > 0.84 && once('in')) {
        const at = new Vector3(...leap.land).setY(leap.water + 0.2);
        fxDiveSplash(at, light ? 2.2 : 3.2);
        if (!light) fxSurface(at);
        playSoundAt('splash', at.x, at.y, at.z, { rate: 0.85, gain: 1.6 });
        setTimeout(() => playSound('cheer', { gain: 0.5 }), 400);
      }
      return;
    }
    if (tj < leap.flightS + SPLASH_T) {
      const v = (tj - leap.flightS) / SPLASH_T;
      built.rings.forEach((r, k) => {
        const w = Math.max(0, v - k * 0.22) / (1 - k * 0.22);
        r.visible = w > 0 && w < 1;
        r.position.set(...leap.land).setY(leap.water + 0.08);
        r.scale.setScalar(1.3 + w * 7);
        (r.material as MeshBasicMaterial).opacity = 0.55 * (1 - w) * (1 - w);
      });
      return;
    }
    S.t = -1;
    S.leap = -1;
    for (const r of built.rings) r.visible = false;
  });
  return built ? <primitive object={built.root} /> : null;
}
