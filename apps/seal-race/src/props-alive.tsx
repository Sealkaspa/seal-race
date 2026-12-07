/**
 * props.html?scene=alive (&track=ice-canyon): a small finish-area diorama
 * with every living prop running together, to review them without the race:
 * the stretched GLB arch with the track's logo plaque, two grandstands of
 * cheering crowd seals, swaying pines dropping snow puffs, waving bunting,
 * the snowy log across two lanes and gold / teal fish. &cam=x,y,z&look=x,y,z
 * move the camera. &set=start adds the 16-pod start grid (GO after &go=7 s).
 */
import { useEffect, useMemo, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import {
  ACESFilmicToneMapping, Color, Fog, Group, InstancedMesh, Matrix4, Mesh, PlaneGeometry, PMREMGenerator, Quaternion, Sprite, Vector3,
} from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { MAT, tickLook } from './render/look/materials';
import { BUNTING_TOP_Y, PROP_BUILDERS, PineSnowPuffs, buildBuntingSpan, crowdSlots, logoModelFor, trackArchParts } from './render/props';
import { goldFrom } from './render/props/FishItems';
import { logGlbParts, logGlbScale } from './render/props/logGlb';
import { getModel, loadEveryModel } from './render/models/ModelLibrary';
import { PLACEHOLDERS } from './render/models/placeholders';
import { RockScatter, rng } from './render/props/RockScatter';
import { PineForest, pineMatrices } from './render/props/PineForest';
import { IGLOO_SCALE, Igloos } from './render/props/Igloos';
import type { RockSpot } from './render/props/RockScatter';
import { StartPods } from './render/props/StartPods';
import type { PropPart } from './render/props';

const params = new URLSearchParams(location.search);
const TRACK = params.get('track') ?? 'glacier-run';
const CAM = (params.get('cam') ?? '0,3.2,26').split(',').map(Number) as [number, number, number];
const SET = params.get('set') ?? 'finish';
const SWITCH = Number(params.get('switch') ?? '80');
/** Seconds after load when GO fires in the start set (-1 = never). */
const GO_AT = Number(params.get('go') ?? '7');
const LOOK = (params.get('look') ?? '0,5,0').split(',').map(Number) as [number, number, number];

function inst(parts: PropPart[], mats: Matrix4[], colors?: Color[]): Group {
  const g = new Group();
  for (const p of parts) {
    const m = new InstancedMesh(p.geometry, p.material, mats.length);
    mats.forEach((x, i) => { m.setMatrixAt(i, x); if (colors) m.setColorAt(i, colors[i]!); });
    m.castShadow = true;
    m.frustumCulled = false;
    g.add(m);
  }
  return g;
}

const hash = (i: number, k: number) => { const x = Math.sin(i * 127.1 + k * 311.7) * 43758.5453; return x - Math.floor(x); };

function Diorama() {
  const { gl, scene } = useThree();
  useEffect(() => {
    scene.environment = new PMREMGenerator(gl).fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.5;
    scene.background = new Color('#dfe8f3');
    scene.fog = new Fog('#e4ebf4', 60, 220);
  }, [gl, scene]);
  useFrame((_, dt) => tickLook(dt));

  const built = useMemo(() => {
    const root = new Group();
    const arch = getModel('start-finish-arch');
    const logo = getModel(logoModelFor(TRACK));
    for (const p of trackArchParts({ track: TRACK, kind: 'finish', clearHalf: 7.8 }, arch.source === 'glb' ? arch.parts : null, logo.source === 'glb' ? logo.parts : null)) {
      const m = new Mesh(p.geometry, p.material); m.castShadow = true; root.add(m);
    }
    // grandstands on both shoulders, facing the road
    const stands: Matrix4[] = [], seats: Matrix4[] = [];
    const slots = crowdSlots();
    for (const side of [-1, 1]) for (const z of [4, 17]) {
      const m = new Matrix4().compose(new Vector3(side * 13.5, 0, z), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), -side * Math.PI / 2), new Vector3(1, 1, 1));
      stands.push(m);
      for (const s of slots) seats.push(m.clone().multiply(s));
    }
    const shades = ['#5fcfc0', '#7fd9cc', '#4fb8b0', '#9fe3d6', '#e8dcc4', '#6cc8d0'].map((h) => new Color(h));
    root.add(inst(PROP_BUILDERS.grandstand!(), stands), inst(PROP_BUILDERS['crowd-seal']!(), seats, seats.map((_, i) => shades[Math.floor(hash(i, 13) * shades.length)]!)));
    // pines behind the stands and the arch
    const pines: Matrix4[] = [];
    for (let i = 0; pines.length < 46; i++) {
      const x = (hash(i, 1) - 0.5) * 90, z = -6 - hash(i, 2) * 60;
      if (Math.abs(x) < 10 && z > -25) continue;
      const s = 0.9 + hash(i, 3) * 0.9;
      pines.push(new Matrix4().compose(new Vector3(x, 0, z), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), hash(i, 4) * 6), new Vector3(s, s, s)));
    }
    for (const side of [-1, 1]) for (let k = 0; k < 4; k++) {
      const s = 1.1 + hash(k, side + 9) * 0.5;
      pines.push(new Matrix4().compose(new Vector3(side * (20 + k * 2.5), 0, 6 + k * 5), new Quaternion(), new Vector3(s, s, s)));
    }
    // and a far forest out to ~260 m for the impostors (seeded)
    const r = rng(41);
    const farPos: Vector3[] = [];
    while (farPos.length < 420) {
      const a = r() * Math.PI * 2, d = 70 + r() * 190;
      const p = new Vector3(Math.cos(a) * d, 0, Math.sin(a) * d - 20);
      if (Math.abs(p.x) < 25 && p.z > -10) continue;
      farPos.push(p);
    }
    pines.push(...pineMatrices(farPos, 41));
    // bunting poles along both edges with waving flags
    const poles: Matrix4[] = [];
    for (const side of [-1, 1]) {
      const tops: Vector3[] = [];
      for (let z = 2; z <= 30; z += 5) { poles.push(new Matrix4().makeTranslation(side * 9.2, 0, z)); tops.push(new Vector3(side * 9.2, BUNTING_TOP_Y, z)); }
      for (let i = 0; i < tops.length - 1; i++) for (const p of buildBuntingSpan(tops[i]!, tops[i + 1]!, { seed: i })) root.add(new Mesh(p.geometry, p.material));
    }
    root.add(inst(PROP_BUILDERS['bunting-pole']!(), poles));
    // the log across lanes 2-3 and some fish
    const lg = getModel('log');
    const sc = logGlbScale(2);
    const logParts = lg.source === 'glb' ? logGlbParts(lg.parts) : lg.parts;
    root.add(inst(logParts, [new Matrix4().compose(new Vector3(-0.85, 0, 12), new Quaternion(), lg.source === 'glb' ? sc : new Vector3(1, 1, 1))]));
    const fish = getModel('fish');
    const gold = fish.parts.map((p) => ({ ...p, material: goldFrom(p.material) }));
    const fm: Matrix4[] = [];
    for (let i = 0; i < 4; i++) fm.push(new Matrix4().compose(new Vector3(2.55 + (i % 2) * 1.7 - 1.7, 0.36, 16 - i * 1.4), new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), i * 0.9), new Vector3(0.6, 0.6, 0.6)));
    root.add(inst(gold, fm));
    const teal = fish.parts.map((p) => ({ ...p, material: MAT.fishTeal }));
    root.add(inst(teal, [new Matrix4().compose(new Vector3(5.1, 0.4, 18), new Quaternion(), new Vector3(0.8, 0.8, 0.8))]));
    const halo = new Sprite(MAT.fishHaloTeal); halo.position.set(5.1, 0.4, 18); halo.scale.set(1.3, 1.3, 1); halo.renderOrder = 3; root.add(halo);
    const ground = new Mesh(new PlaneGeometry(600, 600).rotateX(-Math.PI / 2), MAT.snow);
    ground.receiveShadow = true;
    root.add(ground);
    // snowy rocks: singles and piles around the stands and the forest edge (seeded spots)
    const spots: RockSpot[] = [];
    for (let i = 0; i < 26; i++) {
      const side = i % 2 ? 1 : -1;
      const x = side * (17 + hash(i, 21) * 16), z = -4 + hash(i, 22) * 34;
      spots.push({ pos: new Vector3(x, 0, z) });
    }
    for (let i = 0; i < 6; i++) spots.push({ pos: new Vector3((hash(i, 31) - 0.5) * 30, 0, -12 - hash(i, 32) * 20), pile: true, scale: 1.4 + hash(i, 33) });
    // the start grid: 16 pods in two rows of eight ahead of the arch (set=start)
    const podSeats: Matrix4[] = [];
    const sealsStart: Matrix4[] = [];
    if (SET === 'start') {
      for (let k = 0; k < 16; k++) {
        const row = Math.floor(k / 8), col = k % 8;
        const m = new Matrix4().makeTranslation((col - 3.5) * 1.75, 0, 30 - row * 3.2);
        podSeats.push(m);
        sealsStart.push(m.clone());
      }
    }
    // igloos on both sides, entrances turned toward the road and the camera
    const igloos: Matrix4[] = [];
    for (const [x, z] of [[-10, 38], [-17, 45], [11, 40], [18, 47]] as const) {
      const yaw = x > 0 ? -Math.PI / 2 + 0.45 : Math.PI / 2 - 0.45;
      igloos.push(new Matrix4().makeRotationY(yaw).scale(new Vector3(IGLOO_SCALE, IGLOO_SCALE, IGLOO_SCALE)).setPosition(x, 0, z));
    }
    return { root, pines, spots, seats: podSeats, sealsStart, igloos };
  }, []);

  // the stand-in seals lie in their pods and slide out through the notch at GO
  const seals = useMemo(() => {
    if (!built.seats.length) return null;
    const parts = PLACEHOLDERS.seal!().filter((p) => p.name === 'body');
    const g = new Group();
    const meshes = parts.map((p) => { const m = new InstancedMesh(p.geometry, p.material, built.seats.length); m.frustumCulled = false; g.add(m); return m; });
    return { g, meshes };
  }, [built]);
  const goAt = GO_AT;
  const [go, setGo] = useState(false);
  useFrame(({ clock }) => {
    if (goAt >= 0 && !go && clock.elapsedTime > goAt) setGo(true);
    if (!seals) return;
    const t = go ? clock.elapsedTime - goAt : 0;
    const v = new Matrix4();
    built.sealsStart.forEach((m, i) => {
      const lead = Math.max(0, t - (i % 5) * 0.06);
      v.copy(m).premultiply(new Matrix4().makeTranslation(0, 0, lead * lead * 3 + lead * 2));
      for (const mesh of seals.meshes) mesh.setMatrixAt(i, v);
    });
    for (const mesh of seals.meshes) mesh.instanceMatrix.needsUpdate = true;
  });

  return (
    <>
      <hemisphereLight args={['#f4f8ff', '#b8c6dc', 1.0]} />
      <directionalLight position={[30, 40, 25]} intensity={2.4} color="#fff0dc" castShadow shadow-mapSize={[2048, 2048]} shadow-camera-left={-40} shadow-camera-right={40} shadow-camera-top={40} shadow-camera-bottom={-40} />
      <primitive object={built.root} />
      <PineForest trees={built.pines} switchAt={SWITCH} />
      <PineSnowPuffs trees={built.pines.slice(0, 50)} rate={3} />
      <RockScatter points={built.spots} seed={7} />
      <Igloos placements={built.igloos} />
      {built.seats.length > 0 && <StartPods seats={built.seats} go={go} />}
      {seals && <primitive object={seals.g} />}
    </>
  );
}

export function AliveScene() {
  const [ready, setReady] = useState(false);
  useEffect(() => { void loadEveryModel().then(() => setReady(true)); }, []);
  useEffect(() => {
    if (ready) setTimeout(() => { (window as unknown as { __propsReady?: boolean }).__propsReady = true; }, 2500);
  }, [ready]);
  if (!ready) return null;
  return (
    <Canvas
      shadows
      style={{ position: 'fixed', inset: 0 }}
      camera={{ position: CAM, fov: 50, near: 0.1, far: 1200 }}
      onCreated={({ camera }) => camera.lookAt(...LOOK)}
      gl={{ antialias: true, toneMapping: ACESFilmicToneMapping, preserveDrawingBuffer: true }}
      dpr={Math.min(2, window.devicePixelRatio)}
    >
      <Diorama />
    </Canvas>
  );
}
