/**
 * "A new version of Seal Race is out": the page and the game server run
 * different builds (NET: fingerprint mismatch at join, or a race snapshot this
 * page cannot read). Only a reload helps; the room is kept, so a reload inside
 * a room comes straight back to it.
 */
import { useUi } from '../store';
import { Btn } from './common';

export function UpdatePrompt() {
  const show = useUi((s) => s.updateRequired);
  if (!show) return null;
  return (
    <div className="update-prompt-wrap" role="alertdialog" aria-labelledby="update-title">
      <div className="glass update-prompt">
        <div className="eyebrow">Kasseal · Seal Race</div>
        <h2 id="update-title">A new version of Seal Race is out</h2>
        <p>Reload to play. Your room is kept.</p>
        <Btn className="btn primary big" onClick={() => location.reload()}>Reload</Btn>
      </div>
    </div>
  );
}
