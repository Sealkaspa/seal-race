/** Results: animated podium for the top three, then every seal with its time. */
import { startNewRace, trackNameOf, useUi } from '../store';
import type { ResultRow } from '../store';
import { BOT_LABEL } from '../game/loop';
import { fmtTime, ordinalSuffix } from './Hud';
import { FishIcon } from './FishIcon';
import { CoinIcon } from './CoinIcon';
import { Btn, Crown, SealAvatar } from './common';
import { trackBrand } from './brand';
import { backToLobby, leaveLobby, useLobby } from '../lobby/store';
import { ResultsBoard, TipWinner } from '../identity/lite'; // IDENTITY
import { RaceChainSummary } from '../chain/summary'; // (switch off: nothing)
import { countFinish } from './personalBest';
import { FLAGS } from '../chain/flags';
import { RaceShareButton } from '../share/RaceShareButton'; // SHARE

function displayName(r: ResultRow): string {
  // other people keep their names (networked races); bots are numbered seals
  return r.isPlayer ? 'You' : r.isBot ? `Seal ${r.seat + 1}` : r.name;
}

function BotTag({ r }: { r: ResultRow }) {
  return (
    <>
      {r.isBot && <span className="bot-tag">{BOT_LABEL}</span>}
      {r.auto && <span className="auto-tag" title="Away for part of the race: driven by the bot">auto</span>}
    </>
  );
}

/** "0:12.31 · 0:24.80 · …": the split checkpoints of one seal. */
function splitsText(r: ResultRow): string {
  return (r.splits ?? []).map((t, i) => `${i + 1}: ${t === null ? '–' : fmtTime(t)}`).join('  ·  ');
}

const SPARKLES = [
  { left: '8%', top: '10%', d: '0s' }, { left: '88%', top: '6%', d: '0.6s' }, { left: '78%', top: '32%', d: '1.1s' },
  { left: '16%', top: '38%', d: '0.9s' }, { left: '50%', top: '-4%', d: '0.3s' },
];

function Podium({ rows: all }: { rows: ResultRow[] }) {
  // the podium is for finishers only (a DNF never stands on it)
  const rows = all.filter((r) => !r.dnf);
  const order: [ResultRow | undefined, number][] = [[rows[1], 2], [rows[0], 1], [rows[2], 3]];
  return (
    <div className="podium">
      {order.map(([r, place]) => r && (
        <div key={r.seat} className={`step step-${place} ${r.isPlayer ? 'me' : ''}`} style={{ position: 'relative' }}>
          {place === 1 && SPARKLES.map((s, i) => <span key={i} className="sparkle" style={{ left: s.left, top: s.top, animationDelay: s.d }} />)}
          <div className="avatar">
            {place === 1 && <Crown />}
            <SealAvatar size={place === 1 ? 72 : 58} happy={place === 1} />
          </div>
          <div className="who">{displayName(r)}<BotTag r={r} /></div>
          <div className="t">{r.timeS !== null ? fmtTime(r.timeS) : 'DNF'}</div>
          <div className="block">{place}</div>
        </div>
      ))}
    </div>
  );
}

export function Results() {
  const screen = useUi((s) => s.screen);
  const rows = useUi((s) => s.results);
  const trackId = useUi((s) => s.track);
  const trackName = trackNameOf(trackId);
  const set = useUi((s) => s.set);
  const inLobby = useLobby((s) => s.backend !== null);
  if (screen !== 'results') return null;
  const me = rows.find((r) => r.isPlayer);
  const best = rows[0]?.timeS ?? null;
  const win = !!me && me.place === 1;
  // a best time on this browser (counted once per race; the lobby's after-race card shows the same badge)
  const pb = !!me && !me.dnf && countFinish(rows, trackId, me.timeS).pb;
  return (
    <div className="results-wrap">
      <div className="glass results">
        <div className="res-left">
          <div className="res-head">
            <img className="res-logo" src={trackBrand(trackId).logo} alt="" />
            <div>
              <div className="eyebrow">Kasseal · Seal Race</div>
              <h1>{trackName}<br />results</h1>
            </div>
          </div>
          {me && (
            <div className={`you-card rise d2 ${win ? 'win' : ''}`}>
              <div className="bigplace">{me.place}<sup>{ordinalSuffix(me.place)}</sup></div>
              <div className="stats">
                <span className="msg">{win ? (trackId === 'ice-canyon' ? 'Winner! Top seal in the canyon.' : 'Winner! Top seal on the glacier.') : me.place <= 3 ? 'On the podium!' : 'Nice run. Go again?'}</span>
                <span className="nw">Time <b>{me.timeS !== null ? fmtTime(me.timeS) : 'DNF'}</b>{pb && <em className="pb">New best</em>}</span>
                <span className="nw">Fish <b>{me.fish}</b> · Coins <b>{me.coins ?? 0}</b></span>
                {me.auto && <span>Auto-driven part of the race</span>}
                {me.dnf && <span>The race ended before you reached the line.</span>}
              </div>
              {(me.splits?.length ?? 0) > 0 && (
                // the split checkpoints, folded (a long list made the card a wall of numbers)
                <details className="splits-box">
                  <summary onMouseDown={(e) => e.preventDefault()}>Splits <span>({me.splits!.length})</span></summary>
                  <div className="splits">
                    {(me.splits ?? []).map((t, i) => (
                      <span key={i} className="split"><i>{i + 1}</i>{t === null ? '–' : fmtTime(t)}</span>
                    ))}
                  </div>
                </details>
              )}
            </div>
          )}
          <Podium rows={rows} />
          <TipWinner />{/* IDENTITY: wallet to wallet, signed-in winners only */}
        </div>

        <div className="res-right">
          <ol className="ranks">
            {rows.map((r, i) => {
              const gap = best !== null && r.timeS !== null && i > 0 ? `+${(r.timeS - best).toFixed(2)}` : null;
              return (
                <li key={r.seat} className={`${r.isPlayer ? 'me' : ''} ${r.place <= 3 && !r.dnf ? 'top' : ''} ${r.dnf ? 'dnf' : ''}`} style={{ animationDelay: `${0.2 + i * 0.035}s` }} title={splitsText(r) || undefined}>
                  <span className="pl">{r.place}{ordinalSuffix(r.place)}</span>
                  <span className="nm">{displayName(r)}<BotTag r={r} /></span>
                  <span className="fs">{r.fish} <FishIcon size={16} /></span>
                  <span className="cn" title="Kaspa coins">{r.coins ?? 0} <CoinIcon size={14} /></span>
                  <span className={`tm ${gap ? 'gap' : ''}`}>{r.timeS === null ? 'DNF' : gap ?? fmtTime(r.timeS)}</span>
                </li>
              );
            })}
          </ol>
          <div className="res-actions">
            {inLobby ? (
              <Btn className="btn primary big" onClick={backToLobby}>Back to lobby <span className="cap wide">Enter</span></Btn>
            ) : (
              <Btn className="btn primary big" onClick={() => startNewRace()}>Race again <span className="cap wide">Enter</span></Btn>
            )}
            {inLobby && <RaceShareButton className="btn share-btn" label="Share my race" />}{/* SHARE: this racer's card (networked races; the room's recap carries it after this screen) */}
            <Btn className="btn" onClick={() => (inLobby ? leaveLobby() : set({ screen: 'start' }))}>{inLobby ? 'Leave room' : 'Title'}</Btn>
          </div>
          <RaceChainSummary where="results" />
          {!FLAGS.onChain && <div className="fine">Offline practice race · {BOT_LABEL}s fill empty seats · no prizes</div>}
          <ResultsBoard practice={rows.filter((r) => !r.isBot).length < 2} />{/* IDENTITY: the season board under the ranking */}
        </div>
      </div>
    </div>
  );
}
