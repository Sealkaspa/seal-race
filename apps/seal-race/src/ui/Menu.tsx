/** Esc settings menu. The race keeps running underneath (no pause, by design). */
import { startNewRace, useUi } from '../store';
import { AudioSettings, Btn, ControlsList, FpsReadout, GraphicsSettings } from './common';
import { OFFICIAL_LOGO } from './brand';
import { KaspaPopsSetting } from '../chain/bits';
import { backToLobby, useLobby } from '../lobby/store';

export function Menu() {
  const menuOpen = useUi((s) => s.menuOpen);
  const set = useUi((s) => s.set);
  const lobbyKind = useLobby((s) => s.backend);
  return (
    <>
      <FpsReadout />
      {menuOpen && (
        <div className="menu-wrap">
          <div className="glass menu" role="dialog" aria-label="Settings">
            <div className="menu-head">
              <div className="menu-title">
                <img className="mini-logo" src={OFFICIAL_LOGO} alt="Kaspa" />
                <div>
                <div className="eyebrow">Seal Race</div>
                <h2>Settings</h2>
                </div>
              </div>
              <span className="live"><i /> Race still running</span>
            </div>
            <div className="row" style={{ display: 'block' }}>
              <GraphicsSettings />
            </div>
            <div className="row" style={{ display: 'block' }}>
              <AudioSettings />
              <KaspaPopsSetting />{/* (switch off: nothing) */}
            </div>
            <div className="row" style={{ display: 'block' }}>
              <span>Controls</span>
              <ControlsList compact />
            </div>
            <div className="menu-actions">
              {/* in a server room the race belongs to everyone: no restart, no early exit */}
              {lobbyKind === 'net' ? null : lobbyKind ? (
                <Btn className="btn" onClick={backToLobby}>Back to lobby</Btn>
              ) : (
                <Btn className="btn" onClick={() => startNewRace(true)}>Restart race</Btn>
              )}
              <Btn className="btn primary" onClick={() => set({ menuOpen: false })}>Resume <span className="cap">Esc</span></Btn>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
