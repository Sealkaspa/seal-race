/**
 * Contact (blob) shadows for props: soft cool-blue ovals on the ground, one
 * InstancedMesh for any number of them (one draw call).
 *
 * The real sun shadow map runs only on High and only in a small box around
 * the player, so these carry the grounding everywhere else: under props far
 * away on High, and under everything on Medium (slightly stronger there, since
 * nothing else darkens the contact).
 *
 * Usage (R3F):
 *   <BlobShadows items={[{ x, y, z, rx: 1.2, rz: 0.8, yaw }]} />
 * where y is the ground height and rx / rz the half sizes in metres. Put the
 * points slightly above the ground (the material uses polygon offset too).
 * For seals, Seals.tsx already draws its own blobs.
 */
import { useEffect, useMemo, useState } from 'react';
import {
  CanvasTexture, Color, Euler, InstancedMesh, Matrix4, MeshBasicMaterial, PlaneGeometry, Quaternion, Vector3,
} from 'three';
import type { Material, Object3D } from 'three';
import { useLookQuality } from '../look/quality';

export interface BlobShadowItem {
  x: number; y: number; z: number;
  /** Half width (along the item's X) and half depth (along Z), metres. */
  rx: number;
  rz?: number;
  /** Rotation about Y, radians. */
  yaw?: number;
  /** 0..1 darkness multiplier (default 1). */
  strength?: number;
}

let tex: CanvasTexture | null = null;
function blobTexture(): CanvasTexture {
  if (tex) return tex;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(255,255,255,1)');
  grad.addColorStop(0.45, 'rgba(255,255,255,0.7)');
  grad.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  tex = new CanvasTexture(c);
  return tex;
}

const mats = new Map<string, MeshBasicMaterial>();
/** Shared blob-shadow material (cool blue-violet, like the snow's shadow side). */
export function blobShadowMaterial(opacity = 0.42): MeshBasicMaterial {
  const key = opacity.toFixed(2);
  let m = mats.get(key);
  if (!m) {
    m = new MeshBasicMaterial({
      map: blobTexture(), color: new Color('#3a4c8c'), transparent: true, opacity, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    m.name = 'look/blob-shadow';
    mats.set(key, m);
  }
  return m;
}

let plane: PlaneGeometry | null = null;
function blobPlane(): PlaneGeometry {
  if (!plane) {
    plane = new PlaneGeometry(2, 2);
    plane.rotateX(-Math.PI / 2);
  }
  return plane;
}

export function BlobShadows({ items, opacity }: { items: BlobShadowItem[]; opacity?: number }) {
  const q = useLookQuality();
  const op = opacity ?? (q.shadowMap > 0 ? 0.34 : 0.46);
  const mesh = useMemo(() => {
    const m = new InstancedMesh(blobPlane(), blobShadowMaterial(op), Math.max(1, items.length));
    const mtx = new Matrix4(), qt = new Quaternion(), p = new Vector3(), s = new Vector3(), up = new Vector3(0, 1, 0);
    items.forEach((it, i) => {
      qt.setFromAxisAngle(up, it.yaw ?? 0);
      p.set(it.x, it.y + 0.02, it.z);
      const k = it.strength ?? 1;
      s.set(it.rx * (0.9 + 0.1 * k), 1, (it.rz ?? it.rx) * (0.9 + 0.1 * k));
      m.setMatrixAt(i, mtx.compose(p, qt, s));
    });
    m.count = items.length;
    m.instanceMatrix.needsUpdate = true;
    m.computeBoundingSphere();
    m.renderOrder = 2;
    m.name = 'blob-shadows';
    return m;
  }, [items, op]);
  useEffect(() => () => { mesh.dispose(); }, [mesh]);
  return <primitive object={mesh} />;
}

/** Material names of instanced ground props that get a contact blob (pods, rocks, crystals, logs, igloos, pines). */
const AUTO_BLOB_MATERIALS = ['start-pod', 'rock-glb', 'prop-rock', 'ice-look/ice-crystal', 'log-glb', 'igloo', 'pine-glb', 'snowy-rock'];

/**
 * Finds the instanced ground props in the scene by material name and puts a blob under each
 * instance (footprint from the model's bounding box, scaled per instance; model origin on the
 * ground, as every prop is built). Scans once the scene has settled and again a few seconds later.
 */
export function AutoBlobShadows({ scene, names = AUTO_BLOB_MATERIALS }: { scene: Object3D; names?: string[] }) {
  const [items, setItems] = useState<BlobShadowItem[]>([]);
  useEffect(() => {
    const scan = () => {
      const out: BlobShadowItem[] = [];
      const m = new Matrix4(), p = new Vector3(), qt = new Quaternion(), s = new Vector3(), e = new Euler();
      scene.traverse((o) => {
        const im = o as InstancedMesh;
        if (!im.isInstancedMesh || im.name === 'blob-shadows') return;
        const mat = im.material as Material;
        const mname = Array.isArray(mat) ? '' : (mat.name ?? '');
        if (!names.some((n) => mname.includes(n))) return;
        const g = im.geometry;
        if (!g.boundingBox) g.computeBoundingBox();
        const bb = g.boundingBox!;
        const hx = (bb.max.x - bb.min.x) / 2, hz = (bb.max.z - bb.min.z) / 2;
        im.updateWorldMatrix(true, false);
        for (let i = 0; i < im.count; i++) {
          im.getMatrixAt(i, m);
          m.premultiply(im.matrixWorld);
          m.decompose(p, qt, s);
          if (s.x === 0) continue;
          const rx = hx * Math.abs(s.x) * 1.15, rz = hz * Math.abs(s.z) * 1.15;
          if (rx > 8 || rz > 8 || rx < 0.15) continue;
          e.setFromQuaternion(qt, 'YXZ');
          out.push({ x: p.x + (bb.min.x + bb.max.x) / 2 * s.x, y: p.y, z: p.z + (bb.min.z + bb.max.z) / 2 * s.z, rx, rz, yaw: e.y });
        }
      });
      // one blob per spot (parts of the same prop share an instance position)
      const seen = new Set<string>();
      setItems(out.filter((b) => { const k = `${b.x.toFixed(1)},${b.z.toFixed(1)}`; if (seen.has(k)) return false; seen.add(k); return true; }));
    };
    const t = [1500, 5000].map((ms) => setTimeout(scan, ms));
    return () => { for (const x of t) clearTimeout(x); };
  }, [scene, names]);
  return items.length ? <BlobShadows items={items} /> : null;
}
