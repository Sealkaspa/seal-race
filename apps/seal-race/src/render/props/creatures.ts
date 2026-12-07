/**
 * Living props: the golden fish and the rare teal fish and the
 * cheering crowd seal for the grandstands.
 */
import { BufferGeometry, Float32BufferAttribute, Matrix4, Quaternion, SphereGeometry, TorusGeometry, Uint16BufferAttribute, Vector3 } from 'three';
import type { Material } from 'three';
import { C, blob, lathe, merge, mix, paint, warp } from './geo';
import { CROWD_SHOULDER, propMaterial } from './materials';
import { CROWD_SEAL_SHOULDER, crowdLodMaterial, crowdSealGeometry } from './crowdSealMesh';

/** Standing height of a crowd seal, metres. */
export const CROWD_HEIGHT = 1.0;
import { STAND_LEN, STAND_TIERS } from './glacier';
import type { PropPart } from './types';

// ------------------------------------------------------------------ fish

/**
 * Chubby cartoon fish: round body, forked tail, dorsal and side fins,
 * closed happy eyes and a little smile. Nose toward +Z, centred at the origin
 * (Items.tsx lifts and spins it).
 */
function fishGeo(body: string, fin: string, eye: string, seg: number): BufferGeometry {
  // body: a lathe along Z (built along Y then turned), full and round at the head
  const prof: [number, number][] = [[0, -0.3], [0.1, -0.27], [0.17, -0.2], [0.23, -0.08], [0.255, 0.04], [0.245, 0.14], [0.2, 0.23], [0.12, 0.29], [0, 0.31]];
  const b = lathe(prof, seg);
  b.rotateX(Math.PI / 2);
  b.scale(0.78, 1, 1);
  warp(b, (p) => { if (p.y < 0) p.y *= 0.88; });
  paint(b, (p) => mix(C(body), C('#fff1b8'), Math.max(0, -p.y / 0.25) * 0.55));
  const parts: BufferGeometry[] = [b];
  // forked tail: two lobes splayed up and down
  for (const s of [-1, 1]) {
    const lobe = blob(0.03, 0.12, 0.09, { seg: 10, rings: 6 });
    lobe.rotateX(s * 0.55);
    lobe.translate(0, s * 0.08, -0.36);
    parts.push(paint(lobe, fin));
  }
  const stalk = blob(0.05, 0.07, 0.06, { seg: 10, rings: 6 }); stalk.translate(0, 0, -0.29); parts.push(paint(stalk, fin));
  // dorsal fin
  const dorsal = blob(0.025, 0.08, 0.11, { seg: 10, rings: 6 });
  dorsal.rotateX(-0.45); dorsal.translate(0, 0.23, -0.02);
  parts.push(paint(dorsal, fin));
  // side (pectoral) fins and a little belly fin
  for (const s of [-1, 1]) {
    const pf = blob(0.025, 0.055, 0.085, { seg: 10, rings: 6 });
    pf.rotateX(0.6); pf.rotateY(s * 0.35); pf.translate(s * 0.19, -0.1, 0.02);
    parts.push(paint(pf, fin));
    // closed happy eye: a dark arc on each side of the head
    const arc = new TorusGeometry(0.045, 0.011, 5, 10, Math.PI);
    arc.rotateY(s * Math.PI / 2);
    arc.translate(s * 0.182, 0.06, 0.15);
    parts.push(paint(arc, eye));
    // smile
    const smile = new TorusGeometry(0.03, 0.008, 4, 8, Math.PI * 0.8);
    smile.rotateZ(Math.PI + 0.3);
    smile.rotateY(s * Math.PI / 2);
    smile.translate(s * 0.13, -0.03, 0.26);
    parts.push(paint(smile, eye));
  }
  return merge(parts);
}

export function fish(): PropPart[] {
  return [{ name: 'fish', geometry: fishGeo('#ffbf2e', '#ffd560', '#7a4a12', 22), material: propMaterial('fishGold') }];
}
/** Rare teal fish: same friendly shape, faceted translucent crystal with a golden rim light. */
export function tealFish(): PropPart[] {
  return [{ name: 'fish', geometry: fishGeo('#59e6d5', '#9ff7ea', '#1d6a63', 9), material: propMaterial('fishTeal') }];
}

// ------------------------------------------------------------------ crowd

/**
 * Cheering crowd seal: the final seal in its own upright
 * sitting pose (SEAL's scripts/build-crowd-seal.mjs makes crowdSealMesh.ts:
 * a ~6k-triangle near copy, a ~1k far copy and a ~190-triangle distant copy, the texture's colours baked
 * per vertex). Each instance draws the near copy within CROWD_LOD_DIST of the
 * camera, the far copy out to CROWD_DIST_DIST and the distant copy beyond (crowdLodMaterial re-sorts the seats). The flippers
 * carry `aArm` (side x weight) and the crowd shader raises and waves them
 * overhead, bobs and sways each instance with its own phase, so a whole stand
 * is two instanced draws with no per-frame CPU work. An instance colour tints
 * only the teal body (`aBody`).
 */
export function crowdSeal(): PropPart[] {
  CROWD_SHOULDER.set(CROWD_SEAL_SHOULDER[0] * CROWD_HEIGHT, CROWD_SEAL_SHOULDER[1] * CROWD_HEIGHT);
  const base = propMaterial('crowd');
  return [
    { name: 'crowd', geometry: crowdSealGeometry(CROWD_HEIGHT), material: paleCrowd(crowdLodMaterial(base, false)) },
    { name: 'crowd-far', geometry: crowdSealGeometry(CROWD_HEIGHT, 1), material: paleCrowd(crowdLodMaterial(base, 1)) },
    // beyond CROWD_DIST_DIST (45 m): ~190 triangles, a few pixels tall
    { name: 'crowd-dist', geometry: crowdSealGeometry(CROWD_HEIGHT, 2), material: paleCrowd(crowdLodMaterial(base, 2)) },
  ];
}

/**
 * the finish crowds are pale cream and grey seals. The built crowd material multiplies the
 * instance shade into the teal body, which stays teal whatever the shade; this swaps that line so
 * the shade REPLACES the body colour, keeping the baked light and dark of the paint (so the
 * shape, eyes and belly still read). A teal shade still gives a teal seal.
 */
function paleCrowd(m: Material): Material {
  const prev = m.onBeforeCompile;
  const key = m.customProgramCacheKey();
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    sh.vertexShader = sh.vertexShader.replace(
      'vColor.rgb = color.rgb * mix(vec3(1.0), instanceColor.rgb, aBody);',
      `float crowdLum = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
          vColor.rgb = mix(color.rgb, instanceColor.rgb * clamp(crowdLum * 2.0, 0.35, 1.15), aBody);`,
    );
  };
  m.customProgramCacheKey = () => `${key}+pale`;
  return m;
}

/**
 * Seat matrices for crowd seals on a grandstand (model space of the stand):
 * rows on each tier, a little jitter in spacing and yaw.
 */
export function crowdSlots(spacing = 0.72, scale = 0.85): Matrix4[] {
  const out: Matrix4[] = [];
  STAND_TIERS.forEach((t, row) => {
    for (let x = -STAND_LEN / 2 + 0.5 + (row % 2) * spacing * 0.5; x < STAND_LEN / 2 - 0.4; x += spacing) {
      const j = Math.sin(x * 12.9898 + row * 78.233) * 43758.5453;
      const r = j - Math.floor(j);
      const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (r - 0.5) * 0.6);
      out.push(new Matrix4().compose(new Vector3(x + (r - 0.5) * 0.15, t.h - 0.02, t.z + 0.25), q, new Vector3(scale, scale * (0.92 + r * 0.16), scale)));
    }
  });
  return out;
}
