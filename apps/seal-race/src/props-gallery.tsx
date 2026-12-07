/**
 * Props gallery (dev review page, props.html): every procedural prop on a
 * turntable in soft daylight, labelled by model name and track. One WebGL canvas; each card's scene is drawn
 * into its own scissor rectangle.
 *   ?only=name1,name2  show just those props (&big=1: larger cards)
 *   ?still=1           freeze the turntables at a 3/4 angle (for screenshots)
 *   ?scene=alive       the living-props diorama (props-alive.tsx; &track=ice-canyon, &cam=x,y,z)
 */
import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import {
  ACESFilmicToneMapping, Box3, BufferGeometry, CanvasTexture, Float32BufferAttribute, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, PerspectiveCamera,
  PlaneGeometry, PMREMGenerator, Quaternion, SRGBColorSpace, Scene, Sprite, Vector3, InstancedMesh,
} from 'three';
import type { Object3D } from 'three';
import type { Material, Texture, WebGLRenderer } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MAT, tickLook } from './render/look/materials';
import { PROP_BUILDERS, PROP_INFO, archGlbParts, crowdSlots, trackArchParts } from './render/props';
import { goldFrom } from './render/props/FishItems';
import { logGlbParts, logGlbScale } from './render/props/logGlb';
import { PLACEHOLDERS } from './render/models/placeholders';
import { getModel, loadEveryModel } from './render/models/ModelLibrary';
import type { PropInfo, PropPart } from './render/props';
import { tris } from './render/props/geo';
import { AliveScene } from './props-alive';
import { CanyonScene } from './props-canyon';
import { rng, rockGroup, snowyRockParts } from './render/props/RockScatter';
import { POD_SCALE, startPodParts } from './render/props/StartPods';
import { IGLOO_SCALE, iglooParts } from './render/props/Igloos';
import { ICE_BLOCK_SIZE, SNOWBALL_SIZE, obstacleParts } from './render/props/ObstacleItems';
import { assetUrl, gltfLoader } from './render/assets';

const params = new URLSearchParams(location.search);
const ONLY = params.get('only')?.split(',').filter(Boolean) ?? null;
const STILL = params.get('still') === '1';

let envTex: Texture | null = null;
function envFor(gl: WebGLRenderer): Texture {
  if (!envTex) {
    const pm = new PMREMGenerator(gl);
    envTex = pm.fromScene(new RoomEnvironment(), 0.04).texture;
  }
  return envTex;
}

const shadowTex = (() => {
  const c = document.createElement('canvas');
  c.width = c.height = 128;
  const g = c.getContext('2d')!;
  const gr = g.createRadialGradient(64, 64, 4, 64, 64, 62);
  gr.addColorStop(0, 'rgba(60,80,110,0.42)');
  gr.addColorStop(0.55, 'rgba(60,80,110,0.16)');
  gr.addColorStop(1, 'rgba(60,80,110,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 128, 128);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
})();

interface Built { name: string; parts: PropPart[]; tris: number; box: Box3; info: PropInfo; extra?: Object3D[] }

function built(name: string, parts: PropPart[], info: PropInfo, extra?: Object3D[]): Built {
  const box = new Box3();
  for (const p of parts) { p.geometry.computeBoundingBox(); box.union(p.geometry.boundingBox!); }
  if (info.scale) { box.min.multiply(new Vector3(...info.scale)); box.max.multiply(new Vector3(...info.scale)); }
  const b: Built = { name, parts, tris: parts.reduce((a, p) => a + tris(p.geometry), 0), box, info };
  if (extra) b.extra = extra;
  return b;
}

/** The stand-in seal beside a prop, for scale (nose toward +Z, 2.4 m in front). */
function sealStandIn(): Object3D[] {
  const g = new Group();
  for (const p of PLACEHOLDERS.seal!()) g.add(new Mesh(p.geometry, p.material));
  g.position.set(0.9, 0, 1.6);
  return [g];
}

/** The stand-in seal at a given spot, nose toward +Z. */
function sealStandInAt(x: number, y: number, z: number): Object3D[] {
  const g = new Group();
  for (const p of PLACEHOLDERS.seal!()) g.add(new Mesh(p.geometry, p.material));
  g.position.set(x, y, z);
  return [g];
}

/** Gallery-only composites: a stand full of cheering seals, the fish GLB in both materials. */
async function buildExtras(): Promise<Built[]> {
  const out: Built[] = [];
  const want = (n: string) => !ONLY || ONLY.includes(n);
  if (want('grandstand+crowd')) {
    const seats = crowdSlots();
    const crowd = PROP_BUILDERS['crowd-seal']!().map((p) => {
      const m = new InstancedMesh(p.geometry, p.material, seats.length);
      seats.forEach((mx, i) => m.setMatrixAt(i, mx));
      return m;
    });
    const b = built('grandstand+crowd', PROP_BUILDERS.grandstand!(), { group: 'Glacier Run', scene: 'finish', yaw: 0.35 }, crowd);
    b.tris += tris(crowd[0]!.geometry) * seats.length;
    out.push(b);
  }
  if (want('arch (GLB)') || want('arch (GLB) front')) {
    await loadEveryModel();
    const arch = getModel('start-finish-arch');
    {
      const pa = arch.parts[0]!.geometry.getAttribute('position');
      const f: number[] = [];
      for (let i = 0; i < pa.count; i++) f.push(pa.getX(i), pa.getY(i), pa.getZ(i));
      (window as unknown as { __archPos?: unknown }).__archPos = f;
    }
    if (arch.source === 'glb') {
      const parts = archGlbParts(arch.parts);
      if (want('arch (GLB)')) out.push(built('arch (GLB)', parts, { group: 'Glacier Run', scene: 'finish', yaw: -0.45 }));
      if (want('arch (GLB) front')) out.push(built('arch (GLB) front', parts, { group: 'Glacier Run', scene: 'finish', yaw: 0, front: true }));
    }
  }
  if (want('track arch finish') || want('track arch start')) {
    await loadEveryModel();
    const arch = getModel('start-finish-arch');
    const glb = arch.source === 'glb' ? arch.parts : null;
    const lg = getModel('kaspa-logo-glacier'), lm = getModel('kaspa-logo-mint');
    if (want('track arch finish')) out.push(built('track arch finish', trackArchParts({ track: 'glacier-run', kind: 'finish', clearHalf: 7.8 }, glb, lg.source === 'glb' ? lg.parts : null), { group: 'Glacier Run', scene: 'finish', yaw: 0, front: true }, sealStandIn()));
    if (want('track arch start')) out.push(built('track arch start', trackArchParts({ track: 'ice-canyon', kind: 'start', clearHalf: 10.9 }, glb, lm.source === 'glb' ? lm.parts : null), { group: 'Ice Canyon', scene: 'chasm', yaw: -0.6 }));
  }
  if (want('snowy-rock (GLB)') || want('snowy-rock lod1') || want('rock pile') || want('start-pod (GLB)') || want('start-pod raw')) {
    await loadEveryModel();
    const { near, far } = snowyRockParts();
    if (want('snowy-rock (GLB)')) out.push(built('snowy-rock (GLB)', near, { group: 'Glacier Run', yaw: -0.5 }));
    if (want('snowy-rock lod1')) out.push(built('snowy-rock lod1', far, { group: 'Glacier Run', yaw: -0.5 }));
    if (want('rock pile')) {
      const mats = rockGroup(new Vector3(), new Quaternion(), 1.6, true, rng(5));
      const pile = near.map((p) => { const m = new InstancedMesh(p.geometry, p.material, mats.length); mats.forEach((x, i) => m.setMatrixAt(i, x)); return m; });
      const b = built('rock pile', [{ geometry: new PlaneGeometry(4, 4).rotateX(-Math.PI / 2), material: MAT.snow }], { group: 'Glacier Run', yaw: -0.5 }, pile);
      out.push(b);
    }
    const pod = getModel('start-pod');
    if (pod.source === 'glb') {
      if (want('start-pod raw')) out.push(built('start-pod raw', pod.parts, { group: 'Glacier Run', yaw: -0.6 }));
      if (want('start-pod (GLB)')) out.push(built('start-pod (GLB)', startPodParts(), { group: 'Glacier Run', yaw: -0.6, scale: [POD_SCALE, POD_SCALE, POD_SCALE] }, sealStandInAt(0, 0.05, 0)));
    }
  }
  for (const nm of ['gold-trophy', 'ice-crystal-spikes', 'icicle-cluster', 'tunnel-entrance-glacier', 'tunnel-entrance-canyon', 'kaspa-logo-glacier', 'kaspa-logo-mint', 'kaspa-logo-official', 'snowball', 'ice-block'] as const) {
    if (!want(`${nm} raw`)) continue;
    await loadEveryModel();
    const md = getModel(nm);
    if (md.source === 'glb') out.push(built(`${nm} raw`, md.parts, { group: nm === 'gold-trophy' ? 'Glacier Run' : 'Ice Canyon', scene: nm === 'gold-trophy' ? 'trophy shot' : 'icicle chamber', yaw: 0, front: true }));
  }
  if (want('snowball (GLB)') || want('ice-block (GLB)')) {
    await loadEveryModel();
    if (want('snowball (GLB)')) out.push(built('snowball (GLB)', obstacleParts('snowball'), { group: 'Glacier Run', yaw: -0.5, scale: [SNOWBALL_SIZE, SNOWBALL_SIZE, SNOWBALL_SIZE] }));
    if (want('ice-block (GLB)')) out.push(built('ice-block (GLB)', obstacleParts('ice-block'), { group: 'Glacier Run', yaw: -0.5, scale: [ICE_BLOCK_SIZE, ICE_BLOCK_SIZE, ICE_BLOCK_SIZE] }, sealStandInAt(1.3, 0.05, 0.8)));
  }
  // LOD check: the full model (left) next to its far LOD (right), same material
  for (const [nm, nearFn] of [
    ['fish', () => getModel('fish').parts.map((p) => ({ ...p, material: goldFrom(p.material) }))],
    ['snowball', () => obstacleParts('snowball')],
    ['ice-block', () => obstacleParts('ice-block')],
    ['icicle-cluster', () => getModel('icicle-cluster').parts],
    ['ice-crystal-spikes', () => getModel('ice-crystal-spikes').parts],
    ['start-pod', () => startPodParts()],
    ['snowy-rock', () => snowyRockParts().near],
  ] as const) {
    const old = want(`lodold ${nm}`);
    if (!want(`lod ${nm}`) && !old) continue;
    await loadEveryModel();
    const near = (nearFn as () => PropPart[])();
    const far = getModel(`${nm}-lod1`);
    const lod = far.source === 'glb' ? far.parts.map((p, i) => ({ geometry: p.geometry, material: (near[i] ?? near[0]!).material })) : near;
    const box = new Box3();
    for (const p of near) { p.geometry.computeBoundingBox(); box.union(p.geometry.boundingBox!); }
    const w = (box.max.x - box.min.x) * 0.65;
    const left = near.map((p) => ({ ...p, geometry: p.geometry.clone().translate(-w, 0, 0) }));
    // lodold: the LOD as the first performance pass shipped it (its UVs had been pruned: untextured)
    const right = lod.map((p) => { const g = p.geometry.clone().translate(w, 0, 0); if (old) g.deleteAttribute('uv'); return { ...p, geometry: g }; });
    out.push(built(`${old ? 'lodold' : 'lod'} ${nm}`, [...left, ...right], { group: 'Glacier Run', scene: old ? 'full | old LOD' : 'full | LOD', yaw: 0, front: true }));
  }
  if (want('igloo raw') || want('igloo (GLB)')) {
    await loadEveryModel();
    const ig = getModel('igloo');
    if (ig.source === 'glb') {
      if (want('igloo raw')) out.push(built('igloo raw', ig.parts, { group: 'Glacier Run', scene: 'start', yaw: 0, front: true }));
      if (want('igloo (GLB)')) out.push(built('igloo (GLB)', iglooParts(), { group: 'Glacier Run', scene: 'start', yaw: -0.5, scale: [IGLOO_SCALE, IGLOO_SCALE, IGLOO_SCALE] }));
    }
  }
  if (want('log (GLB)') || want('log (GLB) + seal')) {
    await loadEveryModel();
    const lg = getModel('log');
    if (lg.source === 'glb') {
      const sc = logGlbScale(2);
      out.push(built('log (GLB)', logGlbParts(lg.parts), { group: 'Glacier Run', scale: [sc.x, sc.y, sc.z], yaw: -0.5 }));
      out.push(built('log (GLB) + seal', logGlbParts(lg.parts), { group: 'Glacier Run', scene: 'ice walls', scale: [sc.x, sc.y, sc.z], yaw: -0.5 },
        sealStandIn()));
    }
  }
  if (want('fish old vs new')) {
    // before / after: the previous fish (temporary file public/models/fish-old.glb) left, the new hero right
    await loadEveryModel();
    const loader = gltfLoader();
    const og = await loader.loadAsync(assetUrl('models/fish-old.glb')).catch(() => null);
    const parts: PropPart[] = [];
    if (og) {
      og.scene.updateMatrixWorld(true);
      og.scene.traverse((o) => {
        const me = o as Mesh;
        if (!me.isMesh) return;
        // float copy first: the file's positions are quantised int16 and would wrap when moved
        const src = me.geometry;
        const fg = new BufferGeometry();
        for (const [k, a] of Object.entries(src.attributes)) {
          const arr = new Float32Array(a.count * a.itemSize);
          for (let i = 0; i < a.count; i++) for (let j = 0; j < a.itemSize; j++) arr[i * a.itemSize + j] = a.getComponent(i, j);
          fg.setAttribute(k, new Float32BufferAttribute(arr, a.itemSize));
        }
        if (src.index) fg.setIndex(src.index);
        parts.push({ geometry: fg.applyMatrix4(me.matrixWorld).rotateY(Math.PI / 2).translate(-0.6, 0, 0), material: goldFrom(me.material as Material) });
      });
    }
    for (const p of getModel('fish').parts) parts.push({ geometry: p.geometry.clone().rotateY(Math.PI / 2).translate(0.6, 0, 0), material: goldFrom(p.material) });
    out.push(built('fish old vs new', parts, { group: 'Glacier Run', scene: 'old | new', yaw: 0, front: true }));
  }
  if (want('fish (GLB)') || want('teal-fish (GLB)')) {
    await loadEveryModel();
    const fish = getModel('fish');
    if (fish.source === 'glb') {
      out.push(built('fish (GLB)', fish.parts.map((p) => ({ geometry: p.geometry, material: goldFrom(p.material) })), { group: 'Glacier Run', scene: 'fish river', yaw: -1.2 }));
      const halo = new Sprite(MAT.fishHaloTeal); halo.scale.set(1.6, 1.6, 1); halo.renderOrder = 3;
      out.push(built('teal-fish (GLB)', fish.parts.map((p) => ({ geometry: p.geometry, material: MAT.fishTeal })), { group: 'Glacier Run', scene: 'fish river', yaw: -1.2 }, [halo]));
    }
  }
  // new set pieces (not in the ModelLibrary yet, not placed): `<name> (HQ)` the hero, `lod <name>` the hero beside its far LOD
  for (const [nm, group, scene] of [
    ['glacier-cliff-a', 'Glacier Run', 'cliff A'], ['glacier-cliff-b', 'Glacier Run', 'cliff B'], ['glacier-cliff-c', 'Glacier Run', 'cliff C'],
    ['frozen-waterfall', 'Ice Canyon', 'waterfall'], ['canyon-ice-pillar', 'Ice Canyon', 'canyon walls'], ['canyon-ice-wall-segment', 'Ice Canyon', 'canyon walls'], ['rock-cliff-segment', 'Glacier Run', 'edge kit'], ['snow-grandstand', 'Glacier Run', 'finish'], ['glacier-tunnel-portal', 'Glacier Run', 'ice tunnel'], ['fence-post', 'Glacier Run', 'edge'], ['snow-bank-curb', 'Glacier Run', 'edge kit'], ['pine-tree', 'Glacier Run', 'start'], ['fish', 'Glacier Run', 'fish river'], ['ice-chunk-boulder', 'Ice Canyon', 'icicle chamber'], ['snowball', 'Glacier Run', 'ice walls'], ['ice-block', 'Glacier Run', 'ice walls'], ['snowy-rock', 'Glacier Run', 'start'], ['ice-crystal-spikes', 'Ice Canyon', 'icicle chamber'], ['icicle-cluster', 'Ice Canyon', 'canyon walls'],
  ] as const) {
    const lodCard = want(`lod ${nm}`);
    if (!want(`${nm} (HQ)`) && !lodCard) continue;
    const hero = await loadRawGlb(nm);
    if (!hero.length) continue;
    if (!lodCard) { out.push(built(`${nm} (HQ)`, hero, { group, scene, yaw: -0.5 })); continue; }
    const far = await loadRawGlb(`${nm}-lod1`);
    const lodParts = far.map((p, i) => ({ geometry: p.geometry, material: (hero[i] ?? hero[0]!).material }));
    const w = 0.65;
    out.push(built(`lod ${nm}`, [...hero.map((p) => ({ ...p, geometry: p.geometry.clone().translate(-w, 0, 0) })), ...lodParts.map((p) => ({ ...p, geometry: p.geometry.clone().translate(w, 0, 0) }))], { group, scene: 'full | LOD', yaw: 0, front: true }));
  }
  if (want('tile canyon-ice-wall-segment')) {
    // three segments end to end at 1 unit spacing (the seam check)
    const seg = await loadRawGlb('canyon-ice-wall-segment');
    const row = [-1, 0, 1].flatMap((k) => seg.map((p) => ({ ...p, geometry: p.geometry.clone().translate(k, 0, 0) })));
    if (seg.length) out.push(built('tile canyon-ice-wall-segment', row, { group: 'Ice Canyon', scene: '3 x 1 unit', yaw: 0, front: true }));
  }
  return out;
}

/** A GLB from public/models as float parts in model space (node transforms baked); empty if missing. */
async function loadRawGlb(name: string): Promise<PropPart[]> {
  const loader = gltfLoader();
  const gltf = await loader.loadAsync(assetUrl(`models/${name}.glb`)).catch(() => null);
  if (!gltf) return [];
  gltf.scene.updateMatrixWorld(true);
  const parts: PropPart[] = [];
  gltf.scene.traverse((o) => {
    const me = o as Mesh;
    if (!me.isMesh) return;
    // float copy first: quantised int16 positions would wrap when moved
    const g = new BufferGeometry();
    for (const [k, a] of Object.entries(me.geometry.attributes)) {
      const arr = new Float32Array(a.count * a.itemSize);
      for (let i = 0; i < a.count; i++) for (let j = 0; j < a.itemSize; j++) arr[i * a.itemSize + j] = a.getComponent(i, j);
      g.setAttribute(k, new Float32BufferAttribute(arr, a.itemSize));
    }
    if (me.geometry.index) g.setIndex(me.geometry.index);
    parts.push({ geometry: g.applyMatrix4(me.matrixWorld), material: me.material as Material });
  });
  return parts;
}

function buildGallery(): Built[] {
  const names = ONLY ?? Object.keys(PROP_INFO);
  return names.filter((n) => PROP_BUILDERS[n]).map((name) => {
    const parts = PROP_BUILDERS[name]!();
    const info = PROP_INFO[name] ?? { group: 'Glacier Run' };
    const box = new Box3();
    for (const p of parts) { p.geometry.computeBoundingBox(); box.union(p.geometry.boundingBox!); }
    if (info.scale) box.min.multiply(new Vector3(...info.scale)), box.max.multiply(new Vector3(...info.scale));
    return { name, parts, tris: parts.reduce((a, p) => a + tris(p.geometry), 0), box, info };
  });
}

interface Slot { el: HTMLDivElement; scene: Scene; camera: PerspectiveCamera; spin: Group; yaw?: number | undefined }
const slots = new Map<string, Slot>();

function makeSlot(b: Built, el: HTMLDivElement): Slot {
  const scene = new Scene();
  const spin = new Group();
  const obj = new Group();
  for (const p of b.parts) obj.add(new Mesh(p.geometry, p.material));
  if (b.info.scale) obj.scale.set(...b.info.scale);
  spin.add(obj);
  for (const e of b.extra ?? []) spin.add(e);
  const size = b.box.getSize(new Vector3());
  if (b.box.min.y > -0.2) {
    const sh = new Mesh(new PlaneGeometry(1, 1).rotateX(-Math.PI / 2), new MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
    const r = Math.max(size.x, size.z) * 1.25;
    sh.scale.set(r, 1, r);
    sh.position.y = Math.max(0.002, b.box.min.y + 0.002);
    spin.add(sh);
  }
  scene.add(spin);
  scene.add(new HemisphereLight('#f4f8ff', '#b8c6dc', 1.1));
  const sun = new DirectionalLight('#fff3e2', 2.2); sun.position.set(4, 7, 5); scene.add(sun);
  const fill = new DirectionalLight('#cfe6ff', 0.7); fill.position.set(-5, 3, -4); scene.add(fill);
  const c = b.box.getCenter(new Vector3());
  const rad = b.box.getSize(new Vector3()).length() / 2;
  const d = (b.info.dist ?? rad * 3.1);
  const lift = b.info.lift ?? 0;
  const camera = new PerspectiveCamera(32, 1, 0.05, 500);
  if (b.info.front) camera.position.set(0, c.y + d * 0.05, d * 0.9);
  else camera.position.set(d * 0.62, c.y + d * 0.34 + lift * 0.2, d * 0.82);
  camera.lookAt(0, c.y + lift * 0.1, 0);
  return { el, scene, camera, spin, yaw: b.info.yaw };
}

/** Draws every card's scene into its own rectangle of the one canvas. */
function MultiView() {
  const gl = useThree((s) => s.gl);
  useFrame((st, dt) => {
    tickLook(STILL ? 0.016 : dt);
    const env = params.get('noenv') ? null : envFor(gl);
    const cr = gl.domElement.getBoundingClientRect();
    gl.setScissorTest(false);
    gl.setClearColor(0x000000, 0);
    gl.clear();
    gl.setScissorTest(true);
    const t = st.clock.elapsedTime;
    for (const s of slots.values()) {
      const r = s.el.getBoundingClientRect();
      if (r.bottom < cr.top || r.top > cr.bottom || r.width < 2) continue;
      const left = r.left - cr.left, bottom = cr.bottom - r.bottom;
      gl.setViewport(left, bottom, r.width, r.height);
      gl.setScissor(left, bottom, r.width, r.height);
      s.camera.aspect = r.width / r.height;
      s.camera.updateProjectionMatrix();
      s.scene.environment = env;
      s.scene.environmentIntensity = 0.55;
      s.spin.rotation.y = (s.yaw ?? -0.6) + (STILL ? 0 : t * 0.35);
      gl.render(s.scene, s.camera);
    }
    gl.setScissorTest(false);
    (window as unknown as { __propsGl?: unknown }).__propsGl = { ...gl.info.render };
  }, 1);
  return null;
}

function Card({ b }: { b: Built }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!ref.current) return;
    slots.set(b.name, makeSlot(b, ref.current));
    return () => { slots.delete(b.name); };
  }, [b]);
  return (
    <div className="card">
      <div className="title"><b>{b.name}</b><span>{b.tris.toLocaleString()} tris · {b.parts.length} part{b.parts.length > 1 ? 's' : ''}</span></div>
      <div className="row">
        <div className="view" ref={ref} />
        <div className="ref none"><em>{b.info.scene ?? ''}</em><span>{b.info.group}</span></div>
      </div>
    </div>
  );
}

function Gallery() {
  const base = useMemo(buildGallery, []);
  const [extras, setExtras] = useState<Built[]>([]);
  useEffect(() => { void buildExtras().then(setExtras); }, []);
  const all = useMemo(() => [...base, ...extras], [base, extras]);
  const root = useRef<HTMLDivElement>(null!);
  useEffect(() => {
    const t = setTimeout(() => { (window as unknown as { __propsReady?: boolean }).__propsReady = true; }, 4000);
    return () => clearTimeout(t);
  }, []);
  const groups = ['Glacier Run', 'Ice Canyon'] as const;
  return (
    <div ref={root} className={params.get('big') ? 'only' : ''}>
      <h1>Seal Race props <small>procedural, model space +Y up / +Z travel</small></h1>
      {groups.map((g) => {
        const list = all.filter((b) => b.info.group === g);
        if (!list.length) return null;
        return (
          <section key={g}>
            <h2>{g}</h2>
            <div className="grid">{list.map((b) => <Card key={b.name} b={b} />)}</div>
          </section>
        );
      })}
      <Canvas
        className="gl"
        eventSource={root}
        gl={{ antialias: true, alpha: true, toneMapping: ACESFilmicToneMapping, preserveDrawingBuffer: true }}
        style={{ position: 'fixed', inset: 0, pointerEvents: 'none' }}
        dpr={Math.min(2, window.devicePixelRatio)}
      >
        <MultiView />
      </Canvas>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode>{params.get('scene') === 'alive' ? <AliveScene /> : ['canyon', 'trophy', 'tunnel', 'obstacles'].includes(params.get('scene') ?? '') ? <CanyonScene mode={params.get('scene') as 'canyon' | 'trophy' | 'tunnel' | 'obstacles'} /> : <Gallery />}</StrictMode>);
