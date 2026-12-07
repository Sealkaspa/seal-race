/**
 * Frozen surprises trapped deep in the ice walls (the ice tunnel, the Ice
 * Canyon walls and the icicle chamber): the gold fish, a frozen Kaspa coin
 * (`kaspa-logo-glacier`, drawn as delivered: the K is never altered), a
 * snowball, and ONE rare easter egg per track, the frozen surprised seal.
 *
 * They sit 0.2-0.55 m behind the wall surface (plus a bit for the bigger pieces) at random angles. The walls are
 * opaque, so the objects are drawn after them with their depth pulled toward
 * the camera along the view ray (same pixels, nearer depth: `uPull` m). That
 * lets them show through their own wall while anything standing more than a
 * metre or so in front of the wall still hides them. The material makes them
 * read as INSIDE the ice: lower contrast, a teal-blue haze that thickens with
 * depth, see-through, plus a few frozen bubble sprites round each. The coin
 * throws a faint gold glint every few seconds.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, Euler, Group, InstancedMesh, Matrix4, Points, PointsMaterial, BufferGeometry, Float32BufferAttribute, Quaternion, Sprite,
  SpriteMaterial, Vector3,
} from 'three';
import type { Material, MeshStandardMaterial, WebGLProgramParametersWithUniforms } from 'three';
import { getModel } from '../models/ModelLibrary';
import { LOOK_TIME } from '../look/materials';
import { frameAt, halfWidthAt, makeFrame } from '../trackPath';
import type { SideTerrain, TrackPath } from '../trackPath';
import { tunnelSize, tunnelSpans } from './Tunnels';

export type FrozenKind = 'fish' | 'coin' | 'snowball' | 'seal';
const MODEL: Record<FrozenKind, string> = { fish: 'fish', coin: 'kaspa-logo-glacier', snowball: 'snowball', seal: 'frozen-seal-standin' };

export interface FrozenSpot {
  kind: FrozenKind;
  /** World matrix of the object. */
  m: Matrix4;
  /** Depth behind the wall surface (m, 0.3..1.0): drives the haze. */
  depth: number;
  /** A point on the wall surface in front of it (for the coin's glint). */
  surface: Vector3;
}

/** Depth pull (m along the view ray): walls are mostly seen at grazing angles, where 1-2 m of ice in front
 * of an object is 3-4 m along the ray. Anything nearer than that still hides it (curbs, seals). */
const PULL = 3.6;
const cache = new Map<string, Material>();
function frozenMaterial(src: Material, depth: number, key: string): Material {
  const k = `${key}|${depth.toFixed(1)}|${src.uuid}`;
  const hit = cache.get(k);
  if (hit) return hit;
  const m = (src as MeshStandardMaterial).clone();
  m.name = `frozen/${key}`;
  m.transparent = true;
  m.depthWrite = false;
  // nearly opaque (0.57-0.82) behind haze: one draw for both faces (a transparent double-sided material is otherwise
  // drawn twice, back then front, and its program re-derived each time)
  m.forceSinglePass = true;
  m.opacity = 0.82 - depth * 0.25;
  m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
    sh.uniforms.uTime = LOOK_TIME;
    sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
      // same pixel, nearer depth: pull the vertex toward the camera along its view ray
      mvPosition.xyz -= normalize(mvPosition.xyz) * ${PULL.toFixed(2)};
      gl_Position = projectionMatrix * mvPosition;`);
    sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', `
      {
        // inside the ice: softer contrast, then a teal-blue haze that thickens with depth
        float l = dot(outgoingLight, vec3(0.2126, 0.7152, 0.0722));
        vec3 soft = mix(vec3(l), outgoingLight, 0.7);
        float haze = ${(0.2 + depth * 0.25).toFixed(3)};
        outgoingLight = mix(soft, vec3(0.32, 0.62, 0.72) * (0.55 + 0.45 * l * 2.0), haze);
        // a soft cool rim on the silhouette so the shape reads through the ice
        float rimF = pow(clamp(1.0 - abs(dot(normalize(normal), normalize(vViewPosition))), 0.0, 1.0), 2.0);
        outgoingLight += vec3(0.55, 0.92, 1.0) * rimF * 0.55;
      }
      #include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => `frozen-${key}`;
  cache.set(k, m);
  return m;
}

function dotTexture(soft: number): CanvasTexture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  gr.addColorStop(0, `rgba(255,255,255,${soft})`);
  gr.addColorStop(0.55, 'rgba(220,250,255,0.35)');
  gr.addColorStop(0.8, 'rgba(200,245,255,0.6)');
  gr.addColorStop(1, 'rgba(200,245,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  return new CanvasTexture(c);
}

/**
 * The model's parts, drawn with its far LOD's geometry where there is one: these sit
 * 0.3-1 m inside the ice behind haze and softened contrast, so the 2-2.5k LOD reads
 * the same as the 8-16k hero (triangle trim: fish 336k -> ~55k on Ice Canyon).
 */
function frozenParts(kind: FrozenKind): { geometry: import('three').BufferGeometry; material: Material }[] {
  const hero = getModel(MODEL[kind]);
  const lod = getModel(`${MODEL[kind]}-lod1`);
  if (hero.source !== 'glb' || lod.source !== 'glb') return hero.parts;
  return lod.parts.map((p, i) => ({ geometry: p.geometry, material: (hero.parts[i] ?? hero.parts[0]!).material }));
}

export function FrozenSurprises({ spots }: { spots: FrozenSpot[] }) {
  const setup = useMemo(() => {
    const g = new Group();
    g.name = 'frozen-surprises';
    // one instanced draw per kind and depth band (the haze is baked per band)
    const groups = new Map<string, { kind: FrozenKind; depth: number; mats: Matrix4[] }>();
    for (const s of spots) {
      const band = Math.round(s.depth * 2) / 2;
      const key = `${s.kind}|${band}`;
      const e = groups.get(key) ?? { kind: s.kind, depth: band, mats: [] };
      e.mats.push(s.m);
      groups.set(key, e);
    }
    for (const e of groups.values()) {
      for (const p of frozenParts(e.kind)) {
        const mesh = new InstancedMesh(p.geometry, frozenMaterial(p.material, e.depth, e.kind), e.mats.length);
        e.mats.forEach((m, i) => mesh.setMatrixAt(i, m));
        mesh.computeBoundingSphere();
        mesh.renderOrder = 3;
        g.add(mesh);
      }
    }
    // frozen bubbles: a few round each object, pulled the same way
    const bp: number[] = [];
    let a = 77;
    const r = () => { a = (a * 16807) % 2147483647; return a / 2147483647; };
    const v = new Vector3();
    for (const s of spots) {
      const n = 4 + Math.floor(r() * 4);
      for (let k = 0; k < n; k++) {
        v.set((r() - 0.5) * 1.4, (r() - 0.2) * 1.4, (r() - 0.5) * 1.4).applyMatrix4(new Matrix4().makeTranslation(new Vector3().setFromMatrixPosition(s.m)));
        bp.push(v.x, v.y, v.z);
      }
    }
    const bg = new BufferGeometry();
    bg.setAttribute('position', new Float32BufferAttribute(bp, 3));
    const bm = new PointsMaterial({ map: dotTexture(0.15), size: 0.09, transparent: true, depthWrite: false, opacity: 0.75, color: '#cdf6ff' });
    bm.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace('#include <project_vertex>', `#include <project_vertex>
        mvPosition.xyz -= normalize(mvPosition.xyz) * ${PULL.toFixed(2)};
        gl_Position = projectionMatrix * mvPosition;`);
    };
    bm.customProgramCacheKey = () => 'frozen-bubbles';
    bm.name = 'frozen/bubbles';
    const bubbles = new Points(bg, bm);
    bubbles.renderOrder = 3;
    g.add(bubbles);
    // the coin's glint: an additive gold star on the wall surface in front of it
    const glints: Sprite[] = [];
    const gt = dotTexture(1);
    spots.filter((s) => s.kind === 'coin').forEach((s, i) => {
      const sp = new Sprite(new SpriteMaterial({ map: gt, color: '#ffd58a', blending: AdditiveBlending, transparent: true, depthWrite: false, opacity: 0 }));
      sp.position.copy(s.surface);
      sp.scale.setScalar(0.9);
      sp.userData.phase = i * 1.7 + r() * 3;
      sp.userData.period = 3.5 + r() * 2.5;
      sp.renderOrder = 4;
      glints.push(sp);
      g.add(sp);
    });
    return { g, glints, bubbles };
  }, [spots]);
  // a <primitive> is never disposed by R3F: free what this mount made (instance buffers, the bubbles,
  // the glint sprites and both dot textures); the models' geometry and the cached materials stay
  useEffect(() => () => {
    for (const o of setup.g.children) if ((o as InstancedMesh).isInstancedMesh) (o as InstancedMesh).dispose();
    const bm = setup.bubbles.material as PointsMaterial;
    bm.map?.dispose();
    bm.dispose();
    setup.bubbles.geometry.dispose();
    const gt = (setup.glints[0]?.material as SpriteMaterial | undefined)?.map;
    for (const sp of setup.glints) (sp.material as SpriteMaterial).dispose();
    gt?.dispose();
  }, [setup]);

  useFrame(() => {
    const t = LOOK_TIME.value;
    for (const sp of setup.glints) {
      const x = ((t + sp.userData.phase) % sp.userData.period) / 0.35;
      const k = x < 1 ? Math.sin(x * Math.PI) : 0;
      (sp.material as SpriteMaterial).opacity = k * 0.8;
      sp.scale.setScalar(0.5 + 0.7 * k);
    }
  });

  return <primitive object={setup.g} />;
}

// ------------------------------------------------------------------ placement

const BERM_OUT = 1.9;

/**
 * Seeded fixed spots for a track: one every 15-25 m, alternating sides, in the tunnel walls (the ice tunnel, the icicle chamber
 * chamber) and, on Ice Canyon, in every 'wall' / 'cavern' side of the main track; 0.3-1.0 m behind the
 * surface, 1-4 m up. Mostly fish, coins and snowballs; exactly one frozen seal per track.
 */
export function frozenWallSpots(path: TrackPath, seed = 13): FrozenSpot[] {
  let a = seed * 7919 + 1;
  const r = () => { a = (a * 16807) % 2147483647; return a / 2147483647; };
  const out: FrozenSpot[] = [];
  const f = makeFrame();
  const q = new Quaternion(), e = new Euler();
  let side = 1;
  const place = (s: number, wallLat: number, hMax: number, tunnel = false) => {
    frameAt(path, s, f);
    // in the tunnels (seen close and grazing): shallower and bigger, so they read through the ice
    const depth = tunnel ? 0.1 + r() * 0.2 : 0.2 + r() * 0.35;
    // about eye height from the chase camera
    const h = 1.1 + r() * Math.min(1.1, Math.max(0.3, hMax - 1.1));
    const v = r();
    const kind: FrozenKind = v < 0.4 ? 'fish' : v < 0.7 ? 'coin' : 'snowball';
    const size = (kind === 'fish' ? 1.2 + r() * 0.4 : kind === 'coin' ? 0.75 + r() * 0.3 : 0.9 + r() * 0.3) * (tunnel ? 1.35 : 1);
    // a little extra depth for the bigger pieces so they stay inside the ice
    const lat = side * (wallLat + depth + size * 0.35);
    q.setFromEuler(e.set(r() * 6.28, r() * 6.28, r() * 6.28));
    const p = f.p.clone().addScaledVector(f.r, lat).addScaledVector(f.u, h);
    const surface = f.p.clone().addScaledVector(f.r, side * (wallLat - 0.15)).addScaledVector(f.u, h);
    out.push({ kind, m: new Matrix4().compose(p, q.clone(), new Vector3(size, size, size)), depth, surface });
    side = -side;
  };
  // tunnel walls: vertical below the arch's spring line
  const spans = tunnelSpans(path);
  for (const sp of spans) {
    const z = tunnelSize(sp);
    for (let s = sp.from + 8 + r() * 6; s < sp.to - 8; s += 15 + r() * 10) place(s, z.a, Math.min(4, z.spring - 0.6), true);
  }
  // Ice Canyon walls (the edge kit's front: just behind the curb)
  if (path.data.style === 'canyon') {
    const inTunnel = (s: number) => spans.some((sp) => s > sp.from - 6 && s < sp.to + 6);
    for (const sp of path.spans) {
      const t = path.data.terrain[sp.kind] as { left?: SideTerrain; right?: SideTerrain } | undefined;
      if (!t || sp.kind === 'obstacles') continue;
      for (let s = sp.from + 6 + r() * 8; s < sp.to - 4; s += 15 + r() * 10) {
        if (inTunnel(s)) continue;
        const st = side < 0 ? t.left : t.right;
        if (st?.type !== 'wall' && st?.type !== 'cavern') { side = -side; continue; }
        const front = Math.max(BERM_OUT + (st.shoulder ?? 2) - 1.2, BERM_OUT + 0.35);
        place(s, halfWidthAt(s) + front, 4);
      }
    }
  }
  // the one rare easter egg per track
  if (out.length) {
    const i = Math.floor(r() * out.length);
    const sp = out[i]!;
    const p = new Vector3(), qq = new Quaternion(), sc = new Vector3();
    sp.m.decompose(p, qq, sc);
    // upright-ish and a touch deeper, so the surprised face looks out of the wall
    sp.kind = 'seal';
    sp.m.compose(p, qq.setFromEuler(e.set((r() - 0.5) * 0.5, r() * 6.28, (r() - 0.5) * 0.5)), new Vector3(1.5, 1.5, 1.5));
  }
  return out;
}
