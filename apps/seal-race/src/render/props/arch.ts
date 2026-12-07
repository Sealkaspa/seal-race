/**
 * The start and finish arches: carved blocks on an
 * elliptical ring, block legs on plinths, a square keystone carrying the real
 * Kaspa logo file (never redrawn), rounded snow on top. Styles:
 *  - 'glacier-start'  pale carved stone, ice-blue base blocks, no gold
 *  - 'glacier-finish' sandstone flagstones, gold bands, plinths and frame
 *  - 'canyon-start'   ice blocks with glowing teal seams
 *  - 'canyon-finish'  white stone with gold, the cavern finish
 */
import { Box3, BufferGeometry, Color, Float32BufferAttribute, Matrix4, Vector3, MeshBasicMaterial, PlaneGeometry, SRGBColorSpace, TextureLoader } from 'three';
import type { Material, MeshStandardMaterial, Texture, WebGLProgramParametersWithUniforms } from 'three';
import { LOOK_TIME } from '../look/materials';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { C, bendArc, blob, displace, fbm, merge, mix, paint, rand, rbox, warp } from './geo';
import { propMaterial } from './materials';
import type { PropMaterialKey } from './materials';
import type { PropPart } from './types';
import { assetUrl } from '../assets';

export type ArchStyle = 'glacier-start' | 'glacier-finish' | 'canyon-start' | 'canyon-finish';

export interface ArchOpts {
  style: ArchStyle;
  /** Inner half span at the ground (metres). */
  halfSpan: number;
  /** Height of the springline (top of the legs). */
  legH: number;
  /** Vertical / horizontal radius of the inner curve. */
  rise: number;
  /** Radial thickness of the ring. */
  thick?: number;
  /** Depth along the track. */
  depth?: number;
}

/**
 * The 3D logo disc on each track's arches (model names; 2 units
 * across, facing +Z): the Glacier ice logo on Glacier Run, the mint logo on
 * Ice Canyon. Mounted on the keystone's blank panel, front and back.
 */
export const ARCH_LOGO: Record<string, string> = {
  'glacier-run': 'kaspa-logo-glacier',
  'ice-canyon': 'kaspa-logo-mint',
};
/** Flat logo files (fallback when the 3D logo is missing, and the code-built arches). */
export const ARCH_LOGO_FLAT: Record<string, string> = {
  'glacier-run': 'brand/kaspa-logo-glacier-ice.webp',
  'ice-canyon': 'brand/kaspa-logo.webp',
};
const DEFAULT_LOGO = 'brand/kaspa-logo.webp';
export const logoPathFor = (trackId?: string): string => (trackId && ARCH_LOGO_FLAT[trackId]) || DEFAULT_LOGO;
export const logoModelFor = (trackId?: string): string => (trackId && ARCH_LOGO[trackId]) || 'kaspa-logo-mint';

const logoTex = new Map<string, Texture>();
/** The official logo file as a texture (loaded once per path, relative to the base URL). */
export function kaspaLogoTexture(path = DEFAULT_LOGO): Texture {
  let t = logoTex.get(path);
  if (!t) {
    t = new TextureLoader().load(assetUrl(path));
    t.colorSpace = SRGBColorSpace;
    t.anisotropy = 8;
    logoTex.set(path, t);
  }
  return t;
}

const logoMats = new Map<string, MeshBasicMaterial>();
/** Unlit logo face: slightly below white so it stays crisp under bloom; drawn just in front of its plate. */
export function kaspaLogoMaterial(path = DEFAULT_LOGO): MeshBasicMaterial {
  let m = logoMats.get(path);
  if (!m) {
    m = new MeshBasicMaterial({
      map: kaspaLogoTexture(path), color: new Color(0.93, 0.98, 0.98), toneMapped: false, transparent: true,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    logoMats.set(path, m);
  }
  return m;
}

let panelMat: MeshBasicMaterial | null = null;
function panelMaterial(): MeshBasicMaterial {
  panelMat ??= new MeshBasicMaterial({ color: new Color(0.86, 0.95, 0.95), toneMapped: false });
  return panelMat;
}

/** Height of the keystone centre for the given arch dimensions. */
export function archTopY(legH: number, halfSpan: number, rise: number, thick = 2.4): number {
  return legH + halfSpan * rise + thick / 2 + 0.25;
}

interface Palette { block: string[]; base: string[]; baseMat: PropMaterialKey; ringMat: PropMaterialKey; gold: boolean; snowAmt: number }

const PALETTES: Record<ArchStyle, Palette> = {
  'glacier-start': { block: ['#efe9de', '#e6e1d8', '#f3efe7', '#dcd9d3'], base: ['#cde9f3', '#bfe2ef'], baseMat: 'iceCells', ringMat: 'stone', gold: false, snowAmt: 1 },
  'glacier-finish': { block: ['#f0dcb6', '#ead2a6', '#f4e3c2', '#e3cba0'], base: ['#f3c766'], baseMat: 'gold', ringMat: 'stoneSand', gold: true, snowAmt: 1 },
  'canyon-start': { block: ['#cdeaf5', '#c2e4f2', '#d8f0f8', '#bfe0ef'], base: ['#bfe3f1', '#b4dcec'], baseMat: 'iceGlow', ringMat: 'iceGlow', gold: false, snowAmt: 1 },
  'canyon-finish': { block: ['#f1ede6', '#e9e5df', '#f6f3ee', '#e2dfda'], base: ['#f3c766'], baseMat: 'gold', ringMat: 'stone', gold: true, snowAmt: 1.2 },
};

/** Approximate arc length of the ellipse (rx, ry) between two angles. */
function arcLen(rx: number, ry: number, a0: number, a1: number): number {
  let s = 0;
  const n = 24;
  for (let i = 0; i < n; i++) {
    const a = a0 + ((a1 - a0) * (i + 0.5)) / n;
    s += Math.hypot(rx * Math.sin(a), ry * Math.cos(a)) * ((a1 - a0) / n);
  }
  return Math.abs(s);
}

/** One block of the ring between two angles, radial span [r0, r1] off the inner curve. */
function ringBlock(W: number, Ry: number, a0: number, a1: number, r0: number, r1: number, depth: number, bevel: number, seed: number, nx = 5): BufferGeometry {
  const len = arcLen(W, Ry, a0, a1);
  const g = rbox(len / 2, (r1 - r0) / 2, depth / 2, bevel, nx, 1, 1);
  g.translate(0, (r0 + r1) / 2, 0);
  // hand-carved: a little lumpiness
  warp(g, (p) => {
    const k = fbm(p.x * 1.3 + seed * 3, p.y * 1.3, p.z * 1.3 + seed) * 0.035;
    p.y += k; p.z += k * 0.6;
  }, false);
  return bendArc(g, len, a0, a1, W, Ry);
}


export function buildArch(o: ArchOpts): PropPart[] {
  const pal = PALETTES[o.style];
  const W = o.halfSpan, legH = o.legH, Ry = W * o.rise;
  // chunky by default: carved blocks about as deep as they are thick
  const T = o.thick ?? 2.4, D = o.depth ?? T * 0.95;
  const ring: BufferGeometry[] = [];
  const base: BufferGeometry[] = [];
  const gold: BufferGeometry[] = [];
  const snow: BufferGeometry[] = [];
  const col = (i: number) => C(pal.block[i % pal.block.length]!);
  const GOLD = '#f2c35c', GOLD_DK = '#dca240';
  const bev = Math.min(0.32, T * 0.13);

  /** Fat rounded snow pillow on top of a block of half size (hx, hz). */
  const pillow = (hx: number, hz: number, th: number, seed: number) => {
    const g = blob(hx * 1.02, th, hz * 1.04, { eH: 0.55, eV: 0.75, seg: 22, rings: 9, latMin: -0.75 });
    warp(g, (p) => {
      const l = fbm(p.x * 1.6 + seed, 0, p.z * 1.6 + seed);
      if (p.y < 0) p.y *= 0.5 + Math.max(0, l + 0.15) * 1.8; // lumpy drips over the edges
      else p.y *= 0.85 + l * 0.35;
    });
    return g;
  };

  // ---- piers: a big square base, two carved blocks, gold bands at the joints
  const legX = W + T / 2;
  const baseH = pal.gold ? 1.5 : 1.3;
  const PX = T / 2 + 0.35, PZ = D / 2 + 0.35;
  for (const side of [-1, 1]) {
    const pl = rbox(PX, baseH / 2, PZ, bev, 2, 1, 2);
    displace(pl, (p) => fbm(p.x * 1.2, p.y * 1.2, p.z * 1.2 + side) * 0.03);
    pl.translate(side * legX, baseH / 2, 0);
    (pal.gold ? gold : base).push(paint(pl, pal.base[0]!));
    if (pal.gold) {
      // chevron relief on the two faces of the base
      for (const z of [-1, 1]) {
        for (const s of [-1, 1]) {
          const bar = rbox(0.62, 0.11, 0.07, 0.05, 2, 1, 1);
          bar.rotateZ(s * 0.6);
          bar.translate(side * legX + s * 0.48, baseH * 0.5, z * (PZ + 0.02));
          gold.push(paint(bar, GOLD_DK));
        }
      }
    }
    const top = pillow(PX, PZ, 0.22, side * 3.1);
    top.translate(side * legX, baseH + 0.05, 0);
    snow.push(top);
    // snow drifts against the foot
    for (let k = 0; k < 3; k++) {
      const m = blob(0.6 + rand(k, side + 5) * 0.4, 0.38, 0.5, { seg: 12, rings: 6, latMin: -0.2 });
      m.translate(side * (legX + (k - 1) * 0.9), 0.02, (k % 2 ? 1 : -1) * (PZ + 0.3));
      snow.push(m);
    }
    const n = 2;
    const h = (legH - baseH) / n;
    for (let k = 0; k < n; k++) {
      const b = rbox(T / 2, h / 2 - 0.04, D / 2, bev, 2, 2, 2);
      displace(b, (p) => fbm(p.x * 1.1 + k, p.y * 1.1, p.z * 1.1 + side) * 0.05);
      b.translate(side * legX, baseH + h * (k + 0.5), 0);
      const isIce = !pal.gold && k === 0 && o.style === 'glacier-start';
      (isIce ? base : ring).push(paint(b, isIce ? pal.base[1 % pal.base.length]! : col(k + (side > 0 ? 2 : 0))));
      if (pal.gold) {
        // gold band around the joint above each block
        const band = rbox(T / 2 + 0.1, 0.16, D / 2 + 0.1, 0.06, 2, 1, 2);
        band.translate(side * legX, baseH + h * (k + 1) - (k === n - 1 ? 0.2 : 0), 0);
        gold.push(paint(band, GOLD));
        // gold corner caps on the four vertical edges
        for (const cx of [-1, 1]) for (const cz of [-1, 1]) {
          const cap = rbox(0.16, 0.34, 0.16, 0.05, 1, 1, 1, 1);
          cap.translate(side * legX + cx * (T / 2 - 0.02), baseH + h * k + 0.4, cz * (D / 2 - 0.02));
          gold.push(paint(cap, GOLD_DK));
        }
      }
    }
  }

  // ---- ring: big voussoirs from the springline to the keystone, a pillow of snow on each upper block
  const keyH = T * 0.78 + 0.5;
  const keyHalfA = Math.atan2(keyH * 0.95, Ry + T / 2);
  const per = 4;
  const gap = 0.012;
  let blockIx = 0;
  for (const [from, to] of [[0, Math.PI / 2 - keyHalfA], [Math.PI / 2 + keyHalfA, Math.PI]] as const) {
    for (let i = 0; i < per; i++) {
      const a0 = from + ((to - from) * i) / per + gap, a1 = from + ((to - from) * (i + 1)) / per - gap;
      const g = ringBlock(W, Ry, a0, a1, 0, T, D, bev, blockIx, 5);
      g.translate(0, legH, 0);
      ring.push(paint(g, col(blockIx)));
      const am = (a0 + a1) / 2;
      if (pal.gold && (i === 1 || i === 3)) {
        // gold strap across the joint after this block
        const aj = to > from ? a1 + gap : a0 - gap;
        const strap = ringBlock(W, Ry, aj - 0.035, aj + 0.035, -0.1, T + 0.12, D + 0.2, 0.05, 9, 1);
        strap.translate(0, legH, 0);
        gold.push(paint(strap, GOLD));
      }
      // snow pillow on blocks whose outer face looks up
      if (Math.sin(am) > 0.45) {
        const len = arcLen(W, Ry, a0, a1);
        const sp = rbox(len / 2 + 0.05, 0.2, D / 2 + 0.12, 0.18, 10, 1, 2);
        warp(sp, (p) => {
          const l = fbm(p.x * 1.4 + blockIx, 0, p.z * 1.4);
          if (p.y > 0) p.y *= 0.7 + Math.sin(Math.min(1, Math.max(0, (p.x + len / 2) / len)) * Math.PI) * (0.9 + l * 0.6);
          if (p.y < 0 && Math.abs(p.z) > D / 2 - 0.05) p.y -= Math.max(0, l + 0.2) * 0.45;
        }, false);
        sp.translate(0, T + 0.12, 0);
        snow.push(bendArc(sp, len, a0, a1, W, Ry).translate(0, legH, 0));
      }
      blockIx++;
    }
  }

  // ---- keystone: a big square block standing proud of the ring, framed logo on both faces
  const keyY = legH + Ry + T / 2;
  const kH = keyH;
  const key = rbox(kH, kH, D / 2 + 0.22, bev * 1.1, 2, 2, 2);
  key.translate(0, keyY + 0.25, 0);
  ring.push(paint(key, col(1)));
  const FZ = D / 2 + 0.24;
  const L = kH * 1.42;
  if (pal.gold) {
    // gold frame (four bars) with diamond corner caps
    for (const [w, h, x, y] of [[L / 2 + 0.2, 0.17, 0, L / 2 + 0.03], [L / 2 + 0.2, 0.17, 0, -L / 2 - 0.03], [0.17, L / 2 + 0.2, L / 2 + 0.03, 0], [0.17, L / 2 + 0.2, -L / 2 - 0.03, 0]] as const) {
      for (const z of [-1, 1]) {
        const bar = rbox(w, h, 0.09, 0.06, 2, 1, 1);
        bar.translate(x, keyY + 0.25 + y, z * FZ);
        gold.push(paint(bar, GOLD));
      }
    }
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const z of [-1, 1]) {
      const cap = rbox(0.26, 0.26, 0.1, 0.06, 1, 1, 1, 1);
      cap.rotateZ(Math.PI / 4);
      cap.translate(sx * (L / 2 + 0.05), keyY + 0.25 + sy * (L / 2 + 0.05), z * (FZ + 0.03));
      gold.push(paint(cap, GOLD_DK));
    }
  }
  const faces: BufferGeometry[] = [];
  const panel: BufferGeometry[] = [];
  for (const z of [-1, 1]) {
    const f = new PlaneGeometry(L, L);
    if (z < 0) f.rotateY(Math.PI);
    f.translate(0, keyY + 0.25, z * (FZ + 0.012));
    faces.push(paint(f, '#ffffff'));
    const pl = new PlaneGeometry(L * 1.04, L * 1.04);
    if (z < 0) pl.rotateY(Math.PI);
    pl.translate(0, keyY + 0.25, z * (FZ + 0.006));
    panel.push(paint(pl, '#ffffff'));
  }
  const logoGeo = merge(faces);
  {
    const pos = logoGeo.getAttribute('position');
    const uv = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i) - keyY - 0.25, z = pos.getZ(i);
      uv[i * 2] = (z < 0 ? -x : x) / L + 0.5;
      uv[i * 2 + 1] = y / L + 0.5;
    }
    logoGeo.setAttribute('uv', new Float32BufferAttribute(uv, 2));
  }
  const keySnow = pillow(kH + 0.05, D / 2 + 0.24, 0.42, 7.7);
  keySnow.translate(0, keyY + 0.25 + kH + 0.08, 0);
  snow.push(keySnow);

  const parts: PropPart[] = [
    { name: 'panel', geometry: merge(panel), material: panelMaterial() },
    { name: 'stone', geometry: merge(ring), material: propMaterial(pal.ringMat) },
    { name: 'snow', geometry: merge(snow.map((g) => paint(g, (p, n) => mix(C('#e8f0fa'), C('#ffffff'), n.y * 0.5 + 0.5 + p.y * 0)))), material: propMaterial('snow') },
    { name: 'logo', geometry: logoGeo, material: kaspaLogoMaterial() },
  ];
  if (base.length) parts.push({ name: 'base', geometry: merge(base), material: propMaterial(pal.baseMat) });
  if (gold.length) parts.push({ name: 'gold', geometry: merge(gold), material: propMaterial('gold') });
  return parts;
}

// ------------------------------------------------------------------ arch GLB

/**
 * Measurements of public/models/arch.glb (Start_Finish_Arch_3D_FINAL) in its
 * own model space after the node transform: 1.0 wide (x -0.5..0.5), 0.862
 * tall (base at y = 0), 0.214 deep. The clear opening is 0.593 wide at the
 * ground (legs' inner faces at x = +-0.296) and 0.624 high at the crown. The
 * keystone carries a blank pale panel centred at y = 0.72, about 0.18 x 0.13,
 * whose face sits at z = +-0.058 (the gold frame stands proud to +-0.08).
 */
export const ARCH_GLB = { width: 1, height: 0.862, depth: 0.214, openingHalf: 0.296, openingTop: 0.624, panelY: 0.72, panelZ: 0.058, panelH: 0.13 } as const;

/** Uniform scale that makes the GLB's clear opening span `clearHalf` metres each side of the centre line. */
export function archGlbScale(clearHalf: number): number {
  return clearHalf / ARCH_GLB.openingHalf;
}

const glbMats = new WeakMap<Material, Material>();
/**
 * The GLB's own textured material, with the gold trim made metallic: the
 * texture's warm yellow areas get high metalness and lower roughness in the
 * shader (a colour mask, no extra texture); stone and snow stay matte.
 */
function archGlbMaterial(src: Material): Material {
  const hit = glbMats.get(src);
  if (hit) return hit;
  const s0 = src as MeshStandardMaterial;
  if (!s0.isMeshStandardMaterial) return src;
  const m = s0.clone();
  m.name = 'arch-glb';
  m.envMapIntensity = 1.2;
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
      {
        vec3 c = diffuseColor.rgb;
        // gold mask: warm, saturated yellow (r, g well above b)
        float gold = smoothstep(0.08, 0.22, min(c.r, c.g) - c.b) * smoothstep(0.25, 0.45, c.r);
        archGold = gold;
        roughnessFactor = mix(roughnessFactor, 0.25, gold);
      }`).replace('#include <metalnessmap_fragment>', `#include <metalnessmap_fragment>
      metalnessFactor = mix(metalnessFactor, 0.9, archGold);
      diffuseColor.rgb = mix(diffuseColor.rgb, diffuseColor.rgb * vec3(1.08, 0.95, 0.7), archGold * 0.6);`)
      .replace('void main() {', 'float archGold = 0.0;\nvoid main() {');
  };
  m.customProgramCacheKey = () => 'arch-glb-gold';
  glbMats.set(src, m);
  return m;
}

/**
 * The real Kaspa logo on both faces of the GLB's keystone panel, in the GLB's
 * model space (draw it with the same matrix as the arch). Never a drawn logo:
 * the file /brand/kaspa-logo.webp, square, slightly off the panel.
 */
export function archLogoOverlay(): PropPart[] {
  // the file has a white margin: size the plane so the mark fills the panel; the proud gold frame hides the overflow
  const L = 0.17;
  const faces: BufferGeometry[] = [];
  for (const z of [-1, 1]) {
    const f = new PlaneGeometry(L, L);
    if (z < 0) f.rotateY(Math.PI);
    f.translate(0, ARCH_GLB.panelY, z * (ARCH_GLB.panelZ + 0.004));
    faces.push(f);
  }
  const g = mergeGeometries(faces);
  if (!g) throw new Error('logo overlay merge failed');
  return [{ name: 'logo', geometry: g, material: kaspaLogoMaterialOffset() }];
}

let logoOffMat: MeshBasicMaterial | null = null;
function kaspaLogoMaterialOffset(): MeshBasicMaterial {
  logoOffMat ??= new MeshBasicMaterial({
    map: kaspaLogoTexture(DEFAULT_LOGO), color: new Color(0.95, 0.99, 0.99), toneMapped: false, transparent: true,
    polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4,
  });
  return logoOffMat;
}

/**
 * The arch GLB parts dressed for the game: metallic gold trim and the
 * real logo overlay. Use as `archGlbParts(getModel('start-finish-arch').parts)` when
 * `getModel('start-finish-arch').source === 'glb'`.
 */
export function archGlbParts(parts: PropPart[]): PropPart[] {
  return [...parts.map((p) => ({ ...p, material: archGlbMaterial(p.material) })), ...archLogoOverlay()];
}

// ------------------------------------------------------------------ stretched track arch

/**
 * Flat logo plaque for the GLB arch's keystone, in metres, centred on the
 * origin: a gold-edged plate of side `side` through the keystone with the
 * real logo file on BOTH faces (front +Z, back -Z). Built separately from the
 * arch so stretching the arch in X never distorts the logo.
 */
export function archPlaque(side: number, halfDepth: number, logoPath = DEFAULT_LOGO): PropPart[] {
  const plate = rbox(side / 2, side / 2, halfDepth, side * 0.06, 2, 2, 1);
  const faces: BufferGeometry[] = [];
  const L = side * 0.9;
  for (const z of [-1, 1]) {
    const f = new PlaneGeometry(L, L);
    if (z < 0) f.rotateY(Math.PI);
    f.translate(0, 0, z * (halfDepth + side * 0.004));
    // crop the file's white margin so the mark fills the plaque
    const uv = f.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) uv.setXY(i, 0.16 + uv.getX(i) * 0.68, 0.16 + uv.getY(i) * 0.68);
    faces.push(f);
  }
  const logo = mergeGeometries(faces);
  if (!logo) throw new Error('plaque merge failed');
  return [
    { name: 'plaque', geometry: paint(plate, '#f2c35c'), material: propMaterial('gold') },
    { name: 'logo', geometry: logo, material: kaspaLogoMaterial(logoPath) },
  ];
}

export interface TrackArchOpts {
  /** Track id ('glacier-run' | 'ice-canyon'): picks the logo file (ARCH_LOGO). */
  track?: string;
  /** Start or finish (the fallback code arch differs; the GLB is the same). */
  kind: 'start' | 'finish';
  /** Clear half width at the ground (road + berms), metres. */
  clearHalf: number;
  /** Overall arch height, metres. Default: 0.58 x the X scale (about 12.5 m at the finish, 17.5 m on the start pad). */
  height?: number;
}

/** Scales the GLB arch gets for these options: X from the width, Y/Z from the height. */
export function trackArchScale(o: TrackArchOpts): { sx: number; sy: number; sz: number } {
  const sx = o.clearHalf / ARCH_GLB.openingHalf;
  const sy = o.height ? o.height / ARCH_GLB.height : sx * 0.58;
  return { sx, sy, sz: sy };
}

/** A copy with float positions/normals/uvs: the GLB's attributes are quantised (normalised int16), which a big scale would clamp. */
export function floatGeometry(src: BufferGeometry): BufferGeometry {
  const g = new BufferGeometry();
  for (const [name, a] of Object.entries(src.attributes)) {
    const arr = new Float32Array(a.count * a.itemSize);
    for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) arr[i * a.itemSize + k] = a.getComponent(i, k);
    g.setAttribute(name, new Float32BufferAttribute(arr, a.itemSize));
  }
  if (src.index) g.setIndex(src.index);
  return g;
}

const trackArchCache = new Map<string, PropPart[]>();
/**
 * A start or finish arch for a track, ready to place, in METRES (origin on
 * the ground at the road centre, +Z = direction of travel, draw it with an
 * unscaled track-frame matrix). From the GLB parts when given
 * (`getModel('start-finish-arch')` with source 'glb'): stretched in X to span
 * `clearHalf`, scaled in Y/Z to `height`, gold trim made metallic, and a
 * separate undistorted logo plaque on both faces of the keystone. Without the
 * GLB it falls back to the code-built arch of the track's style.
 */
export function trackArchParts(o: TrackArchOpts, glbParts: PropPart[] | null, logoParts: PropPart[] | null = null): PropPart[] {
  const logoPath = logoPathFor(o.track);
  const key = `${o.track}|${o.kind}|${o.clearHalf.toFixed(3)}|${o.height ?? ''}|${glbParts ? 'glb' : 'code'}|${logoParts ? 'logo3d' : 'flat'}`;
  const hit = trackArchCache.get(key);
  if (hit) return hit;
  let parts: PropPart[];
  if (glbParts) {
    const { sx, sy, sz } = trackArchScale(o);
    const m = new Matrix4().makeScale(sx, sy, sz);
    parts = glbParts.map((p) => ({ ...p, geometry: floatGeometry(p.geometry).applyMatrix4(m), material: archGlbMaterial(p.material) }));
    if (logoParts) {
      // the 3D logo disc on the blank panel, front and back, uniform (never stretched)
      parts.push(...archLogo3D(logoParts, ARCH_GLB.panelH * 1.3 * sy, ARCH_GLB.panelY * sy, (ARCH_GLB.panelZ + 0.012) * sz, o.track));
    } else {
      // plaque: square, uniform, over the keystone's blank panel; a bit bigger than the panel's height
      const side = ARCH_GLB.panelH * 1.22 * sy;
      const half = (ARCH_GLB.panelZ + 0.026) * sz;
      for (const p of archPlaque(side, half, logoPath)) {
        p.geometry.translate(0, ARCH_GLB.panelY * sy, 0);
        parts.push(p);
      }
    }
  } else {
    const canyon = o.track === 'ice-canyon';
    const style: ArchStyle = o.kind === 'start' ? (canyon ? 'canyon-start' : 'glacier-start') : canyon ? 'canyon-finish' : 'glacier-finish';
    parts = buildArch({ style, halfSpan: o.clearHalf, legH: 5, rise: o.kind === 'start' ? 0.56 : 0.66, thick: o.kind === 'start' ? 2.8 : 2.4 })
      .map((p) => (p.name === 'logo' ? { ...p, material: kaspaLogoMaterial(logoPath) } : p));
  }
  trackArchCache.set(key, parts);
  return parts;
}

// ------------------------------------------------------------------ 3D logo discs

const logoMats3D = new Map<string, Material>();
/**
 * Materials for the logo discs, by part: the K is never touched; the
 * gold rim becomes polished metal; on the Glacier ice face a soft shimmer
 * sweeps across every few seconds.
 */
function logoDiscMaterial(src: Material, partName: string, shimmer: boolean): Material {
  const s0 = src as MeshStandardMaterial;
  const name = (s0.name || partName || '').toLowerCase();
  if (!s0.isMeshStandardMaterial || name.startsWith('k')) return src;
  const key = `${src.uuid}|${shimmer ? 1 : 0}`;
  const hit = logoMats3D.get(key);
  if (hit) return hit;
  const m = s0.clone();
  if (name.includes('gold')) { m.metalness = 0.95; m.roughness = 0.25; }
  else { m.roughness = Math.min(m.roughness, 0.22); m.envMapIntensity = 1.2; }
  if (shimmer && name.includes('ice')) {
    m.onBeforeCompile = (sh: WebGLProgramParametersWithUniforms) => {
      sh.uniforms.uTime = LOOK_TIME;
      sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vLgObj;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvLgObj = position;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying vec3 vLgObj;')
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          {
            // a diagonal shimmer sweeping across the ice face every ~4 s
            float u = (vLgObj.x + vLgObj.y) * 0.5;
            float ph = mod(uTime * 0.5, 2.0) * 2.4 - 1.2;
            float band = smoothstep(0.16, 0.0, abs(u - ph));
            totalEmissiveRadiance += vec3(0.75, 0.95, 1.0) * band * 0.9;
          }`);
    };
    m.customProgramCacheKey = () => 'logo-ice-shimmer';
  }
  logoMats3D.set(key, m);
  return m;
}

/**
 * The 3D logo disc (its parts) placed on the arch's keystone panel, front
 * (+Z) and back (turned round), `diameter` metres across, centred at height
 * `y`, its back face at +-`z`.
 */
export function archLogo3D(logoParts: PropPart[], diameter: number, y: number, z: number, trackId?: string): PropPart[] {
  const box = new Box3();
  const geos = logoParts.map((p) => floatGeometry(p.geometry));
  for (const g of geos) { g.computeBoundingBox(); box.union(g.boundingBox!); }
  const c = box.getCenter(new Vector3());
  const k = diameter / Math.max(1e-3, box.max.x - box.min.x);
  const shimmer = trackId === 'glacier-run';
  const out: PropPart[] = [];
  logoParts.forEach((p, i) => {
    const front = geos[i]!.clone().translate(-c.x, -c.y, -box.min.z).scale(k, k, k);
    const back = front.clone().rotateY(Math.PI);
    front.translate(0, y, z);
    back.translate(0, y, -z);
    const merged = mergeGeometries([front, back]);
    if (merged) out.push({ name: `logo3d-${p.name ?? i}`, geometry: merged, material: logoDiscMaterial(p.material, p.name ?? '', shimmer) });
  });
  return out;
}
