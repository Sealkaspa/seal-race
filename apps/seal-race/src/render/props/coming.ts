/**
 * Small stand-ins for the coming models (igloo, gold trophy, winter
 * beanie, lantern post). They only hold the model names until the GLBs land
 * in public/models/<name>.glb, which replace them with no code change.
 */
import { Box3, CylinderGeometry, LinearFilter, LinearMipmapLinearFilter, PlaneGeometry, SphereGeometry, Vector3 } from 'three';
import { kaspaLogoMaterial, kaspaLogoTexture } from './arch';
import { MAT } from '../look/materials';
import { blob, lathe, merge, paint } from './geo';
import { propMaterial } from './materials';
import type { PropPart } from './types';

/** Snow-block dome, 3 m across, entrance toward +Z. */
export function comingIgloo(): PropPart[] {
  const dome = blob(1.5, 1.3, 1.5, { seg: 24, rings: 10, latMin: 0 });
  const door = blob(0.5, 0.75, 0.6, { seg: 12, rings: 6, latMin: 0 }); door.translate(0, 0, 1.35);
  return [{ name: 'snow', geometry: merge([paint(dome, '#f4f8fc'), paint(door, '#e8f0f8')]), material: propMaterial('snow') }];
}

/** Gold cup on a stepped base, 0.6 m tall. */
export function comingTrophy(): PropPart[] {
  const cup = lathe([[0, 0], [0.16, 0], [0.16, 0.06], [0.08, 0.1], [0.04, 0.22], [0.05, 0.3], [0.17, 0.42], [0.2, 0.6], [0.18, 0.6], [0, 0.4]], 20);
  return [{ name: 'gold', geometry: paint(cup, '#ffc56b'), material: propMaterial('gold') }];
}

/** Teal knitted beanie with a cream pompom, about head size. */
export function comingBeanie(): PropPart[] {
  const hat = blob(0.14, 0.13, 0.14, { seg: 16, rings: 8, latMin: 0 });
  const cuff = new CylinderGeometry(0.15, 0.15, 0.05, 16, 1, true); cuff.translate(0, 0.02, 0);
  const pom = new SphereGeometry(0.045, 10, 8); pom.translate(0, 0.14, 0);
  return [{ name: 'cloth', geometry: merge([paint(hat, '#3fb8aa'), paint(cuff, '#f2ead8'), paint(pom, '#f7f1e3')]), material: propMaterial('plain') }];
}

/** Thin post with a glowing lamp, 2.4 m tall. */
export function comingLantern(): PropPart[] {
  const post = new CylinderGeometry(0.05, 0.07, 2.2, 8); post.translate(0, 1.1, 0);
  const lamp = new SphereGeometry(0.16, 12, 8); lamp.translate(0, 2.3, 0);
  return [
    { name: 'metal', geometry: paint(post, '#5a6470'), material: propMaterial('metal') },
    { name: 'glow', geometry: paint(lamp, '#ffffff'), material: MAT.glowGold },
  ];
}

// ------------------------------------------------------------------ trophy plaque decal

export interface PlaqueDecalOpts {
  /** Part whose front face is the plaque (matched by name, case-insensitive substring). Default 'plaque'. */
  partName?: string;
  /**
   * Or an explicit plaque box in model space; its +Z face gets the decal.
   * Used when no part matches. Default: the front of the base (the lowest
   * 22 % of the model, centred, 55 % of its width).
   */
  box?: Box3;
  /** Logo file (relative to the base URL); never redrawn. */
  logoPath?: string;
  /** Fraction of the plaque face the logo may fill (keeps its square aspect). */
  fill?: number;
  /** Margin of the logo file to crop away on each side (0..0.4; the official full-bleed disc needs 0). */
  crop?: number;
}

/**
 * The real Kaspa logo as a crisp decal on the trophy's blank plaque: a flat
 * quad just in front of the plaque's +Z face, sized to fit it with the logo's
 * aspect kept, using the logo file with maximum anisotropy and trilinear
 * mipmaps. Returns the parts with the decal part ('logo') added. For the
 * coming gold-trophy.glb:
 *   trophyWithLogo(getModel('gold-trophy').parts, renderer.capabilities.getMaxAnisotropy())
 */
export function trophyWithLogo(parts: PropPart[], maxAnisotropy = 8, o: PlaqueDecalOpts = {}): PropPart[] {
  const name = (o.partName ?? 'plaque').toLowerCase();
  const hit = parts.find((p) => (p.name ?? '').toLowerCase().includes(name));
  const box = new Box3();
  if (hit) {
    hit.geometry.computeBoundingBox();
    box.copy(hit.geometry.boundingBox!);
  } else if (o.box) {
    box.copy(o.box);
  } else {
    const all = new Box3();
    for (const p of parts) { p.geometry.computeBoundingBox(); all.union(p.geometry.boundingBox!); }
    const size = all.getSize(new Vector3());
    const cx = (all.min.x + all.max.x) / 2;
    box.set(new Vector3(cx - size.x * 0.275, all.min.y + size.y * 0.03, all.min.z), new Vector3(cx + size.x * 0.275, all.min.y + size.y * 0.22, all.max.z));
  }
  const size = box.getSize(new Vector3());
  const side = Math.min(size.x, size.y) * (o.fill ?? 0.86);
  const g = new PlaneGeometry(side, side);
  g.translate((box.min.x + box.max.x) / 2, (box.min.y + box.max.y) / 2, box.max.z + Math.max(0.002, size.z * 0.01));
  // crop the logo file's white margin so the mark fills the plaque
  const cr = o.crop ?? 0.16;
  const uv = g.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) uv.setXY(i, cr + uv.getX(i) * (1 - 2 * cr), cr + uv.getY(i) * (1 - 2 * cr));
  const tex = kaspaLogoTexture(o.logoPath);
  tex.anisotropy = Math.max(tex.anisotropy, maxAnisotropy);
  tex.generateMipmaps = true;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.magFilter = LinearFilter;
  tex.needsUpdate = true;
  return [...parts, { name: 'logo', geometry: g, material: kaspaLogoMaterial(o.logoPath) }];
}

/** Stand-in for the 3D logo discs (2 units across, facing +Z): a flat disc with the logo file. */
export function logoDisc(path?: string): () => PropPart[] {
  return () => {
    const side = new CylinderGeometry(1, 1, 0.12, 48);
    side.rotateX(Math.PI / 2);
    const face = new PlaneGeometry(2, 2);
    face.translate(0, 0, 0.061);
    return [
      { name: 'disc', geometry: paint(side, '#dfe8ee'), material: propMaterial('plain') },
      { name: 'logo', geometry: face, material: kaspaLogoMaterial(path) },
    ];
  };
}
