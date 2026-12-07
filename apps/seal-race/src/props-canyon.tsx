/**
 * props.html?scene=canyon&s=<metres>&lat=<m>&h=<m>&ahead=<m>&yaw=<deg>: the Ice Canyon
 * renderer (CanyonEnv, read-only) with the canyon ice props on it, seen from
 * a point on the track, for reviewing crystals, icicles, drips and the
 * dropping icicles in place.
 * props.html?scene=trophy: the trophy on its pedestal on a snow stage.
 */
import { useEffect, useMemo, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { ACESFilmicToneMapping, Color, Fog, Mesh, PlaneGeometry, PMREMGenerator, Vector3 } from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { tracks } from '@kasseal/seal-race-sim';
import { MAT, tickLook } from './render/look/materials';
import { loadEveryModel, loadModels } from './render/models/ModelLibrary';
import { TRACK_MODELS } from './render/models/manifest';
import { CanyonEnv } from './render/CanyonEnv';
import { buildTrackPath, frameAt, halfWidthAt, makeFrame, spansOf } from './render/trackPath';
import { extrude } from './render/trackGeometry';
import { Tunnels } from './render/props/Tunnels';
import { ObstacleItems } from './render/props/ObstacleItems';
import type { RaceRunner } from './game/loop';
import glacierData from './tracks/glacier-run.json';
import type { TrackData } from './render/trackPath';
import { frameShared } from './render/shared';
import canyonData from './tracks/ice-canyon.json';
import { CanyonIce } from './render/props/CanyonIce';
import { Trophy } from './render/props/Trophy';

const params = new URLSearchParams(location.search);
const num = (k: string, d: number) => Number(params.get(k) ?? d);

function Env({ bg }: { bg: string }) {
  const { gl, scene } = useThree();
  useEffect(() => {
    scene.environment = new PMREMGenerator(gl).fromScene(new RoomEnvironment(), 0.04).texture;
    scene.environmentIntensity = 0.5;
    scene.background = new Color(bg);
    scene.fog = new Fog(bg, 60, 260);
  }, [gl, scene, bg]);
  useFrame((_, dt) => tickLook(dt));
  return null;
}

function CanyonView() {
  const path = useMemo(() => buildTrackPath(tracks['ice-canyon'], canyonData as unknown as TrackData), []);
  const camera = useThree((s) => s.camera);
  useEffect(() => {
    const s = num('s', 640);
    frameShared.viewS = s;
    const f = frameAt(path, s, makeFrame());
    const p = f.p.clone().addScaledVector(f.r, num('lat', 0)).addScaledVector(f.u, num('h', 2.5));
    const g = frameAt(path, s + num('ahead', 25), makeFrame());
    camera.position.copy(p);
    const look = g.p.clone().addScaledVector(g.u, num('lookh', 2)).addScaledVector(g.r, num('lookLat', 0));
    camera.lookAt(look);
    camera.rotateY((num('yaw', 0) * Math.PI) / 180);
  }, [path, camera]);
  return (
    <>
      <Env bg="#9fd3e4" />
      <hemisphereLight args={['#dff6ff', '#2c6f8c', 1.0]} />
      <directionalLight position={[30, 60, 20]} intensity={1.6} color="#f2fbff" />
      <CanyonEnv path={path} />
      <CanyonIce path={path} seed={23} />
      <Tunnels path={path} />
    </>
  );
}

/** Glacier Run's tunnel with a plain road strip under it (the rest of the glacier is TRACK's). */
function GlacierTunnelView() {
  const path = useMemo(() => buildTrackPath(tracks['glacier-run'], glacierData as unknown as TrackData), []);
  const camera = useThree((s) => s.camera);
  const road = useMemo(() => {
    const sp = spansOf(path, 'tunnel')[0]!;
    // a wide ground (the real tracks have terrain round the hill)
    const g = extrude(path, sp.from - 160, sp.to + 90, (s) => {
      const w = halfWidthAt(s) + 90;
      return [{ lat: -w, h: 0, c: new Color('#ffffff') }, { lat: w, h: 0, c: new Color('#ffffff') }];
    }, 1);
    const m = new Mesh(g, MAT.snow); m.receiveShadow = true;
    return { m, sp };
  }, [path]);
  useEffect(() => {
    const s = road.sp.from + num('s', -18);
    frameShared.viewS = s;
    const f = frameAt(path, s, makeFrame());
    camera.position.copy(f.p.clone().addScaledVector(f.r, num('lat', 0)).addScaledVector(f.u, num('h', 2.5)));
    const g = frameAt(path, s + num('ahead', 25), makeFrame());
    camera.lookAt(g.p.clone().addScaledVector(g.u, num('lookh', 3)));
  }, [path, camera, road]);
  return (
    <>
      <Env bg="#cfe3f3" />
      <hemisphereLight args={['#f4f8ff', '#9fb8d6', 1.0]} />
      <directionalLight position={[30, 60, 20]} intensity={2} color="#fff0dc" />
      <primitive object={road.m} />
      <Tunnels path={path} />
    </>
  );
}

/**
 * scene=obstacles: a snowball rolling across the lanes and two ice blocks on a
 * stretch of Glacier Run, driven by a small stand-in runner that fires a hit
 * on each of them every few seconds (the real game uses the sim's events).
 */
function ObstaclesView() {
  const path = useMemo(() => buildTrackPath(tracks['glacier-run'], glacierData as unknown as TrackData), []);
  const camera = useThree((s) => s.camera);
  const S = 60;
  const mock = useMemo(() => {
    const items = [
      { id: 9001, kind: 'snowball', s: S * 1000, lanes: [1, 2, 3] },
      { id: 9002, kind: 'ice-block', s: (S + 6) * 1000, lanes: [0] },
      { id: 9003, kind: 'ice-block', s: (S + 6) * 1000, lanes: [4] },
      { id: 9004, kind: 'ice-chunk', s: (S + 4) * 1000, lanes: [2] },
      { id: 9005, kind: 'ice-chunk', s: (S + 10) * 1000, lanes: [1] },
      { id: 9006, kind: 'ice-chunk', s: (S + 10) * 1000, lanes: [3] },
    ];
    const fns = new Set<(ev: unknown[]) => void>();
    let t0 = performance.now();
    const laneAt = () => { const t = ((performance.now() - t0) / 1000) % 3; return 1 + 2 * (t < 1.5 ? t / 1.5 : 2 - t / 1.5); };
    const runner = {
      config: { track: { items } }, alphaHint: 1,
      moverIndex: (id: number) => (id === 9001 ? 0 : -1),
      moverLane: () => laneAt(),
      onEvents: (fn: (ev: unknown[]) => void) => { fns.add(fn); return () => fns.delete(fn); },
    };
    let k = 0;
    const timer = setInterval(() => {
      const item = [9001, 9004, 9002, 9005, 9003, 9006][k++ % 6]!;
      for (const fn of fns) fn([{ type: 'hit', tick: 0, seat: 1, item }]);
    }, 1800);
    return { runner: runner as unknown as RaceRunner, stop: () => { clearInterval(timer); t0 = 0; } };
  }, []);
  useEffect(() => () => mock.stop(), [mock]);
  const road = useMemo(() => {
    const g = extrude(path, S - 30, S + 40, (s) => { const w = halfWidthAt(s) + 6; return [{ lat: -w, h: 0, c: new Color('#ffffff') }, { lat: w, h: 0, c: new Color('#ffffff') }]; }, 1);
    const m = new Mesh(g, MAT.snow); m.receiveShadow = true; return m;
  }, [path]);
  useEffect(() => {
    frameShared.viewS = S;
    const f = frameAt(path, S - 9, makeFrame());
    camera.position.copy(f.p.clone().addScaledVector(f.u, num('h', 2.6)).addScaledVector(f.r, num('lat', 1.5)));
    const g = frameAt(path, S + 3, makeFrame());
    camera.lookAt(g.p.clone().addScaledVector(g.u, 0.6));
  }, [path, camera]);
  return (
    <>
      <Env bg="#dfe8f3" />
      <hemisphereLight args={['#f4f8ff', '#b8c6dc', 1.0]} />
      <directionalLight position={[30, 60, 20]} intensity={2.2} color="#fff0dc" castShadow />
      <primitive object={road} />
      <ObstacleItems path={path} runner={mock.runner} />
    </>
  );
}

function TrophyView() {
  const ground = useMemo(() => { const m = new Mesh(new PlaneGeometry(60, 60).rotateX(-Math.PI / 2), MAT.snow); m.receiveShadow = true; return m; }, []);
  return (
    <>
      <Env bg="#dfe8f3" />
      <hemisphereLight args={['#f4f8ff', '#b8c6dc', 1.0]} />
      <directionalLight position={[4, 8, 6]} intensity={2.4} color="#fff0dc" castShadow />
      <primitive object={ground} />
      <Trophy position={[0, 0, 0]} scale={1} spin={num('spin', 0.45)} yaw={num('yaw', 0)} />
    </>
  );
}

export function CanyonScene({ mode }: { mode: 'canyon' | 'trophy' | 'tunnel' | 'obstacles' }) {
  const [ready, setReady] = useState(false);
  useEffect(() => { void loadEveryModel().then(() => loadModels([...TRACK_MODELS['glacier-run'], ...TRACK_MODELS['ice-canyon']])).then(() => setReady(true)); }, []);
  if (!ready) return null;
  const trophyCam = new Vector3(0.6, 1.1, 3.2);
  return (
    <Canvas
      shadows
      style={{ position: 'fixed', inset: 0 }}
      camera={mode === 'trophy' ? { position: trophyCam, fov: 40, near: 0.05, far: 200 } : { fov: 55, near: 0.1, far: 1500 }}
      onCreated={({ camera }) => { if (mode === 'trophy') camera.lookAt(0, 0.85, 0); }}
      gl={{ antialias: true, toneMapping: ACESFilmicToneMapping, preserveDrawingBuffer: true }}
      dpr={Math.min(2, window.devicePixelRatio)}
    >
      {mode === 'trophy' ? <TrophyView /> : mode === 'tunnel' ? <GlacierTunnelView /> : mode === 'obstacles' ? <ObstaclesView /> : <CanyonView />}
    </Canvas>
  );
}
