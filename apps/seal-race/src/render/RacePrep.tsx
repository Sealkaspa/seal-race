/**
 * Race preparation in the lobby. All assets are downloaded while the players
 * wait, so the chosen track's race scene is built off-screen and warmed:
 * every program compiled (in parallel, KHR_parallel_shader_compile), every
 * object drawn once in small batches (geometry upload, shadow and
 * transmission programs) and every texture uploaded, a few milliseconds per
 * frame so the lobby keeps its frame rate (render/warm.ts). When the race
 * starts, its scene finds its programs ready and the loading screen no longer
 * freezes. It runs again when the host switches the track or the quality
 * changes.
 *
 * The off-screen scene is a second React Three Fiber root that shares the
 * page's renderer but never runs a frame loop: its layers mount (so their
 * materials, geometry and textures exist), and nothing of theirs runs per
 * frame. Its programs are pinned until the race is over, then the root is
 * unmounted and what it created alone is freed.
 *
 * Auto quality: once the scene is warm, the lobby probe (quality/probe.ts)
 * times it from the start line at two sizes when Auto wants a measurement
 * (first visit, a new GPU or screen, a promotion check), and quality/auto.ts
 * picks the tier.
 */
import { Suspense, startTransition, useCallback, useEffect, useMemo, useState } from 'react';
import { createRoot, useThree } from '@react-three/fiber';
import type { RootState } from '@react-three/fiber';
import { BufferGeometry, Fog, HalfFloatType, PerspectiveCamera, Vector2, WebGLRenderTarget } from 'three';
import type { Light, Object3D, Scene, WebGLRenderer } from 'three';
import { useUi } from '../store';
import { useLobby } from '../lobby/store';
import { lobbyFx } from '../lobby/LobbyScene';
import { RaceRunner } from '../game/loop';
import type { TrackId } from '../game/sim';
import { useModelsReady } from './models/ModelLibrary';
import { TRACK_MODELS, useSettledTrack } from './models/manifest';
import { Backdrop } from './Backdrop';
import { Track } from './Track';
import { Items } from './Items';
import { Seals } from './Seals';
import { Effects } from './Effects';
import { trackPath } from './Scene';
import { frameShared } from './shared';
import { frameAt, makeFrame } from './trackPath';
import { LOOK_SNOW_SHADOW } from './look/materials';
import { profile, tierProfile } from './look/quality';
import { prepareSlideClose } from './seal/slide';
// probe v2 (two sizes + CPU) and the Auto decision
import { applyProbe, lowAssetsReloadDue, probeNeeded, refreshHz, reloadForLowAssets, setProbing, useAutoQuality } from './quality/auto';
import { probeCpu, probeScene } from './quality/probe';
import { pickTier } from './quality/probeModel.ts';
import { PrepContext, holdRacePins, markPrepRenderer, pinPrograms, releaseLobbyPins, runOnFrames, warmScene, warmLog } from './warm';
import { skyFog } from './sky/common';
import { watchTransmissionTargets } from './raceTargets';
import { collectOwned, sweepMark } from './sceneSweep';
import { freeOtherTracks } from './trackResources';

/** Main-thread budget per lobby frame (ms). */
const BUDGET_MS = 4;
/** Wait this long after the lobby has drawn (its own first-frame work settles). */
const START_DELAY_MS = 1200;
/** ...shorter when Auto still needs its probe (the first race should not start on the prior). */
const PROBE_START_DELAY_MS = 300;

/** Last prep / probe results (test hook: `window.__racePrep`). */
export const racePrepLog: Record<string, unknown>[] = [];

/** A view of the page's renderer for the off-screen root: it may draw and compile, never resize, reconfigure or lose the context. */
function sharedRenderer(gl: WebGLRenderer): WebGLRenderer {
  const blocked = new Set<PropertyKey>(['setSize', 'setPixelRatio', 'setViewport', 'forceContextLoss', 'dispose', 'setAnimationLoop']);
  const proxy = new Proxy(gl, {
    get(target, key) {
      if (blocked.has(key)) return () => {};
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
    // root configuration writes (colour space, tone mapping, autoClear from a composer) must not reach the live renderer
    set: () => true,
  });
  markPrepRenderer(proxy);
  return proxy;
}

function ModelsGate({ track, children }: { track: TrackId; children: React.ReactNode }) {
  // this track's models (the lobby already has its own; this fetches the race's while the players wait)
  useModelsReady(TRACK_MODELS[track]);
  return <>{children}</>;
}

function Mounted({ onMounted }: { onMounted: () => void }) {
  useEffect(() => { onMounted(); }, [onMounted]);
  return null;
}

/** Mounts its children one frame after the previous stage has committed (each layer's build is its own task). */
function Stage({ at, stage, next, children }: { at: number; stage: number; next: (n: number) => void; children: React.ReactNode }) {
  const on = stage >= at;
  useEffect(() => {
    if (!on || stage !== at) return;
    const id = requestAnimationFrame(() => requestAnimationFrame(() => next(at + 1)));
    return () => cancelAnimationFrame(id);
  }, [on, stage, at, next]);
  return on ? <>{children}</> : null;
}

function PrepTree({ track, onMounted }: { track: TrackId; onMounted: () => void }) {
  const path = trackPath(track);
  // layers read the path at mount; the race scene sets it again when it mounts
  frameShared.path = path;
  const runner = useMemo(() => new RaceRunner(1, track), [track]);
  // the layers mount one per frame or two, so the lobby sees several short tasks instead of one long one
  const [stage, setStage] = useState(0);
  const next = useCallback((n: number) => startTransition(() => setStage((s) => Math.max(s, n))), []);
  return (
    <PrepContext.Provider value={true}>
      <Suspense fallback={null}>
        <ModelsGate track={track}>
          <Stage at={0} stage={stage} next={next}><Backdrop path={path} track={track} /></Stage>
          <Stage at={1} stage={stage} next={next}><Track path={path} runner={runner} /></Stage>
          <Stage at={2} stage={stage} next={next}><Items path={path} runner={runner} /></Stage>
          <Stage at={3} stage={stage} next={next}><Seals runner={runner} /></Stage>
          <Stage at={4} stage={stage} next={next}><Effects runner={runner} /></Stage>
          <Stage at={5} stage={stage} next={next}><Mounted onMounted={onMounted} /></Stage>
        </ModelsGate>
      </Suspense>
    </PrepContext.Provider>
  );
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const nextFrame = () => new Promise<number>((r) => requestAnimationFrame(r));

function drawableCount(scene: Scene): number {
  let n = 0;
  scene.traverse((o) => { if ((o as { material?: unknown }).material) n++; });
  return n;
}

/** What the lighting rig does on its first frame (it never runs here): fog on, the other lights off. */
function likeRaceLighting(scene: Scene): void {
  if (!scene.fog) scene.fog = new Fog(0xffffff, 100, 1000);
  let rig = false;
  scene.traverse((o) => { if ((o as Light).isLight && o.userData.look) rig = true; });
  if (!rig) return;
  scene.traverse((o) => {
    const l = o as Light & { isDirectionalLight?: boolean; isHemisphereLight?: boolean; isAmbientLight?: boolean };
    if ((l.isDirectionalLight || l.isHemisphereLight || l.isAmbientLight) && !l.userData.look) l.visible = false;
  });
}

/**
 * Runs the off-screen copy's per-frame layers for a few frames (streaming, LOD splits, seal poses) with
 * its camera where the chase camera starts, drawing into a 1-pixel target. The lobby's shared looks
 * (snow shade, sky fog) are put back afterwards.
 */
function advanceCopy(gl: WebGLRenderer, st: RootState, track: TrackId, frames: number): void {
  const cam = st.camera as PerspectiveCamera;
  const f = frameAt(trackPath(track), 40, makeFrame());
  cam.position.copy(f.p).addScaledVector(f.t, -3.9).addScaledVector(f.u, 1.6);
  cam.lookAt(f.p.clone().addScaledVector(f.t, 12).addScaledVector(f.u, 0.6));
  cam.fov = 46;
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();
  const snow = LOOK_SNOW_SHADOW.value.clone();
  const fog = { c: skyFog.color.value.clone(), n: skyFog.near.value, f: skyFog.far.value };
  const prev = gl.getRenderTarget();
  const tiny = (advanceTarget ??= new WebGLRenderTarget(1, 1, { type: HalfFloatType }));
  gl.setRenderTarget(tiny);
  try {
    for (let i = 0; i < frames; i++) st.advance(performance.now() + i * 16.7);
  } finally {
    gl.setRenderTarget(prev);
    LOOK_SNOW_SHADOW.value.copy(snow);
    skyFog.color.value.copy(fog.c);
    skyFog.near.value = fog.n;
    skyFog.far.value = fog.f;
  }
}
let advanceTarget: WebGLRenderTarget | null = null;

/**
 * Mounted beside the lobby scene. Prepares the lobby's chosen track while the
 * lobby is up and keeps the result until the race that uses it is over.
 */
export function RacePrep() {
  const gl = useThree((s) => s.gl);
  const lobbyScene = useThree((s) => s.scene);
  useLowAssetReload();
  // the settled pick (models/manifest.ts): no downloads for a track the host is only passing through
  const settledTrack = useSettledTrack();
  const quality = useUi((s) => s.quality);
  // Auto's probe must not wait for a room: on the Play menu no track has settled, so a device that still
  // needs its probe prepares the calibration track just to time it. The
  // copy is let go once the probe is done (`probing` turns off and `probeOnly` with it).
  useAutoQuality((s) => s.probing);
  const probeOnly = !settledTrack && probeNeeded();
  const prepTrack: TrackId | null = settledTrack ?? (probeOnly ? 'glacier-run' : null);
  const track = prepTrack ?? useLobby.getState().track;

  useEffect(() => {
    if (location.search.includes('noprep=1')) return;
    if (!prepTrack) return;
    // the copy's (and the probe's) transmission targets are freed with the race's (raceTargets.ts)
    watchTransmissionTargets(gl);
    let stopped = false;
    let run: { cancel(): void } | null = null;
    let root: ReturnType<typeof createRoot> | null = null;
    let scene: Scene | null = null;
    let mark: ReturnType<typeof sweepMark> | null = null;
    const snow = LOOK_SNOW_SHADOW.value.clone();
    const t0 = performance.now();
    const log: Record<string, unknown> = { track, quality, probeOnly, startedAt: Math.round(t0) };

    const go = async () => {
      // let the lobby settle first (its own first draw, the name prompt)
      while (!stopped && !lobbyFx.drawn) await sleep(150);
      await sleep(probeNeeded() ? PROBE_START_DELAY_MS : START_DELAY_MS);
      if (stopped) return;
      // the player's close-up seal: loaded now and its big textures uploaded in the lobby, not in the race's
      // first close-up (one texture a frame)
      if (profile().closeModels) void prepareSlideClose(gl);
      mark = sweepMark();
      const size = gl.getSize(new Vector2());
      root = createRoot(document.createElement('canvas'));
      let mounted = false;
      root.configure({
        gl: sharedRenderer(gl),
        frameloop: 'never',
        size: { width: Math.max(1, size.x), height: Math.max(1, size.y), top: 0, left: 0, updateStyle: false },
        dpr: gl.getPixelRatio(),
        shadows: gl.shadowMap.enabled,
        camera: { fov: 46, near: 0.1, far: 3200, position: [0, 4, 8] },
      });
      // a transition: React builds the layers in slices and yields to the lobby's frames in between
      let store: ReturnType<typeof root.render> | null = null;
      const r = root;
      startTransition(() => { store = r.render(<PrepTree track={track} onMounted={() => { mounted = true; }} />); });
      // the layers' mount effects set a few shared looks for the race (the snow shade): the lobby keeps its own
      while (!stopped && !mounted) await sleep(50);
      LOOK_SNOW_SHADOW.value.copy(snow);
      if (stopped) return;
      if (!store) return;
      const st = (store as { getState(): RootState }).getState();
      scene = st.scene;
      // some layers finish loading a little later (pines, edge kit, slide seal): wait until the scene stops growing
      let last = -1;
      for (let i = 0; i < 40 && !stopped; i++) {
        const n = drawableCount(scene);
        if (n === last) break;
        last = n;
        await sleep(150);
      }
      LOOK_SNOW_SHADOW.value.copy(snow);
      if (stopped) return;
      likeRaceLighting(scene);
      log.mountMs = Math.round(performance.now() - t0);
      let logged = false;
      const pushLog = () => {
        if (logged) return;
        logged = true;
        racePrepLog.push(log);
        if (racePrepLog.length > 10) racePrepLog.shift();
      };
      // Auto's lobby probe (first visit, a new GPU or screen, a promotion check, every 30 days)
      const runProbe = async () => {
        setProbing(true);
        try {
          const tier = useUi.getState().quality;
          advanceCopy(gl, st, track, 4);
          const res = await probeScene(gl, st.scene, st.camera, tier, tierProfile(tier).msaa, () => stopped, track);
          const cpu = res && !stopped ? await probeCpu(() => stopped) : null;
          if (res && !stopped && useUi.getState().screen === 'lobby' && useUi.getState().quality === tier) {
            const css = gl.getSize(new Vector2());
            const v = pickTier(res.fit, tier, { cssW: css.x, cssH: css.y, dpr: window.devicePixelRatio || 1 }, refreshHz(), useAutoQuality.getState().capped ? 30 : 0, cpu, track);
            log.probe = { track, slowness: v.slowness, fit: res.fit, cpu, ms: res.ms, aborted: res.aborted, calls: res.calls, overhead: res.overhead, verdict: v.tier, pred: v.pred, atMs: Math.round(performance.now() - t0) };
            pushLog();
            // a new tier restarts the preparation (this effect's deps): the rest of this warm-up is not needed
            applyProbe(res.fit, cpu, tier, res.aborted ? { ...v, tier: 'low' } : v, res.aborted);
          }
        } finally { setProbing(false); }
      };
      const warmOpts = { kind: `lobby:${track}`, compileBatch: 64, drawBatch: 16, lightDraws: true, newProgramsPerStep: 1, linkPerStep: 2 };
      // a probe is wanted: it runs as soon as the programs are compiled, before the draw warm-up (the probe's
      // own warm frames draw the scene). On a slow machine the whole warm-up took so long that the first race
      // always started on the prior; on the Play menu the copy is let go right after the probe.
      if (probeNeeded()) {
        const first = runOnFrames(warmScene(gl, scene, st.camera, { ...warmOpts, kind: `probe:${track}`, draw: false }), BUDGET_MS);
        run = first;
        const compiled = await first.promise;
        run = null;
        if (stopped || !compiled) return;
        log.compiledMs = Math.round(performance.now() - t0);
        await runProbe();
        if (stopped) return;
      }
      const job = warmScene(gl, scene, st.camera, warmOpts);
      const running = runOnFrames(job, BUDGET_MS);
      run = running;
      const ok = await running.promise;
      run = null;
      if (stopped || !ok) return;
      log.warm = warmLog[warmLog.length - 1];
      log.readyMs = Math.round(performance.now() - t0);
      // after a track switch: the other track's materials, geometry and textures that neither this copy nor the
      // lobby draws (trackResources.ts); the programs stay until the race that uses them is over, and what the
      // last race kept alive for this prep can go
      if (freeOtherTracks(track, [scene, lobbyScene]) > 0 && profile().closeModels) void prepareSlideClose(gl);
      holdRacePins(pinPrograms(gl));
      releaseLobbyPins();
      // a probe that became wanted during the warm-up (a promotion check)
      if (probeNeeded()) await runProbe();
      pushLog();
    };

    void go().catch((e) => console.warn('race prep', e));
    return () => {
      stopped = true;
      run?.cancel();
      // what was compiled so far is kept for the race (or the next preparation)
      if (scene) holdRacePins(pinPrograms(gl));
      LOOK_SNOW_SHADOW.value.copy(snow);
      const sc = scene;
      const mk = mark;
      const r = root;
      if (r) {
        // the copy's own geometry and canvas / data textures (labels, blobs, puffs), not only its geometry
        const free = sc && mk ? collectOwned(sc, mk) : null;
        r.unmount();
        if (free) setTimeout(free, 0);
      }
    };
  }, [gl, track, quality, prepTrack]);

  return null;
}

/**
 * Auto moved to LOW on a page whose models were fetched on another tier (quality/auto.ts): reload once, at a
 * safe moment in the lobby (the Play menu, or a room between races with no countdown; a reload in a room
 * comes straight back to it), so the races draw the LOW asset set.
 */
function useLowAssetReload(): void {
  const quality = useUi((s) => s.quality);
  const pending = useAutoQuality((s) => s.pendingTier);
  const menu = useLobby((s) => s.menu);
  const phase = useLobby((s) => s.phase);
  const searching = useLobby((s) => s.searching);
  useEffect(() => {
    if (quality !== 'low' || pending) return;
    const safe = useUi.getState().screen === 'lobby' && !searching && (menu || phase === 'lobby');
    if (safe && lowAssetsReloadDue()) reloadForLowAssets();
  }, [quality, pending, menu, phase, searching]);
}

if (typeof window !== 'undefined') (window as unknown as Record<string, unknown>).__racePrep = racePrepLog;
