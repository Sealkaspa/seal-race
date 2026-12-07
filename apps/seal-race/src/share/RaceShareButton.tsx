/** Share for the last networked race: on the results and on the lobby's after-race card (the results show for 4 s). */
import { useState } from 'react';
import { useNet } from '../net/store';
import { trackNameOf } from '../store';
import { ordinalSuffix } from '../ui/Hud';
import { cardImage, openShare, postTime, shareLink, useShare } from './store';

export const SHARE_ICON = (
  <svg viewBox="0 0 24 24" aria-hidden><path fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" d="M12 15V3m0 0L7.5 7.5M12 3l4.5 4.5M5 12v6.5A2.5 2.5 0 0 0 7.5 21h9a2.5 2.5 0 0 0 2.5-2.5V12" /></svg>
);

/** This racer's share card for the last networked race (null: none yet, or not a networked race). */
function useRaceShare(): { code: string; text: string } | null {
  const share = useShare((s) => s.race);
  const res = useNet((s) => s.results);
  const meId = useNet((s) => s.me?.id ?? null);
  if (!share || !res || res.raceNo !== share.race) return null;
  const mine = res.rows.find((r) => r.id === meId);
  if (!mine) return null;
  const track = trackNameOf(res.track);
  const text = !mine.dnf && mine.timeMs !== null
    ? `${mine.place}${ordinalSuffix(mine.place)} of ${res.rows.length} on ${track} in ${postTime(mine.timeMs / 1000)} 🦭`
    : `Raced ${track} in Seal Race 🦭`;
  return { code: share.code, text };
}

export function RaceShareButton({ className = 'btn share-btn', label = 'Share' }: { className?: string; label?: string }) {
  const s = useRaceShare();
  if (!s) return null;
  return (
    <button
      type="button"
      className={className}
      onMouseDown={(e) => e.preventDefault()}
      onClick={(e) => { openShare({ kind: 'race', code: s.code, text: s.text }); (e.currentTarget as HTMLButtonElement).blur(); }}
    >
      {SHARE_ICON}
      {label}
    </button>
  );
}

/**
 * The lobby recap's share row: a small picture of the card (opens the preview), "Share my race" and a one-click
 * "Copy link". Only with a card from the server (a networked race); offline practice has none, so nothing shows.
 */
export function RaceShareStrip() {
  const s = useRaceShare();
  const [copied, setCopied] = useState(false);
  const [thumbOk, setThumbOk] = useState(true);
  if (!s) return null;
  const open = () => openShare({ kind: 'race', code: s.code, text: s.text });
  const copy = () => {
    void navigator.clipboard?.writeText(shareLink('race', s.code)).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1800); }, () => open());
  };
  return (
    <div className="share-strip">
      {thumbOk && (
        <button type="button" className="share-thumb" onMouseDown={(e) => e.preventDefault()} onClick={open} aria-label="Preview your race card">
          <img src={cardImage('race', s.code)} alt="" loading="lazy" onError={() => setThumbOk(false)} />
        </button>
      )}
      <button type="button" className="btn primary share-btn" onMouseDown={(e) => e.preventDefault()} onClick={open}>{SHARE_ICON}Share my race</button>
      <button type="button" className="btn share-copy" onMouseDown={(e) => e.preventDefault()} onClick={copy}>{copied ? 'Copied ✓' : 'Copy link'}</button>
    </div>
  );
}
