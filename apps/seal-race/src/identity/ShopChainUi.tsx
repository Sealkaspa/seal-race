/**
 * The Shop contract on the Shop page: the confirm sheet shown before the wallet
 * opens (this buyer's price by the contract's rule, where every KAS goes, the first purchase's Locker deposit, no
 * refunds), the purchase's progress (re-points included), "Verify on chain", and the Locker card with Close Locker.
 */
import { useEffect, useState } from 'react';
import { SHOP_ITEMS } from '@kasseal/seal-race-net';
import { fmtKas } from '../chain/money';
import { LOCKER_SOMPI } from '../chain/shop';
import { setPageEnter, useIdLite } from './lite';
import { closeConfirm, closeLocker, confirmBuy, explorerTx, shortAddr, useShopChain } from './shopChain';

function FundLine({ fund, priceKas }: { fund: string; priceKas: number }) {
  const network = useIdLite((s) => s.config?.network ?? '');
  return network === 'mainnet'
    ? <p className="id-fine">All {priceKas} KAS goes to the Kaspa dollar funding address <code>{shortAddr(fund)}</code>. Enforced by the shop contract.</p>
    : <p className="id-fine">All {priceKas} KAS goes to the shop's payout address <code>{shortAddr(fund)}</code> (on testnet-10 a test address standing in for the Kaspa dollar fund). Enforced by the shop contract.</p>;
}

export function ShopConfirm() {
  const q = useShopChain((s) => s.confirm);
  const step = useShopChain((s) => s.step);
  const problem = useShopChain((s) => s.problem);
  const repoints = useShopChain((s) => s.repoints);
  const done = useShopChain((s) => s.done);
  const locker = useShopChain((s) => s.locker);
  const onServer = useIdLite((s) => s.config?.chain?.enabled === true);
  useEffect(() => {
    if (!q) return undefined;
    const k = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeConfirm(); }
      if (e.key === 'Enter' && !step && !done) { e.preventDefault(); void confirmBuy(); }
    };
    window.addEventListener('keydown', k, true);
    // on the Shop page the page's own key guard runs first and stops every key: it hands Enter to the sheet
    setPageEnter(() => { if (!step && !done) void confirmBuy(); return true; });
    return () => { window.removeEventListener('keydown', k, true); setPageEnter(null); };
  }, [q, step, done]);
  if (!q) return null;
  const total = BigInt(q.priceKas) * 100_000_000n + (q.first ? LOCKER_SOMPI : 0n) + q.feeSompi;
  return (
    <div className="lobby-modal-wrap id-modal-wrap kc-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) closeConfirm(); }}>
      <div className="glass id-modal kc-buy" role="dialog" aria-label={`Buy ${q.name}`}>
        <div className="kc-head"><span className="eyebrow">Shop contract · on Kaspa</span><span className="kc-fake" title="Local development: nothing is paid">{onServer ? 'Fake node' : 'Fake chain'}</span></div>
        <h2>{done ? `${done.name} is yours` : `Buy ${q.name}`}</h2>
        {!done && (
          <>
            <dl className="kc-rows">
              <dt>Price for you</dt><dd><b>{q.priceKas} KAS</b></dd>
              {q.first && <><dt>Locker deposit</dt><dd>+{fmtKas(LOCKER_SOMPI)} KAS <span className="kc-soft">yours, returned if you close your Locker</span></dd></>}
              <dt>Network fee</dt><dd>about {fmtKas(q.feeSompi)} KAS</dd>
              <dt>Your wallet shows</dt><dd><b>{fmtKas(total)} KAS</b></dd>
            </dl>
            <FundLine fund={q.fund} priceKas={q.priceKas} />
            {q.first && <p className="id-fine">Your first purchase opens your <b>Locker</b>: a small contract of your own that records every item you buy on Kaspa.</p>}
            <p className="id-fine"><b>No refunds.</b> One approval in your wallet; nothing else to sign.</p>
          </>
        )}
        {done && (
          <div className="kc-done">
            <p className="id-fine">Recorded in your Locker on Kaspa. Anyone can check it.</p>
            <div className="kc-verify">
              Verify on chain:
              {explorerTx(done.txid) && <a href={explorerTx(done.txid)} target="_blank" rel="noopener noreferrer">receipt ↗</a>}
              {locker && explorerTx(locker.genesis) && <a href={explorerTx(locker.genesis)} target="_blank" rel="noopener noreferrer">your Locker ↗</a>}
            </div>
          </div>
        )}
        {repoints > 0 && <div className="kc-note">Another buyer was first {repoints === 1 ? 'once' : `${repoints} times`}: your purchase moved to the new Shop cell with the same signature, no new approval.</div>}
        {step && <div className="id-step"><span className="spin" aria-hidden /> {step}</div>}
        {problem && <div className="id-problem" role="alert">{problem}</div>}
        <div className="modal-actions">
          {done ? <button type="button" className="btn primary" onClick={closeConfirm}>Done</button> : (
            <>
              <button type="button" className="btn" onClick={closeConfirm} disabled={step !== null}>Cancel</button>
              <button type="button" className="btn primary" onClick={() => void confirmBuy()} disabled={step !== null}>Buy · {q.priceKas} KAS <span className="cap wide">Enter</span></button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function LockerCard() {
  const locker = useShopChain((s) => s.locker);
  const owned = useShopChain((s) => s.owned);
  const saved = useShopChain((s) => s.saved);
  const step = useShopChain((s) => s.step);
  const closing = useShopChain((s) => s.closing);
  const [ask, setAsk] = useState(false);
  const names = owned.map((id) => SHOP_ITEMS.find((i) => i.id === id)?.name ?? id);
  return (
    <div className="kc-locker">
      <div className="kc-locker-top">
        <span className="kc-lock-ic" aria-hidden>▣</span>
        <div>
          <b>Your Locker on Kaspa</b>
          {locker
            ? <span className="kc-soft">{names.length} {names.length === 1 ? 'item' : 'items'} · {fmtKas(locker.value)} KAS deposit, yours{names.length ? ` · ${names.join(', ')}` : ''}</span>
            : <span className="kc-soft">Opens with your first purchase (+{fmtKas(LOCKER_SOMPI)} KAS deposit, yours). Items you buy are recorded in it on chain.</span>}
        </div>
        {locker && explorerTx(locker.genesis) && <a className="kc-link" href={explorerTx(locker.genesis)} target="_blank" rel="noopener noreferrer">Verify on chain ↗</a>}
      </div>
      {saved && !step && <div className="kc-note">A signed purchase of {saved.name} is saved in this browser: it finishes on its own.</div>}
      {locker && !ask && <button type="button" className="as-link kc-close" onClick={() => setAsk(true)}>Close Locker</button>}
      {locker && ask && (
        <div className="kc-ask">
          <span>Close it? You give up {names.length} {names.length === 1 ? 'item' : 'items'} on chain and get the {fmtKas(LOCKER_SOMPI)} KAS deposit back.</span>
          <button type="button" className="btn small" onClick={() => setAsk(false)}>Keep it</button>
          <button type="button" className="btn small danger" disabled={closing} onClick={() => { setAsk(false); void closeLocker(); }}>Close Locker</button>
        </div>
      )}
    </div>
  );
}
