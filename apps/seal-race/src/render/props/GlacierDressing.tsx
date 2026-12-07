/**
 * Glacier Run's long straights after the hairpin (graphics pass): the obstacle straight and the final straight
 * get ice formations on the shoulders (the two ice crystal clusters, placed by glacierLayout.ts in three
 * sizes, leaned and squashed per instance so they do not visibly repeat; spikes and chunks without the models),
 * the ice waterfalls set into the ice walls (shimmering cracks, mist at the foot), Kaspa banners,
 * penguin and seal spectator groups, and the ice arch over each straight (the layout's spots; the prism
 * arch without the model). Everything stands beyond the curbs or high over the road: the racing
 * surface and the sim are untouched. Counts scale with the tier's prop density; the arches and waterfall are
 * drawn on every tier.
 */
import { useEffect, useMemo } from 'react';
import { AdditiveBlending, Box3, DoubleSide, Group, InstancedMesh, Matrix4, Mesh, PlaneGeometry, Quaternion, ShaderMaterial, Vector3 } from 'three';
import { LOOK_TIME } from '../look/materials';
import type { BufferGeometry, Material, MeshStandardMaterial } from 'three';
import { getModel } from '../models/ModelLibrary';
import { profile } from '../look/quality';
import { frameAt, halfWidthAt, makeFrame, spansOf } from '../trackPath';
import type { TrackPath } from '../trackPath';
import type { SectionKind } from '../../game/sim';
import { hash01 } from '../trackGeometry';
import { BERM_OUT } from '../terrain/glacier';
import { iceLook } from './iceLook';
import { ARCH_MODEL, archLook, hasArchModel, iceArchGroup, spectatorMeshes, spectatorSpots } from './GlacierFinish';
import { glacierLayout } from './glacierLayout';
import { placementMatrix } from './GlacierLandmarks';
import { LodProp } from './LodProp';
import { freezeStatic } from './freezeStatic';
import { KaspaBanners } from './KaspaBanners';

/** The straights that get dressed. */
const KINDS: SectionKind[] = ['obstacles', 'straight'];

/** The ice waterfall (glacierLayout `waterfall`: set flat into the ice wall beside the middle straights). */
const ICE_FALLS = 'glacier-ice-waterfall';
/** Its ice: glassier than the walls, with slow glowing cracks and a strong rim, so it shimmers as the camera passes. */
const fallsLook = (m: Material) => iceLook(m, { key: 'glacier-ice-falls', transmission: 0, cracks: 0.35, crackScale: 0.18, rim: 1 });
let mistMat: ShaderMaterial | null = null;
/** A band of soft mist along the falls' foot (model front +Z), one additive draw, breathing slowly. */
function fallsMist(width: number): Mesh {
  mistMat ??= new ShaderMaterial({
    uniforms: { uTime: LOOK_TIME },
    transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide,
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */ `
      uniform float uTime;
      varying vec2 vUv;
      void main() {
        float x = vUv.x * 6.2832;
        float puff = 0.55 + 0.45 * sin(x * 2.0 + uTime * 0.7) * sin(x * 3.3 - uTime * 0.45);
        float a = smoothstep(0.0, 0.25, vUv.x) * (1.0 - smoothstep(0.75, 1.0, vUv.x)) * pow(max(1.0 - vUv.y, 0.0), 1.6) * smoothstep(0.0, 0.15, vUv.y);
        gl_FragColor = vec4(vec3(0.92, 0.97, 1.0) * a * puff * 0.22, 1.0);
      }`,
  });
  const g = new PlaneGeometry(width * 0.95, width * 0.18);
  g.translate(0, width * 0.09, width * 0.12);
  const m = new Mesh(g, mistMat);
  m.name = 'falls-mist';
  m.renderOrder = 3;
  return m;
}

/** Instanced without LOD (small and few); the crystal clusters below have their own LOD. */
const FORMATIONS = ['ice-crystal-spikes', 'ice-chunk-cluster', 'ice-chunk-shard'] as const;
/** The crystal clusters (about 1 m, 2.4k tris, `-lod1` 600). */
const CRYSTALS = ['glacier-crystal-a', 'glacier-crystal-b'] as const;
const crystalLook = (m: Material) => iceLook(m, { key: 'glacier-crystal', transmission: 0, cracks: 0.15, rim: 0.7 });

function shoulderOf(path: TrackPath, kind: string, side: -1 | 1): number {
  const t = (path.data.terrain as Record<string, { left?: { shoulder?: number }; right?: { shoulder?: number } }>)[kind];
  return (side < 0 ? t?.left?.shoulder : t?.right?.shoulder) ?? 2;
}

/** A matrix on the track frame: lateral, height, uniform scale, turned `yaw` about the frame's up. */
function placed(path: TrackPath, s: number, lat: number, scale: number, yaw: number): Matrix4 {
  const f = frameAt(path, s, makeFrame());
  const p = f.p.clone().addScaledVector(f.r, lat);
  const q = new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(f.r.clone().negate(), f.u, f.t));
  q.multiply(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), yaw));
  return new Matrix4().compose(p, q, new Vector3(scale, scale, scale));
}

function instancedModel(name: string, mats: Matrix4[], look?: (m: Material) => Material): { group: Group } {
  const g = new Group();
  const model = getModel(name);
  if (!mats.length || model.source !== 'glb') return { group: g };
  for (const part of model.parts) {
    const im = new InstancedMesh(part.geometry, look ? look(part.material) : part.material, mats.length);
    mats.forEach((m, i) => im.setMatrixAt(i, m));
    im.computeBoundingSphere();
    im.castShadow = false;
    im.receiveShadow = true;
    g.add(im);
  }
  return { group: g };
}

export function GlacierDressing({ path }: { path: TrackPath }) {
  const bannerMats = useMemo(() => {
    const out: Matrix4[] = [];
    // the obstacle straight (the final straight has its own banners from the track rules)
    for (const sp of spansOf(path, 'obstacles')) {
      let k = 0;
      for (let s = sp.from + 12; s < sp.to - 10; s += 24, k++) {
        const side = k % 2 ? 1 : -1;
        const lat = side * (halfWidthAt(s) + 3.2);
        // the banner faces the road (the model's front is +Z; +X is the frame's left)
        out.push(placed(path, s, lat, 4.6, side > 0 ? Math.PI / 2 : -Math.PI / 2));
      }
    }
    return out;
  }, [path]);

  const built = useMemo(() => {
    const root = new Group();
    root.name = 'glacier-dressing';
    const own: BufferGeometry[] = [];
    const mats: Material[] = [];
    const density = profile().propDensity;
    const forms: Matrix4[][] = FORMATIONS.map(() => []);
    const crystalsOn = CRYSTALS.every((n) => getModel(n).source === 'glb');
    const crystals: Matrix4[][] = CRYSTALS.map(() => []);
    let k = 0;
    const archAt: number[] = [];
    let spot = { penguins: [] as Matrix4[], seals: [] as Matrix4[] };
    for (const kind of KINDS) {
      for (const sp of spansOf(path, kind)) {
        // without the crystal clusters (placed by the layout below): the spikes and chunks in clumps
        for (let s = sp.from + 6; !crystalsOn && s < sp.to - 6; s += 7 / density, k++) {
          for (const side of [-1, 1] as const) {
            if (hash01(k, side * 3) < 0.35) continue;
            const room = Math.max(0.6, shoulderOf(path, kind, side) - 0.8);
            const n = 1 + Math.floor(hash01(k, side * 5) * 3);
            for (let i = 0; i < n; i++) {
              const ss = s + (i - n / 2) * 1.6;
              const edge = halfWidthAt(ss) + BERM_OUT + 0.5;
              const yaw = hash01(i, k) * Math.PI * 2;
              const lat = side * (edge + hash01(k * 7 + i, side) * room);
              const which = Math.floor(hash01(k * 3 + i, side * 9) * FORMATIONS.length);
              const scale = (which === 0 ? 1.6 : 1.2) + hash01(k + i, side * 13) * (which === 0 ? 2.2 : 1.6);
              forms[which]!.push(placed(path, ss, lat, scale, yaw));
            }
          }
        }
        // spectators along the straight (the final straight's last part is the finish's own crowd)
        const end = kind === 'straight' ? Math.min(sp.to, path.length - 170) : sp.to;
        const sps = spectatorSpots(path, sp.from + 15, end - 10, 18);
        spot = { penguins: spot.penguins.concat(sps.penguins), seals: spot.seals.concat(sps.seals) };
        // one ice arch over each straight, a little past its middle
        if (sp.to - sp.from > 60) archAt.push(sp.from + (sp.to - sp.from) * 0.55);
      }
    }
    const layout = glacierLayout(path);
    // the crystal clusters where the layout puts them: a slight lean and a squash per instance on top of its
    // turn and size, so the two models never read as copies
    if (crystalsOn) {
      layout.crystals.forEach((p, i) => {
        const m = placementMatrix(p);
        m.multiply(new Matrix4().makeRotationZ((hash01(i * 3, 7) - 0.5) * 0.2));
        m.scale(new Vector3(1, 0.85 + hash01(i, 31) * 0.3, 1));
        crystals[(p.variant ?? 0) % CRYSTALS.length]!.push(m);
      });
    }
    const look = (m: Material) => iceLook(m, { key: 'glacier-formation', transmission: 0, cracks: 0.2, rim: 0.6 });
    FORMATIONS.forEach((name, i) => root.add(instancedModel(name, forms[i]!, look).group));
    // the frozen waterfall against the ice wall of the obstacle straight (left side), ~14 m tall
    const obs = spansOf(path, 'obstacles')[0];
    const iceFalls = getModel(ICE_FALLS).source === 'glb' ? layout.waterfall : [];
    const falls = iceFalls.length ? null : getModel('frozen-waterfall-lod1');
    for (const p of iceFalls) {
      const m = placementMatrix(p);
      root.add(instancedModel(ICE_FALLS, [m], fallsLook).group);
      // a little mist at its foot: soft additive puffs that breathe
      const mist = fallsMist(p.scale);
      mist.position.set(...p.pos);
      mist.rotation.y = p.rotY;
      root.add(mist);
      own.push(mist.geometry);
    }
    if (falls && obs && falls.source === 'glb') {
      const s = obs.from + (obs.to - obs.from) * 0.3;
      const box = new Box3();
      for (const p of falls.parts) { p.geometry.computeBoundingBox(); box.union(p.geometry.boundingBox!); }
      const h = box.max.y - box.min.y || 1;
      const k2 = 14 / h;
      const lat = -(halfWidthAt(s) + BERM_OUT + shoulderOf(path, 'obstacles', -1) + 1.2);
      const m = placed(path, s, lat, k2, Math.PI / 2);
      m.scale(new Vector3(1, 1, 0.45));
      root.add(instancedModel('frozen-waterfall-lod1', [m], (mat) => {
        const t = iceLook(mat, { key: 'glacier-falls', transmission: 0, cracks: 0.12, rim: 0.7 }) as MeshStandardMaterial;
        t.color.setRGB(1.25, 1.3, 1.32);
        t.emissive?.set('#5f9fbd');
        if (t.emissive) t.emissiveIntensity = 0.3;
        return t;
      }).group);
    }
    // the arches where the layout puts them (clear of the mega ramps' air); the prism arches without the model
    const archMats = hasArchModel() ? glacierLayout(path).straightArches.map((p) => placementMatrix(p)) : [];
    for (const s of hasArchModel() ? [] : archAt) {
      const a = iceArchGroup(path, s, halfWidthAt(s) + 1.3);
      root.add(a.group);
      own.push(...a.own);
    }
    const crowd = spectatorMeshes(spot);
    root.add(crowd.group);
    own.push(...crowd.own);
    mats.push(...crowd.mats);
    freezeStatic(root);
    return { root, own, mats, archMats, crystals };
  }, [path]);
  useEffect(() => () => { for (const g of built.own) g.dispose(); for (const m of built.mats) m.dispose(); }, [built]);
  return (
    <>
      <primitive object={built.root} />
      {built.archMats.length > 0 && <LodProp name={ARCH_MODEL} matrices={built.archMats} near={160} far={900} shadow={160} look={archLook} />}
      {CRYSTALS.map((name, i) => built.crystals[i]!.length > 0 && <LodProp key={name} name={name} matrices={built.crystals[i]!} near={45} far={300} shadow={20} look={crystalLook} />)}
      <KaspaBanners matrices={bannerMats} />
    </>
  );
}
