/**
 * Title screen over the start area: the 3-D Kaspa logo, the title, track
 * cards (key art + the track's logo), controls and Start.
 *
 * It doubles as the loading screen: until the scene for the chosen track has
 * drawn its first frame, a veil hides the empty canvas and Start shows a
 * loading bar instead.
 */
import { useEffect, useRef, useState } from 'react';
import { TRACK_IDS, setTrack, startNewRace, useUi } from '../store';
import type { TrackId } from '../store';
import { getRunner } from '../game/loop';
import { Btn, ControlsList, GraphicsSettings } from './common';
import { KaspaLogo3D } from './KaspaLogo3D';
import { trackBrand } from './brand';
import { SEATS } from '../game/sim';
import { backToLobby, enterLobby, useLobby } from '../lobby/store';
import { FLAGS } from '../chain/flags'; // wallet-required copy (switch off: as before)

/**
 * True once the scene for `track` is up: its runner exists and the scene's
 * frame loop has run since (the loop rewrites `window.__sealRace` each HUD tick).
 */
function useSceneReady(track: TrackId): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(false);
    let seenRunner: unknown = null;
    let seenInfo: unknown = null;
    const id = setInterval(() => {
      const r = getRunner();
      const info = (window as unknown as { __sealRace?: unknown }).__sealRace;
      if (!r || r.config.track.id !== track) { seenRunner = null; return; }
      if (r !== seenRunner) { seenRunner = r; seenInfo = info; return; }
      if (info && info !== seenInfo) { setReady(true); clearInterval(id); }
    }, 120);
    return () => clearInterval(id);
  }, [track]);
  return ready;
}

function TrackCard({ id, selected }: { id: TrackId; selected: boolean }) {
  const b = trackBrand(id);
  return (
    <button
      type="button"
      className={`glass track-card ${id}${selected ? ' selected' : ''}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => setTrack(id)}
      aria-pressed={selected}
    >
      <div className="art">
        <img className="key" src={b.art} alt="" draggable={false} />
        <div className="shade" />
        <img className="track-logo" src={b.logo} alt="" draggable={false} />
        {selected && <span className="badge"><i />Selected</span>}
      </div>
      <div className="meta">
        <h3>{b.name}</h3>
        <p className="blurb">{b.blurb}</p>
        <div className="facts">{b.facts.map((f) => <span key={f} className="chip">{f}</span>)}</div>
      </div>
    </button>
  );
}

export function StartScreen() {
  const screen = useUi((s) => s.screen);
  const track = useUi((s) => s.track);
  const ready = useSceneReady(track);
  const readyRef = useRef(ready);
  readyRef.current = ready;
  useEffect(() => {
    if (screen === 'race') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        // the title opens the lobby (the host starts races from there); the lobby has its own keys
        if (screen !== 'start' && screen !== 'results') return;
        e.preventDefault();
        if (screen === 'start') { enterLobby(); return; }
        if (useLobby.getState().backend) backToLobby();
        else startNewRace(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [screen]);
  if (screen !== 'start') return null;
  const b = trackBrand(track);
  return (
    <div className={`start ${ready ? 'ready' : 'loading'}`}>
      <div className={`start-veil ${ready ? '' : 'on'}`} aria-hidden>
        <img src={b.art} alt="" />
      </div>
      <div className="start-grid">
        <div className="hero">
          <div className="lockup rise d1">
            <div className="logo-stage">
              <div className="halo" />
              <div className="orbit" />
              <KaspaLogo3D />
            </div>
            <div className="lockup-text">
              <div className="brandline">
                <span className="wordmark">KASSEAL</span>
                <span className="dot" />
                <span className="sub">Arcade</span>
              </div>
              <h1 className="title-xl">Seal Race</h1>
            </div>
          </div>
          <p className="tagline rise d2">Belly-slide down the ice against {SEATS - 1} seals. Grab fish to charge boosts, blast past the pack and bump rivals out of your lane.</p>
          <div className="eyebrow rise d3 pick-label">Choose a track</div>
          <div className="cards rise d3">
            {TRACK_IDS.map((id) => <TrackCard key={id} id={id} selected={track === id} />)}
          </div>
        </div>

        <div className="glass side rise d3">
          <div>
            <div className="eyebrow">How to race</div>
            <h2 style={{ marginTop: '0.3rem' }}>Controls</h2>
          </div>
          <ControlsList />
          <div className="divider" />
          <GraphicsSettings />
          <div className="setting-row" style={{ fontSize: '0.8rem', color: 'rgba(234,247,251,0.65)' }}>
            <span><span className="cap">Esc</span> menu</span>
            <span><span className="cap">M</span> mute</span>
          </div>
          <div className="start-actions">
            {ready ? (
              <Btn className="btn primary big" onClick={enterLobby}>
                Enter lobby <span className="cap wide">Enter</span>
              </Btn>
            ) : (
              <div className="btn big loading-btn" role="status" aria-live="polite">
                <span>Loading {b.name}</span>
                <span className="load-bar"><i /></span>
              </div>
            )}
            <div className="fine">{FLAGS.onChain ? 'Every race is on Kaspa · no prizes' : 'Practice races with friends or test bots · no wallet · no prizes'}</div>
          </div>
        </div>
      </div>
    </div>
  );
}
