/**
 * Seal lab (dev tool): renders the rigged final seal in any pose, for
 * checking the rig, the poses, the tint and the boost face against the
 * C-sheets without playing a race.
 *   pnpm --filter @kasseal/seal-race exec vite --port <port>   then open /scripts/seal-lab.html
 * Query: ?pose=lie (or a blend, e.g. lie:0.5,boost:0.5; a trailing ~ mirrors)
 *        &az=30&el=10&dist=4 &weights=1 (bone colours) &lod=1 (far mesh)
 *        &tint=%23ff8a3d (body tint) &face=1 (boost face) &bg=snow
 * window.labView(pose, az, el, dist, [tx,ty,tz]) re-renders.
 * window.labSheet(views, cols, name) renders several views into one PNG and
 * downloads it (views: [{ pose, az, el, dist, target?, face?, tint? }]).
 * window.labEyes() reports where the painted eyes are (rest space, metres).
 * ?slide=1: the racing (slide) seal instead; its "poses" are motion presets
 * (slide, lean, boost, bump, spin, dive, train) run through slideMatrix().
 */
import {
  ACESFilmicToneMapping, CircleGeometry, Color, DirectionalLight, Float32BufferAttribute, HemisphereLight, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, PCFSoftShadowMap, PerspectiveCamera, PMREMGenerator, Scene, SRGBColorSpace, Vector3, WebGLRenderer,
} from 'three';
import type { Texture } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { createSeal, loadSealAsset } from '../src/render/seal/rig';
import { POSES, PoseMix, fitPoses } from '../src/render/seal/poses';
import type { PoseName } from '../src/render/seal/poses';
import { SLIDE_EYE, createSlideSeal, loadSlideAsset, slideMatrix, slideMotion } from '../src/render/seal/slide';
import type { SlideMotion } from '../src/render/seal/slide';
import { CatmullRomCurve3, Matrix4, TubeGeometry } from 'three';
import { MAT } from '../src/render/look/materials';

const q = new URLSearchParams(location.search);
const r = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
r.setPixelRatio(1);
r.setSize(innerWidth, innerHeight);
r.toneMapping = ACESFilmicToneMapping;
r.outputColorSpace = SRGBColorSpace;
r.shadowMap.enabled = true;
r.shadowMap.type = PCFSoftShadowMap;
document.body.appendChild(r.domElement);
const scene = new Scene();
scene.background = new Color(q.get('bg') === 'snow' ? '#eef2f7' : '#d8dce3');
scene.environment = new PMREMGenerator(r).fromScene(new RoomEnvironment(), 0.04).texture;
scene.environmentIntensity = 0.7;
const sun = new DirectionalLight('#fff4e2', 2.2);
sun.position.set(3, 6, 4);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = sun.shadow.camera.bottom = -3;
sun.shadow.camera.right = sun.shadow.camera.top = 3;
sun.shadow.radius = 4;
scene.add(sun, new HemisphereLight('#dff3ff', '#b9c4d6', 0.8));
const ground = new Mesh(new CircleGeometry(8, 64).rotateX(-Math.PI / 2), new MeshStandardMaterial({ color: '#f3f6fa', roughness: 0.9 }));
ground.receiveShadow = true;
scene.add(ground);
const cam = new PerspectiveCamera(30, innerWidth / innerHeight, 0.05, 100);

const asset = await loadSealAsset();
if (!asset) throw new Error('no seal asset');
const fitSeal = createSeal(asset);
fitPoses(fitSeal);
if (q.get('weights')) {
  const PAL = [[0.5, 0.5, 0.5], [0.2, 0.4, 1], [0.1, 0.9, 0.3], [1, 0.9, 0.1], [1, 0.3, 0.2], [1, 0.2, 0.9], [0.6, 0.2, 1], [0.1, 0.9, 0.9]];
  for (const g of [asset.hero, asset.lod]) {
    if (!g) continue;
    const si = g.getAttribute('skinIndex'), sw = g.getAttribute('skinWeight');
    const c = new Float32Array(si.count * 3);
    for (let i = 0; i < si.count; i++) for (let k = 0; k < 4; k++) {
      const j = si.getComponent(i, k), w = sw.getComponent(i, k);
      for (let ch = 0; ch < 3; ch++) c[i * 3 + ch]! += PAL[j]![ch]! * w;
    }
    g.setAttribute('color', new Float32BufferAttribute(c, 3));
  }
  asset.material = new MeshBasicMaterial({ vertexColors: true }) as never;
}
const seal = createSeal(asset);
seal.hero.castShadow = true;
scene.add(seal.group);
const SLIDE = !!q.get('slide');
const slideAsset = SLIDE ? await loadSlideAsset() : null;
const slide = slideAsset ? createSlideSeal(slideAsset) : null;
if (slide) {
  seal.group.visible = false;
  slide.hero.castShadow = true;
  slide.group.matrixAutoUpdate = false;
  scene.add(slide.group);
  if (q.get('lod')) { slide.hero.visible = false; slide.lod!.visible = true; slide.lod!.castShadow = true; }
  if (q.get('tint')) slide.setTint(q.get('tint')!);
}
/** Motion presets for the slide seal (a still frame of each racing state). */
const SLIDE_PRESETS: Record<string, Partial<SlideMotion>> = {
  slide: { speed: 0.8 },
  lean: { speed: 0.8, bank: 0.22 },
  boost: { speed: 1, boost: 1 },
  bump: { speed: 0.6, squash: 1 },
  spin: { speed: 0.5, spin: 2.4, spinW: 1 },
  dive: { speed: 0.6, dive: 0.6 },
  train: { speed: 0.8, train: 1 },
};
const motion = slideMotion();
const mtx = new Matrix4();
// Seal Train preview: a second slide seal ahead with a sagging teal tow rope (the game builds its rope the same way)
const leader = slideAsset ? createSlideSeal(slideAsset) : null;
let rope: Mesh | null = null;
if (leader) {
  leader.group.position.set(0, 0, 2.3);
  leader.group.visible = false;
  scene.add(leader.group);
  const a = new Vector3(0, 0.3, 0.8), b = new Vector3(0, 0.33, 2.3 - 0.8);
  const pts = Array.from({ length: 11 }, (_, i) => { const u = i / 10; return a.clone().lerp(b, u).add(new Vector3(0, -0.14 * 4 * u * (1 - u), 0)); });
  rope = new Mesh(new TubeGeometry(new CatmullRomCurve3(pts), 24, 0.028, 6), MAT.glowTeal);
  rope.visible = false;
  scene.add(rope);
}
const useLod = !!q.get('lod');
if (useLod) { seal.hero.visible = false; seal.lod!.visible = true; seal.lod!.castShadow = true; }
if (q.get('tint')) seal.setTint(q.get('tint')!);
const mix = new PoseMix();

function setPose(spec: string, face?: number) {
  if (slide) {
    Object.assign(motion, slideMotion(), { t: 0.3 }, SLIDE_PRESETS[spec] ?? {});
    slide.group.matrix.copy(slideMatrix(motion, mtx, slide.flap));
    slide.group.matrixWorldNeedsUpdate = true;
    slide.setFace(face ?? (q.get('face') ? +q.get('face')! : spec === 'boost' ? 1 : 0));
    if (leader && rope) { leader.group.visible = rope.visible = spec === 'train'; }
    return;
  }
  mix.reset();
  for (const part of spec === 'rest' ? [] : spec.split(',')) {
    const [name, w] = part.split(':');
    const mirror = name!.endsWith('~');
    mix.add(POSES[name!.replace('~', '') as PoseName], w ? +w : 1, mirror);
  }
  mix.apply(seal.bones);
  seal.setFace(face ?? (q.get('face') ? +q.get('face')! : mix.faceAmount()));
}

function view(pose: string, az = 30, el = 10, dist = 4, tgt?: [number, number, number], face?: number) {
  setPose(pose, face);
  seal.group.updateMatrixWorld(true);
  const t = tgt ? new Vector3(...tgt) : new Vector3(0, 0.45, 0);
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  cam.position.set(t.x + dist * Math.sin(a) * Math.cos(e), t.y + dist * Math.sin(e), t.z + dist * Math.cos(a) * Math.cos(e));
  cam.lookAt(t);
  r.render(scene, cam);
}

interface SheetView { pose: string; az?: number; el?: number; dist?: number; target?: [number, number, number]; face?: number; tint?: string | null }
const anySeal = () => slide ?? seal;
/** Renders views into one grid image and downloads it as <name>.png. */
function sheet(views: SheetView[], cols = 3, name = 'seal-lab', w = 640, h = 360) {
  r.setSize(w, h);
  cam.aspect = w / h;
  cam.updateProjectionMatrix();
  const rows = Math.ceil(views.length / cols);
  const c = document.createElement('canvas');
  c.width = w * cols;
  c.height = h * rows;
  const g = c.getContext('2d')!;
  views.forEach((v, i) => {
    if (v.tint !== undefined) anySeal().setTint(v.tint);
    view(v.pose, v.az ?? 30, v.el ?? 10, v.dist ?? 4, v.target, v.face);
    g.drawImage(r.domElement, (i % cols) * w, Math.floor(i / cols) * h);
  });
  const a = document.createElement('a');
  a.href = c.toDataURL('image/png');
  a.download = `${name}.png`;
  a.click();
  r.setSize(innerWidth, innerHeight);
  cam.aspect = innerWidth / innerHeight;
  cam.updateProjectionMatrix();
  return `${c.width}x${c.height}`;
}

/** Dark painted pixels on the front of the head, per side: centre and extent (rest space, metres). */
function eyes() {
  const map = ((slide ? slideAsset!.material : asset!.material).map as Texture | null)?.image as ImageBitmap | HTMLImageElement | undefined;
  if (!map) return 'no map';
  const cv = document.createElement('canvas');
  cv.width = map.width; cv.height = map.height;
  const g = cv.getContext('2d')!;
  g.drawImage(map, 0, 0);
  const px = g.getImageData(0, 0, cv.width, cv.height).data;
  const geo = slide ? slideAsset!.hero : asset!.hero;
  const pos = geo.getAttribute('position'), uv = geo.getAttribute('uv');
  const rest = geo.getAttribute('aSealRest');
  const out: Record<string, number[]> = {};
  for (const side of [1, -1]) {
    let n = 0, sx = 0, sy = 0, sz = 0, x0 = 9, x1 = -9, y0 = 9, y1 = -9;
    for (let i = 0; i < pos.count; i++) {
      const x = rest.getX(i), y = rest.getY(i), z = rest.getZ(i);
      if ((slide ? y < 0.35 || z < 0.4 : y < 0.85 || z < 0.1) || Math.sign(x) !== side) continue;
      const u = Math.min(cv.width - 1, Math.floor(uv.getX(i) * cv.width));
      const v = Math.min(cv.height - 1, Math.floor(uv.getY(i) * cv.height));
      const o = (v * cv.width + u) * 4;
      const l = (px[o]! * 0.3 + px[o + 1]! * 0.59 + px[o + 2]! * 0.11) / 255;
      if (l > 0.3) continue;
      n++; sx += x; sy += y; sz += z;
      x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    }
    out[side > 0 ? 'left' : 'right'] = [n, sx / n, sy / n, sz / n, x0, x1, y0, y1].map((v) => +v.toFixed(4));
  }
  return JSON.stringify(out);
}

Object.assign(window as unknown as Record<string, unknown>, { labView: view, labSheet: sheet, labEyes: eyes, labSeal: seal, labSlide: slide, labPoses: POSES, labSlideEye: SLIDE_EYE });
view(q.get('pose') ?? 'lie', +(q.get('az') ?? 30), +(q.get('el') ?? 10), +(q.get('dist') ?? 4));
(window as unknown as Record<string, unknown>).labReady = true;
