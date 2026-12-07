/**
 * The race's "On Kaspa" block, one version for the results screen and the lobby's after-race card: moves, Kaspa
 * transactions, average and fastest landing, KAS to miners, the verify link, then the deposit with Withdraw / Top up.
 * Only what the tab saw Kaspa accept. Nothing with Race on Kaspa off (practice, the mainnet game today).
 */
import { doWithdraw, openTopUp } from './bits';
import { FLAGS } from './flags';
import { fmtKas, racesLeft } from './money';
import { kasShort, secs } from './moments';
import { depositCanRace, useChain } from './state';
import type { RaceChain } from './state';
import './chain.css';

const OFF_TEXT: Record<NonNullable<RaceChain['offWhy']>, string> = {
  'no-deposit': 'Not recorded on Kaspa: no deposit at the start',
  'sit-out': 'Not recorded on Kaspa: the server paused your record for this race',
  'other-tab': 'Not recorded on Kaspa: your deposit is in use in another tab',
  server: 'Not recorded on Kaspa: the server did not record this race',
};

function Tile({ n, label, tone }: { n: string | number; label: string; tone?: 'gold' }) {
  return (
    <div className={`kc-tile${tone ? ` ${tone}` : ''}`}>
      <b>{n}</b>
      <span>{label}</span>
    </div>
  );
}

export function RaceChainSummary({ where }: { where: 'results' | 'post' }) {
  const r = useChain((s) => s.race);
  const d = useChain((s) => s.deposit);
  const base = useChain((s) => s.explorerTx);
  if (!FLAGS.onChain || !r) return null;
  const none = r.off && r.tx === 0;
  const landing = r.tx - r.landed;
  // "verify this race": until the replay from the Seal Race lane exists, the race's last move transaction
  const verify = base && r.lastTxid ? base + r.lastTxid : null;
  const left = d ? racesLeft(d.values) : 0;
  return (
    <section className={`kc-sum at-${where}${none ? ' none' : ''}`} aria-label="This race on Kaspa">
      <header className="kc-sum-head">
        <span className="kc-sum-title"><i className="kc-k" aria-hidden />On Kaspa</span>
        {!none && verify && <a className="kc-link" href={verify} target="_blank" rel="noopener noreferrer" title="This race's last move transaction on the Kaspa explorer (a full replay from the chain comes later)">Last move on the explorer ↗</a>}
      </header>
      {none ? (
        <p className="kc-sum-off">{OFF_TEXT[r.offWhy ?? 'no-deposit']}</p>
      ) : (
        <>
          <div className="kc-tiles">
            <Tile n={r.moves} label={r.moves === 1 ? 'move' : 'moves'} />
            <Tile n={r.landed} label={r.landed === 1 ? 'Kaspa transaction' : 'Kaspa transactions'} />
            <Tile n={r.landed ? secs(r.msSum / r.landed) : '–'} label="avg landing" />
            {r.bestMs !== null && <Tile n={secs(r.bestMs)} label="fastest" />}
            <Tile n={kasShort(r.landedFee)} label="KAS to miners" tone="gold" />
          </div>
          {(landing > 0 || r.paused || r.joinedLate || r.off) && (
            <p className="kc-sum-note">
              {[
                landing > 0 ? `${landing} still landing…` : null,
                r.paused ? 'paused at the deposit\'s floor' : null,
                r.joinedLate ? 'recorded from your reload on' : null,
                r.off ? 'recording stopped mid-race' : null,
              ].filter(Boolean).join(' · ')}
            </p>
          )}
        </>
      )}
      <footer className="kc-sum-dep">
        {d ? (
          <>
            <span>Deposit <b>{fmtKas(d.value)} KAS</b>{depositCanRace(d) ? <> · about {left} {left === 1 ? 'race' : 'races'} left</> : <> · low</>}</span>
            <span className="kc-sum-acts">
              {!depositCanRace(d) && <button type="button" className="btn small primary" onMouseDown={(e) => e.preventDefault()} onClick={openTopUp}>Top up</button>}
              <button type="button" className="btn small" onMouseDown={(e) => e.preventDefault()} onClick={doWithdraw}>Withdraw</button>
            </span>
          </>
        ) : (
          <>
            <span>No deposit</span>
            <span className="kc-sum-acts"><button type="button" className="btn small primary" onMouseDown={(e) => e.preventDefault()} onClick={openTopUp}>Deposit to race</button></span>
          </>
        )}
      </footer>
    </section>
  );
}
