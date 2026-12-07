/**
 * The 3-D scene for one race, plus the driver that steps the simulation.
 * Frame order (useFrame priorities): driver (-2) steps the sim and sets the
 * interpolation alpha -> seals (-1) place themselves -> camera (-0.5) follows
 * the player -> effects/track (0).
 */
import { Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import { Raycaster, Vector2 } from 'three';
import type { Mesh } from 'three';
import { Seals } from './Seals';
import { Track } from './Track';
import { Items } from './Items';
import { Backdrop } from './Backdrop';
import { useModelsReady } from './models/ModelLibrary';
import glacierData from '../tracks/glacier-run.json';
import canyonData from '../tracks/ice-canyon.json';
import { ChaseCamera } from './Camera';
import { Effects } from './Effects';
import { FinishLineup } from './FinishLineup';
import { frameShared } from './shared';
import { ROUTE_BASE, applyLanes, buildTrackPath, sectionKindAt } from './trackPath';
import { roadCheck } from './roadCheck';
import type { TrackData, TrackPath } from './trackPath';
import { PLAYER_SEAT, newRunner } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import { COUNTDOWN_TICKS, LANES, TICK_HZ, RULES, effectiveLane, sealMainS, tracks } from '../game/sim';
import { replayCheck, warmReplayCheck } from '../game/replayCheck';
import type { TrackId } from '../game/sim';
import { showFlash, useUi } from '../store';
import { raceHold } from '../lobby/loading';
import { cancelRaceWarm, holdShaderDisposal, raceWarm, releaseRacePins, sceneMaterials } from './warm';
import { profile } from './look/quality';
import { prepareSlideClose } from './seal/slide';
import { freeRaceTargets, watchTransmissionTargets } from './raceTargets';
import { useSceneSweep } from './sceneSweep';
import type { ResultRow, StandingRow } from '../store';
import { metresToGo, raceEndsIn, spectateTarget, spectating, updateSpectate } from '../game/spectate';

/** Race time (s) of a tick a seal crossed a line at: the sim's formula (finish and splits alike). */
const raceTimeS = (tick: number): number => (tick + 1 - COUNTDOWN_TICKS) / TICK_HZ;
import { TRACK_MODELS } from './models/manifest';
import { CrackTunnels } from './props/CrackTunnel';

/** Dev only: `?layoutDebug=1` (or `=map`) draws the Glacier Run landmark layout as boxes (props/GlacierLayoutDebug.tsx). */
const LAYOUT_DEBUG = import.meta.env.DEV && typeof location !== 'undefined' && new URLSearchParams(location.search).has('layoutDebug');
const GlacierLayoutDebug = LAYOUT_DEBUG ? lazy(() => import('./props/GlacierLayoutDebug').then((m) => ({ default: m.GlacierLayoutDebug }))) : null;

/** Render data per track (spline, sections, terrain, prop rules): src/tracks/<id>.json. */
const TRACK_DATA: Record<TrackId, TrackData> = {
  'glacier-run': glacierData as unknown as TrackData,
  'ice-canyon': canyonData as unknown as TrackData,
};

const cachedPaths = new Map<TrackId, TrackPath>();
export function trackPath(id: TrackId): TrackPath {
  // each track is static data: build its spline once per page load
  let p = cachedPaths.get(id);
  if (!p) { p = buildTrackPath(tracks[id], TRACK_DATA[id]); cachedPaths.set(id, p); }
  // the lane geometry (width, centre lane) of the race being drawn
  applyLanes(p);
  return p;
}

export interface DebugInfo {
  fps: number;
  phase: string;
  tick: number;
  playerS: number;
  /** The player's sim lane (headless checks steer by it). */
  lane?: number;
  section: string;
  place: number;
  frames: number;
  hash?: string;
  replayHash?: string;
}

declare global {
  interface Window { __sealRace?: DebugInfo }
}

function buildResults(runner: RaceRunner): ResultRow[] {
  return runner.ranking().map((seat, i) => {
    const seal = runner.state.seals[seat]!;
    return {
      seat,
      place: i + 1,
      // networked races name every human seat (NET: runner.seatName / isBotSeat)
      name: runner.seatName(seat),
      isBot: runner.isBotSeat(seat),
      isPlayer: seat === PLAYER_SEAT,
      timeS: seal.finishTick >= 0 ? raceTimeS(seal.finishTick) : null,
      fish: seal.fish,
      coins: seal.coins,
      // race ending (NET): did not finish, auto-driven (AFK), split times
      dnf: seal.dnf,
      auto: seal.autoTicks > 0,
      splits: seal.splits.map((t) => (t >= 0 ? raceTimeS(t) : null)),
    };
  });
}

/** The same empty list every time, so the standings panel does not re-render ten times a second for nothing. */
const NO_STANDINGS: StandingRow[] = [];

/** Live standings for the spectating HUD (NET): finishers by time, then the rest by distance. */
function buildStandings(runner: RaceRunner): StandingRow[] {
  const st = runner.state;
  return runner.ranking().map((seat, i) => {
    const seal = st.seals[seat]!;
    return {
      seat,
      place: i + 1,
      name: runner.seatName(seat),
      isPlayer: seat === PLAYER_SEAT,
      isBot: runner.isBotSeat(seat),
      timeS: seal.finishTick >= 0 ? raceTimeS(seal.finishTick) : null,
      toGo: seal.finishTick >= 0 ? 0 : Math.round(metresToGo(st, seat)),
      auto: seal.autoTicks > 0,
    };
  });
}

function Driver({ runner }: { runner: RaceRunner }) {
  const acc = useRef({ hud: 0, fpsT: 0, frames: 0, total: 0, finishedAt: -1 });

  useFrame((_, dt) => {
    const ui = useUi.getState();
    // debug: window.__sealPause = true freezes the race (screenshots at exact distances)
    // raceHold (LOBBY): the offline race waits while the loading screen is up
    runner.running = ui.screen !== 'start' && !raceHold.on && !(window as unknown as { __sealPause?: boolean }).__sealPause;
    frameShared.alpha = runner.advance(dt);
    // finished and the race goes on: the camera follows another seal (NET)
    updateSpectate(runner);
    const a = acc.current;
    a.frames++;
    a.total++;
    a.fpsT += dt;
    a.hud += dt;
    if (a.fpsT >= 1) {
      const fps = Math.round(a.frames / a.fpsT);
      a.frames = 0;
      a.fpsT = 0;
      ui.set({ fps });
    }
    const st = runner.state;
    const me = st.seals[PLAYER_SEAT]!;
    for (const seal of st.seals) frameShared.route[seal.seat] = seal.route;
    // underwater / shortcut zones for the look (eased, so fog and grade can blend)
    {
      const path = frameShared.path;
      const b = path && me.route > 0 ? path.branches[me.route - 1] : undefined;
      const l = b ? (frameShared.s[PLAYER_SEAT] ?? 0) - b.id * ROUTE_BASE : 0;
      const inside = b ? Math.min(1, Math.max(0, Math.min(l - 3, b.length - 4 - l) / 3)) : 0;
      const k = 1 - Math.exp(-dt * 6);
      frameShared.underwater += ((b?.kind === 'dive' ? inside : 0) - frameShared.underwater) * k;
      frameShared.shortcut += ((b?.kind === 'waterfall' ? inside : 0) - frameShared.shortcut) * k;
    }
    if (a.hud >= 0.1) {
      a.hud = 0;
      const ranking = runner.ranking();
      const place = ranking.indexOf(PLAYER_SEAT) + 1;
      const trainAhead = st.seals.some((o) => o.seat !== PLAYER_SEAT && o.finishTick < 0 && o.route === me.route && o.lane === me.lane && o.s > me.s && o.s - me.s <= RULES.TRAIN_RANGE);
      const sM = me.s / 1000;
      const path = frameShared.path;
      const section = path ? sectionKindAt(path, frameShared.s[PLAYER_SEAT] ?? sM) : 'start';
      ui.set({
        hud: {
          phase: st.phase,
          countdown: st.phase === 'countdown' ? Math.ceil((COUNTDOWN_TICKS - st.tick) / TICK_HZ) : 0,
          timeS: Math.max(0, ((me.finishTick >= 0 ? me.finishTick : st.tick) - COUNTDOWN_TICKS) / TICK_HZ),
          place,
          total: runner.seats,
          // main-track distance (on an Ice Canyon branch seal.s is branch progress)
          progress: Math.min(1, sealMainS(st.config.track, me) / st.config.track.length),
          fish: me.fish,
          charges: me.charges,
          chargeProgress: me.chargeProgress,
          boostTicksLeft: me.boostTicksLeft,
          boostTicksTotal: me.boostTicksTotal,
          boosting: me.boostTicksLeft > 0,
          hopReady: me.hopCooldown === 0 && me.airTicks === 0 && me.stunTicks === 0,
          // the trick keys are live: no trick yet, or (off a mega ramp) the last one has finished and the combo can go on
          airborne: me.airTicks > 0 && !me.hopAir && (me.trick === 0 || (me.trick === 1 && me.trickTicks === 0 && me.airMax >= RULES.MEGA_AIR_TICKS && me.combo < RULES.COMBO_MAX)),
          landWindow: me.airTicks > 0 && !me.hopAir && me.airTicks <= RULES.LAND_WINDOW_TICKS && me.land === 0, // exactly the sim's window
          // a dive hole within the dive window ahead in the player's lane (Ice Canyon)
          diveAvailable: me.route === 0 && me.diveArm < 0 && (st.config.track.branches ?? []).some((b) => b.kind === 'dive' && b.lanes[0] === effectiveLane(me) && b.fromS - me.s > 0 && b.fromS - me.s <= RULES.DIVE_WINDOW),
          trackName: st.config.track.name,
          trainAvailable: trainAhead,
          training: me.trainWith >= 0,
          laneChanging: me.laneT < 1000 || me.lane < 0 || me.lane >= LANES,
          finishedPlace: me.finishTick >= 0 ? st.order.indexOf(PLAYER_SEAT) + 1 : 0,
          section,
          // race ending (NET)
          spectating: spectating(),
          watching: spectating() && spectateTarget() >= 0 ? runner.seatName(spectateTarget()) : '',
          finishTimeS: me.finishTick >= 0 ? raceTimeS(me.finishTick) : 0,
          raceEndsIn: raceEndsIn(st),
          afk: me.afk && !me.auto,
          autoDriven: me.auto,
        },
        standings: spectating() || st.firstHumanFinish >= 0 ? buildStandings(runner) : NO_STANDINGS,
      });
      const prev = window.__sealRace;
      window.__sealRace = { fps: ui.fps, phase: st.phase, tick: st.tick, playerS: sM, lane: me.lane, section, place, frames: a.total, ...(prev?.hash ? { hash: prev.hash, replayHash: prev.replayHash ?? '' } : {}) };
    }
    // results screen shortly after the whole field is in (the sim ends the race)
    if (st.phase === 'finished' && ui.screen === 'race') {
      if (a.finishedAt < 0) {
        a.finishedAt = 0;
        // self-check: the logged inputs must replay to the same final state. Once, in a worker, started
        // as the race ends (never in the frame that shows the results). A networked race is checked by the
        // net store against the server's hash when its results arrive, so the scene skips it there.
        if (!('finishWith' in runner)) {
          const hash = runner.finishHash ?? '';
          void replayCheck({ kind: 'local', config: runner.config, inputs: runner.inputLog }).then((re) => {
            if (re.hash !== hash) console.warn(`[seal-race] replay check failed: ${re.hash} != ${hash}`);
            window.__sealRace = { ...(window.__sealRace as DebugInfo), hash, replayHash: re.hash };
          });
        }
      }
      a.finishedAt += dt;
      if (a.finishedAt > 2.5) ui.set({ screen: 'results', results: buildResults(runner), menuOpen: false });
    }
  }, -2);
  return null;
}

/** Suspends until this track's models (GLB or placeholder) are ready. */
function ModelsGate({ children }: { children: React.ReactNode }) {
  useModelsReady(TRACK_MODELS[useUi((s) => s.track)]);
  return <>{children}</>;
}

export function Scene() {
  // a track change remounts the whole scene, so per-track presets can be read once at mount
  const trackId = useUi((s) => s.track);
  return (
    <Suspense fallback={null}>
      <ModelsGate>
        <SceneInner key={trackId} />
      </ModelsGate>
    </Suspense>
  );
}

/** Debug hook (`window.__sealPick(x, y)` in NDC): lists what a screen point hits, for hunting stray geometry. */
function DebugPick() {
  const { scene, camera, gl } = useThree();
  useEffect(() => {
    // debug: anything standing inside the road corridor of another part of the course (roadCheck.ts)
    (window as unknown as Record<string, unknown>).__sealSceneRef = scene;
    (window as unknown as Record<string, unknown>).__sealRenderer = gl;
    (window as unknown as Record<string, unknown>).__sealRoadCheck = (pad?: number) => (frameShared.path ? roadCheck(scene as never, frameShared.path, pad) : []);
    // debug: renderer memory and per-frame counters (memory tests over many races)
    (window as unknown as Record<string, unknown>).__sealGl = () => ({
      geometries: gl.info.memory.geometries, textures: gl.info.memory.textures,
      programs: gl.info.programs?.length ?? 0, calls: gl.info.render.calls, triangles: gl.info.render.triangles,
      heapMB: Math.round(((performance as unknown as { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0) / 1048576),
    });
    (window as unknown as Record<string, unknown>).__sealHide = (test: string) => {
      // hide objects whose material matches a test ('transmission' | 'transparent' | material name part); returns names hidden
      const out: string[] = [];
      scene.traverse((o) => {
        const m = (o as Mesh).material as unknown as (Record<string, unknown> & { name?: string }) | undefined;
        if (!m || Array.isArray(m)) return;
        const hit = test === 'transmission' ? Number(m.transmission ?? 0) > 0 : test === 'transparent' ? !!m.transparent : (m.name ?? '').includes(test);
        if (hit && o.visible) { o.visible = false; out.push(`${o.type}:${m.name || m.type}`); }
      });
      return out;
    };
    (window as unknown as Record<string, unknown>).__sealPick = (x: number, y: number) => {
      const rc = new Raycaster();
      rc.setFromCamera(new Vector2(x, y), camera);
      return rc.intersectObjects(scene.children, true).slice(0, 12).map((h) => {
        const o = h.object as Mesh;
        const m = Array.isArray(o.material) ? o.material[0] : o.material;
        let path = o.name || o.type;
        for (let p = o.parent; p && p !== scene; p = p.parent) path = (p.name || p.type) + '/' + path;
        const row = h.face && o.userData.from !== undefined ? o.userData.from + Math.floor(h.face.a / 22) : undefined;
        return { d: Math.round(h.distance), path, row, geo: o.geometry?.type, mat: m?.type, matName: m?.name, transparent: m?.transparent, opacity: m?.opacity, visible: o.visible };
      });
    };
  }, [scene, camera]);
  return null;
}

function SceneInner() {
  const gl = useThree((s) => s.gl);
  // the geometry and canvas textures the race's layers made are freed when it unmounts (sceneSweep.ts); the shared
  // ones it drew are remembered for its track, freed after a switch (trackResources.ts)
  useSceneSweep(useUi.getState().track);
  // its shader materials' disposal waits until the lobby's race prep has its programs again (render/warm.ts)
  const raceScene = useThree((s) => s.scene);
  useLayoutEffect(() => () => holdShaderDisposal(sceneMaterials(raceScene)), [raceScene]);
  // a fresh warm-up per mounted scene (the track's first frame starts it; render/warm.ts)
  useEffect(() => {
    raceWarm.doneAt = 0;
    raceWarm.drawn = 0;
    // the finish replay check's worker loads while the race runs
    warmReplayCheck();
    watchTransmissionTargets(gl);
    // (done in the lobby already when its race prep ran; otherwise while the loading screen is up)
    if (profile().closeModels) void prepareSlideClose(gl);
    // race over: its transmission / mirror / reflection targets do not stay for the lobby
    return () => { cancelRaceWarm(); releaseRacePins(); freeRaceTargets(); };
  }, [gl]);
  const seed = useUi((s) => s.seed);
  const raceKey = useUi((s) => s.raceKey);
  const trackId = useUi((s) => s.track);
  const path = trackPath(trackId);
  frameShared.path = path;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const runner = useMemo(() => newRunner(seed, trackId), [seed, raceKey, trackId]);
  // lights, fog and render scale belong to the look rig (look/Lighting.tsx, mounted from Effects)
  return (
    <>
      <Driver runner={runner} />
      <DebugPick />
      <Backdrop path={path} />
      <Track path={path} runner={runner} />
      <Items path={path} runner={runner} />
      <CrackTunnels path={path} runner={runner} />
      <Seals runner={runner} />
      <FinishLineup runner={runner} />
      <Effects runner={runner} />
      <ChaseCamera runner={runner} key={raceKey} />
      {GlacierLayoutDebug && trackId === 'glacier-run' ? <Suspense fallback={null}><GlacierLayoutDebug path={path} /></Suspense> : null}
    </>
  );
}
