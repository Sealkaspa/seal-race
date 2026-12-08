import { Suspense, lazy, useEffect } from 'react';
import { Canvas } from '@react-three/fiber';
import { ACESFilmicToneMapping } from 'three';
import { Hud } from './ui/Hud';
import { Results } from './ui/Results';
import { StartScreen } from './ui/StartScreen';
import { Menu } from './ui/Menu';
import { UpdatePrompt } from './ui/UpdatePrompt';
import { installInput } from './game/input';
import { blurActive, useUi } from './store';
import { QUALITY, tierDpr, tierOf } from './render/look/quality';
// Auto quality (cached result / prior before the first frame), the 30 fps driver and the frame meter
import { onRendererReady, useAutoQuality } from './render/quality/auto';
import { FramePacer } from './render/pacing';
import { perfsimRenderer } from './render/fx/perfsim';
import './render/quality/debug';
// lobby (LOBBY): the 3-D lobby replaces the race scene while screen === 'lobby'
import { LobbyScene } from './lobby/LobbyScene';
import { LobbyUi } from './ui/lobby/LobbyUi';
import { KaspaLayer } from './chain/lite';
import { RaceLoading } from './ui/lobby/RaceLoading';
import { whenLobbyLoaded } from './render/models/manifest';
import { useIdLite } from './identity/lite';
import { ShareDialog } from './share/ShareDialog';
import { EmoteLayer } from './ui/emotes/EmotePicker'; // EMOTES
import { watchContext } from './render/look/contextWatch';
// The race (its scene, both tracks' code and the off-screen race prep) is a
// separate chunk: the lobby's JS is parsed and drawn first, then this loads.
const Scene = lazy(() => import('./render/Scene').then((m) => ({ default: m.Scene })));
// the chosen track's race scene is prepared off-screen while the lobby is up (shaders, geometry, textures)
// (it starts once the lobby's own files are in, so on a slow line the lobby fills first)
const RacePrep = lazy(() => whenLobbyLoaded().then(() => import('./render/RacePrep')).then((m) => ({ default: m.RacePrep })));

export function App() {
  useEffect(() => installInput(), []);
  const inLobby = useUi((s) => s.screen === 'lobby');
  const quality = useUi((s) => s.quality);
  const capped = useAutoQuality((s) => s.capped);
  // the Shop and Leaderboard pages cover the lobby: stop drawing it while one is open (it resumes on Back)
  const paused = useIdLite((s) => s.panel !== null) && inLobby;
  return (
    <div className="app">
      <Canvas
        className="stage"
        camera={{ fov: 58, near: 0.1, far: 3200, position: [0, 6, 10] }}
        // no MSAA on the canvas: both scenes draw through a post chain whose last pass is a full-screen
        // quad (the race multisamples its own scene buffer), so it was only a per-frame resolve
        gl={{ antialias: false, powerPreference: 'high-performance', toneMapping: ACESFilmicToneMapping, toneMappingExposure: 1.05 }}
        // the tier's DPR: Canvas re-applies this prop whenever App renders (lobby <-> race), and the
        // default [1, 2] resized the canvas to 2x and back at every race start (two 150-200 ms stalls)
        dpr={tierDpr(QUALITY[tierOf(quality)])}
        // buttons keep keyboard focus otherwise, and Space would click them
        onPointerDown={blurActive}
        // the 30 fps mode: render/pacing.tsx advances the loop on every 2nd vsync (the sim stays at 60 Hz)
        frameloop={capped || paused ? 'never' : 'always'}
        // the startup prior reads the page's own context before the first frame (no second context)
        onCreated={(st) => { onRendererReady(st.gl); perfsimRenderer(st.gl); watchContext(st.gl); }}
      >
        <FramePacer paused={paused} />
        {inLobby ? <><LobbyScene /><Suspense fallback={null}><RacePrep /></Suspense></> : <Suspense fallback={null}><Scene /></Suspense>}
      </Canvas>
      <Hud />
      <StartScreen />
      <Results />
      <Menu />
      <LobbyUi />
      {/* wallet gate, deposit card: mounted on every screen, so a reload mid-race picks up the deposit (switches off: nothing) */}
      <KaspaLayer />
      <RaceLoading />
      {/* EMOTES: the emote picker over your seal and its hint (lobby, podium, results, after your finish) */}
      <EmoteLayer />
      {/* NET: the game server runs a newer build than this page */}
      <UpdatePrompt />
      {/* SHARE: the race and outfit card preview */}
      <ShareDialog />
    </div>
  );
}
