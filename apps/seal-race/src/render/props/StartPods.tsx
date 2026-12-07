/**
 * <StartPods>: the start pod (public/models/start-pod.glb, the
 * 'start-pod' slot; 1 wide, 1.6 long, open notch toward +Z, origin at the
 * ground centre), one per seat, each with its seal lying inside and the notch
 * ahead. One instanced draw for all pods.
 *
 * Material (one shader on the GLB's own texture, masks from its colours):
 *  - gold rim: warm, saturated texels become polished metallic gold;
 *  - snow bits: bright, unsaturated texels facing up get the snow glitter;
 *  - ready glow: a soft teal glow along the pod's lower edge and a faint
 *    fresnel rim, per instance from `aReady` (0..1), gently breathing. It
 *    blooms softly.
 *
 * Behaviour:
 *  - `ready` (optional): per-seat 0..1 values the caller may change at any
 *    time (multiplayer: a player is ready). Without it, the offline default
 *    lights the pods during the countdown, the player's pod first, then the
 *    others one by one.
 *  - GO (the store's phase turns 'racing', or the `go` prop turns true): each
 *    pod throws a small snow puff out through its notch and gives a short
 *    squash-and-wobble as its seal launches; the glow fades out.
 *
 * Kept out of props/index.ts on purpose: it reads the ModelLibrary.
 */
import { useEffect, useMemo } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Color, Group, InstancedBufferAttribute, InstancedMesh, Matrix4, Quaternion, Vector3 } from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { getModel } from '../models/ModelLibrary';
import { useUi } from '../../store';
import { PuffPool } from './SnowPuffs';
import type { PropPart } from './types';

/** The GLB in its own units. */
export const POD_GLB = { width: 1, length: 1.63, height: 0.557 } as const;
/** Pod scale on the track: 1.35 wide, 2.2 long, 0.75 tall, so a lying seal (~1.5 m) fits inside. */
export const POD_SCALE = 1.35;
/** Pod centre relative to the seal's origin, along +Z (the seal's tail reaches further back than its nose forward). */
export const POD_Z = -0.12;

const READY_COLOR = new Color('#3ff2da');

const mats = new WeakMap<Material, Material>();
/** The pod's own material with gold, snow and the per-instance ready glow. */
function podMaterial(src: Material): Material {
  const hit = mats.get(src);
  if (hit) return hit;
  const s0 = src as MeshStandardMaterial;
  if (!s0.isMeshStandardMaterial) return src;
  const m = s0.clone();
  m.name = 'start-pod';
  m.envMapIntensity = 1.1;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.uniforms.uReadyColor = { value: READY_COLOR };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute float aReady;
        varying float vReady;
        varying float vPodY;
        varying vec3 vPodWorld;`)
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        vReady = aReady;
        vPodY = position.y / ${POD_GLB.height.toFixed(3)};`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        {
          vec4 w = vec4(transformed, 1.0);
          #ifdef USE_INSTANCING
            w = instanceMatrix * w;
          #endif
          vPodWorld = (modelMatrix * w).xyz;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>
        uniform float uTime;
        uniform vec3 uReadyColor;
        varying float vReady;
        varying float vPodY;
        varying vec3 vPodWorld;
        float podGold = 0.0;
        float podSnow = 0.0;`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
        {
          vec3 c = diffuseColor.rgb;
          float lum = dot(c, vec3(0.299, 0.587, 0.114));
          float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
          podGold = smoothstep(0.08, 0.2, min(c.r, c.g) - c.b) * smoothstep(0.25, 0.45, c.r);
          // (normal_fragment_begin has not run yet: use the interpolated normal)
          vec3 wn = inverseTransformDirection(normalize(vNormal), viewMatrix);
          podSnow = smoothstep(0.62, 0.8, lum) * (1.0 - smoothstep(0.08, 0.2, sat)) * smoothstep(-0.2, 0.4, wn.y) * (1.0 - podGold);
          roughnessFactor = mix(roughnessFactor, 0.25, podGold);
          roughnessFactor = mix(roughnessFactor, 0.9, podSnow);
          diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.08, 0.95, 0.72), podGold * 0.6);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.97, 0.98, 1.0), podSnow * 0.3);
        }`)
      .replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
        metalnessFactor = mix(metalnessFactor, 0.92, podGold);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        {
          vec3 V = normalize(vViewPosition);
          // snow glitter (view dependent)
          vec3 cell = floor(vPodWorld * 50.0);
          float h = fract(sin(dot(cell, vec3(17.13, 31.7, 11.9))) * 43758.5);
          vec3 facet = normalize(normal + (vec3(fract(h * 13.1), fract(h * 7.7), fract(h * 3.3)) - 0.5) * 1.2);
          float glint = step(0.97, h) * pow(max(dot(V, facet), 0.0), 24.0) * (0.6 + 0.4 * sin(uTime * 2.5 + h * 40.0));
          totalEmissiveRadiance += vec3(0.88, 0.95, 1.0) * glint * podSnow * 1.8;
          // ready glow: the lower edge, a faint fresnel rim, breathing slowly
          float edge = 1.0 - smoothstep(0.0, 0.22, vPodY);
          float fres = pow(1.0 - clamp(abs(dot(normal, V)), 0.0, 1.0), 2.5);
          float breathe = 0.82 + 0.18 * sin(uTime * 2.2 + vPodWorld.x * 0.7);
          totalEmissiveRadiance += uReadyColor * vReady * breathe * (edge * 2.4 + fres * 0.5) * (1.0 - podGold);
        }`);
  };
  m.customProgramCacheKey = () => 'start-pod-glb';
  mats.set(src, m);
  return m;
}

/** The pod's parts with the start-pod material (GLB) or the code pod (fallback). */
export function startPodParts(): PropPart[] {
  const m = getModel('start-pod');
  return m.source === 'glb' ? m.parts.map((p) => ({ ...p, material: podMaterial(p.material) })) : m.parts;
}

/** Pod matrix for a seal's tick-0 ground frame (position + heading, unscaled). */
export function podMatrixFor(sealFrame: Matrix4): Matrix4 {
  return sealFrame.clone().multiply(new Matrix4().compose(new Vector3(0, -0.02, POD_Z), new Quaternion(), new Vector3(POD_SCALE, POD_SCALE, POD_SCALE)));
}

const hash = (i: number) => { const x = Math.sin(i * 91.7 + 13.1) * 43758.5453; return x - Math.floor(x); };

export interface StartPodsProps {
  /** One unscaled ground frame per seat at the seal's start position (nose = +Z), e.g. Track.tsx's frameMatrix(path, runner.initialS[seat], lat[seat], 0). */
  seats: Matrix4[];
  /** The local player's seat (lights first offline). */
  playerSeat?: number;
  /** Per-seat readiness 0..1, read every frame; omit for the offline default. */
  ready?: ArrayLike<number>;
  /** GO signal; omit to follow the store's phase ('racing' = GO). */
  go?: boolean;
}

export function StartPods({ seats, playerSeat = 0, ready, go }: StartPodsProps) {
  const { size, gl } = useThree();
  const setup = useMemo(() => {
    const parts = startPodParts();
    const n = Math.max(1, seats.length);
    const base = seats.map(podMatrixFor);
    const readyAttr = new InstancedBufferAttribute(new Float32Array(n), 1);
    const g = new Group();
    // the far LOD (start-pod-lod1.glb, ~1.2k tris) swaps in for the whole grid when the camera is away from it
    const lodModel = getModel('start-pod-lod1');
    const lodGeos = parts.map((p, i) => (lodModel.source === 'glb' && getModel('start-pod').source === 'glb' ? lodModel.parts[i]?.geometry ?? null : null));
    for (const lg of lodGeos) lg?.setAttribute('aReady', readyAttr);
    const meshes = parts.map((p) => {
      p.geometry.setAttribute('aReady', readyAttr);
      const m = new InstancedMesh(p.geometry, p.material, n);
      m.count = seats.length;
      base.forEach((mx, i) => m.setMatrixAt(i, mx));
      m.castShadow = true;
      m.receiveShadow = true;
      m.computeBoundingSphere();
      g.add(m);
      return m;
    });
    const pool = new PuffPool(Math.max(4, seats.length), 18);
    g.add(pool.points);
    const centre = base.length ? base.reduce((acc, m) => acc.add(new Vector3().setFromMatrixPosition(m)), new Vector3()).multiplyScalar(1 / base.length) : null;
    return {
      g, meshes, base, readyAttr, pool, centre, nearGeos: parts.map((p) => p.geometry), lodGeos, level: new Float32Array(n),
      t0: -1, goAt: -1, goSeen: false, tmp: new Matrix4(), s: new Vector3(), p: new Vector3(), q: new Quaternion(),
    };
  }, [seats]);

  useEffect(() => () => { setup.pool.dispose(); }, [setup]);

  useFrame((state, dt) => {
    const now = LOOK_TIME.value;
    // the pods cast the sun shadow only while the camera is near the start grid (no program change, just the shadow pass)
    const nearGrid = setup.centre ? state.camera.position.distanceToSquared(setup.centre) < 70 * 70 : true;
    setup.meshes.forEach((m, i) => {
      m.castShadow = nearGrid;
      const geo = nearGrid ? setup.nearGeos[i]! : setup.lodGeos[i] ?? setup.nearGeos[i]!;
      if (m.geometry !== geo) { m.geometry = geo; m.computeBoundingSphere(); }
    });
    if (setup.t0 < 0) setup.t0 = now;
    setup.pool.setViewport(size.height, gl.getPixelRatio());
    const isGo = go ?? useUi.getState().hud.phase !== 'countdown';
    if (isGo && !setup.goSeen) {
      setup.goSeen = true;
      setup.goAt = now;
      // a small snow puff out through each notch, low and forward
      setup.base.forEach((m, i) => {
        setup.p.set(0, 0.18, POD_GLB.length * 0.5).applyMatrix4(m);
        const fwd = new Vector3(0, 0, 1).transformDirection(m);
        setup.pool.emit(setup.p.clone(), {
          count: 14 + Math.floor(hash(i) * 5), heading: Math.atan2(fwd.z, fwd.x), spread: 2.2,
          speed: [0.6, 2.2], vy: [0.4, 1.8], size: [0.18, 0.42], jitter: 0.5,
        });
      });
    }
    // readiness: caller's values, or offline the player first, then the others one by one
    const since = now - setup.t0;
    const arr = setup.readyAttr.array as Float32Array;
    for (let i = 0; i < setup.base.length; i++) {
      let target = ready ? (ready[i] ?? 0) : since > (i === playerSeat ? 0.3 : 0.9 + hash(i) * 2.4) ? 1 : 0;
      if (setup.goAt >= 0) target *= Math.max(0, 1 - (now - setup.goAt) / 1.2);
      // ease toward the target (a quick swell on, a softer fade off)
      setup.level[i] = setup.level[i]! + (target - setup.level[i]!) * Math.min(1, dt * (target > setup.level[i]! ? 5 : 2.5));
      arr[i] = setup.level[i]!;
    }
    setup.readyAttr.needsUpdate = true;
    // GO: squash and wobble for about a second
    if (setup.goAt >= 0) {
      const t = now - setup.goAt;
      if (t < 1.4) {
        for (let i = 0; i < setup.base.length; i++) {
          const k = Math.max(0, t - hash(i) * 0.08);
          const w = Math.exp(-4 * k) * Math.sin(k * 17);
          setup.base[i]!.decompose(setup.p, setup.q, setup.s);
          setup.tmp.compose(setup.p, setup.q, setup.s.clone().multiply(new Vector3(1 + 0.05 * w, 1 - 0.1 * w, 1 + 0.04 * w)));
          for (const m of setup.meshes) m.setMatrixAt(i, setup.tmp);
        }
        for (const m of setup.meshes) m.instanceMatrix.needsUpdate = true;
      }
    }
  });

  return <primitive object={setup.g} />;
}
