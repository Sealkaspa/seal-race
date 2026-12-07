/**
 * Race on Kaspa and the wallet-required start in the lobby, loaded only when one of the switches is on:
 *
 * - `KaspaRoot`: signs the identity module in early, starts the chain module for the signed-in address, fills the
 *   game's hooks, and shows the wallet gate (Connect wallet → sign in → name → lobby), the deposit card and the
 *   fake wallet's window;
 * - `DepositChip`: the header's deposit (value, races left, Top up, Withdraw, another tab, another device);
 * - `RoomChainStrip`: "Top up to race" in a room once the deposit is down at the floor.
 */
import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { shortAddress } from '@kasseal/seal-race-net';
import { FLAGS } from './flags';
import { setChainHooks } from './hooks';
import type { ChainHooks, PlayIntent } from './hooks';
import { depositFitOf, depositPlan, depositProblem, fmtKas, fmtKasPair, gateFor, MIN_KEEP, parseKas, RACE_COST, racesLeft, SUGGESTED_DEPOSIT, walletDebit } from './money';
import { fmtReturnsIn } from './recover';
import { depositCanRace, useChain } from './state';
import { answerWallet, useWalletPrompt } from './fakeRuntime';
import * as chainStore from './store';
import { KaspaMark, WALLET_INSTALL, WALLET_LOGO, WalletGuide } from '../identity/IdentityUi';
import { signIn, signOut, setAdult, toast, useIdentity, openSignIn } from '../identity/store';
import { mismatchOf, mismatchText, setMismatch, useWalletWatch } from '../identity/walletWatch';
import { installedWallets, readWallet, WALLET_LABEL, watchWallet } from '../identity/wallets';
import type { WalletId } from '../identity/wallets';
import { loadIdentity, useIdLite } from '../identity/lite';
import { createPrivateRoom, joinLobby, joinWithCode, openMenu, quickRace, useLobby } from '../lobby/store';
import { chat } from '../net/chat';
import { useUi } from '../store';
import './chain.css';

// ------------------------------------------------------------------ the hooks

const NOOP_CHAIN: Omit<ChainHooks, 'beforePlay' | 'chatAllowed'> = { inputs: () => {}, raceLoad: () => {}, raceStart: () => {}, raceEnd: () => {}, chatLine: () => {}, serverMsg: () => {} };

function resume(intent: PlayIntent): void {
  if (intent.kind === 'quick') quickRace();
  else if (intent.kind === 'create') createPrivateRoom();
  else if (intent.kind === 'join') { if (intent.name) joinLobby(intent.code, intent.name); else joinWithCode(intent.code); }
  else if (intent.kind === 'chat') chat.setOpen(true);
}

function installHooks(): void {
  const c = chainStore.hooks;
  setChainHooks({
    ...(FLAGS.onChain ? c : NOOP_CHAIN),
    beforePlay(intent) {
      // nothing starts without a signed-in wallet
      if (!useIdentity.getState().session) {
        if (FLAGS.walletRequired) { if (intent.kind === 'chat') openSignIn(); return true; }
        if (FLAGS.onChain) { openSignIn(); return true; } // racing on Kaspa needs a signed-in wallet
        return false;
      }
      return FLAGS.onChain ? c.beforePlay(intent) : false;
    },
    chatAllowed: () => (FLAGS.onChain ? c.chatAllowed() : true),
    // protocol v3 when the server runs Race on Kaspa; a wallet-required server wants `auth` before queue / create / join
    protocol: () => {
      const ch = useIdLite.getState().config?.chain;
      return ch && (ch.enabled || ch.walletRequired) ? { v: 3, authFirst: true } : { v: 2, authFirst: false };
    },
  });
}

// once, for the page's life: the lobby UI unmounts during a race, the hooks must not
installHooks();

/** Mounted in the lobby while a switch is on. */
export function KaspaRoot() {
  const session = useIdentity((s) => s.session);
  const cfg = useIdLite((s) => s.config);
  const wasSignedIn = useRef<string | null>(null);
  const interactive = useRef(false);
  // load the identity module the lite way (its layer then renders: the sign-in modal, toasts), then the session
  useEffect(() => { if (cfg?.enabled) void loadIdentity().then((m) => m.initIdentity()); }, [cfg?.enabled]);
  useEffect(() => {
    const before = wasSignedIn.current;
    wasSignedIn.current = session?.address ?? null;
    if (FLAGS.onChain && cfg?.enabled) {
      if (session) {
        chainStore.startChain({
          network: cfg.network, owner: session.address, explorerTx: cfg.explorerTx, toast, resume, signIn: openSignIn,
          // the game server runs Race on Kaspa (its node: locally its fake node); else the in-page fake chain
          server: cfg.chain?.enabled === true,
          sponsorOffer: useIdentity.getState().me?.sponsorOffer === true,
        });
      } else chainStore.stopChain();
    }
    if (!FLAGS.walletRequired) return;
    if (session && before === null && useIdentity.getState().step === null && interactive.current) {
      // signed in through the gate: the name step, then the lobby
      interactive.current = false;
      useLobby.setState({ nameAsk: { mode: 'host', code: null } });
    }
    if (!session && before !== null) openMenu(); // signed out: out of any room, back to the gate
  }, [session, cfg]);
  useEffect(() => {
    // the gate's sign-in is interactive (a returning session goes straight to the lobby)
    return useIdentity.subscribe((s, p) => { if (s.step && !p.step) interactive.current = true; });
  }, []);
  // a lobby moment: the day-old deposit rotation
  const screen = useLobby((s) => s.view);
  // mounted on every screen (a reload mid-race must pick up the deposit); the gate is the lobby's
  const onLobby = useUi((s) => s.screen === 'lobby');
  useEffect(() => { if (FLAGS.onChain) void chainStore.checkExpiry(); }, [screen]);
  // the server's sponsored first race, from GET /play/me
  const offer = useIdentity((s) => s.me?.sponsorOffer === true);
  useEffect(() => { if (FLAGS.onChain) chainStore.setSponsorOffer(offer); }, [offer]);
  // a wallet switch while signed in (another account, another network): the overlay, and nothing signed meanwhile
  const network = cfg?.network ?? '';
  useEffect(() => {
    if (!session || !network) { setMismatch(null); return undefined; }
    const known: { address: string | null; network: string | null } = { address: null, network: null };
    const stop = watchWallet(session.wallet, (seen) => {
      if (seen.address) known.address = seen.address;
      if (seen.network) known.network = seen.network;
      setMismatch(mismatchOf(session.address, network, known));
    });
    return () => { stop(); setMismatch(null); };
  }, [session, network]);
  return (
    <>
      {session && <WalletSwitched wallet={session.wallet} signedAs={session.address} network={network} />}
      {FLAGS.walletRequired && !session && onLobby && <WalletGate />}
      {FLAGS.onChain && <DepositCard />}
      <FakeWalletWindow />
    </>
  );
}

// ------------------------------------------------------------------ a wallet switch while signed in

/**
 * The wallet left the session's account or network (walletWatch.ts): nothing is signed or recorded until it is back.
 * Switch back: the overlay clears by itself (the wallet's events, a look on focus, and every 2 s while it shows).
 */
function WalletSwitched({ wallet, signedAs, network }: { wallet: WalletId; signedAs: string; network: string }) {
  const m = useWalletWatch((s) => s.mismatch);
  useEffect(() => {
    if (!m) return undefined;
    const id = setInterval(() => {
      void readWallet(wallet).then((seen) => {
        // a wallet that tells no account (Kaspire) keeps the account it last reported
        const next = mismatchOf(signedAs, network, { address: seen.address ?? (m.kind === 'account' ? m.now : null), network: seen.network });
        setMismatch(next);
      });
    }, 2000);
    return () => clearInterval(id);
  }, [m, wallet, signedAs, network]);
  if (!m) return null;
  const t = mismatchText(m);
  return (
    <div className="kg-gate kg-switch" role="alertdialog" aria-label={t.title}>
      <div className="glass kg-card">
        <div className="kg-brand">
          <span className="id-signin-mark"><KaspaMark /></span>
          <div>
            <div className="brandline"><span className="wordmark">KASSEAL</span><span className="dot" /><span className="sub">Seal Race</span></div>
            <h1>{t.title}</h1>
          </div>
        </div>
        <p className="kg-switch-body">{t.body}</p>
        <p className="id-fine">Nothing is signed or recorded meanwhile: no race, emote, chat line, deposit, withdraw or purchase.</p>
        <div className="id-step"><span className="spin" aria-hidden /> {m.kind === 'network' ? 'Waiting for your wallet to be back on the right network…' : 'Switch back in your wallet: this closes by itself'}</div>
        <div className="kg-switch-acts">
          <button type="button" className="btn primary" onClick={() => { signOut(false); setMismatch(null); if (!FLAGS.walletRequired) openSignIn(); }}>Sign out &amp; connect new wallet</button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the wallet gate

function WalletGate() {
  const cfg = useIdLite((s) => s.config);
  const step = useIdentity((s) => s.step);
  const problem = useIdentity((s) => s.problem);
  const adult = useIdentity((s) => s.adult);
  const saved = useIdLite((s) => s.saved);
  const [guide, setGuide] = useState(false);
  const wallets = installedWallets();
  const network = cfg?.network ?? '';
  return (
    <div className="kg-gate" role="dialog" aria-label="Connect a wallet to play">
      <div className="glass kg-card">
        <div className="kg-brand">
          <span className="id-signin-mark"><KaspaMark /></span>
          <div>
            <div className="brandline"><span className="wordmark">KASSEAL</span><span className="dot" /><span className="sub">Seal Race</span></div>
            <h1>Every race is on Kaspa</h1>
          </div>
        </div>
        {!cfg ? <div className="id-step"><span className="spin" aria-hidden /> Connecting to the game…</div>
          : !cfg.enabled ? <p className="id-problem">The game server has no wallet sign-in right now. Try again later.</p>
          : saved ? <div className="id-step"><span className="spin" aria-hidden /> Welcome back · {shortAddress(saved.address)}</div>
          : guide || wallets.length === 0 ? (
            <>
              <WalletGuide network={network} />
              {wallets.length > 0 && <button type="button" className="as-link id-close" onClick={() => setGuide(false)}>← Back to Connect</button>}
            </>
          ) : (
            <>
              <ol className="kg-steps" aria-label="Three steps">
                <li className="on"><b>1</b> Connect wallet</li>
                <li><b>2</b> Choose a name</li>
                <li><b>3</b> Race</li>
              </ol>
              <p className="id-fine">Connect your Kaspa wallet to play: one approval and one signature, no fee. Your moves and chat go on Kaspa from a small deposit you can withdraw any time.</p>
              <label className="id-adult">
                <input type="checkbox" checked={adult} onChange={(e) => setAdult(e.target.checked)} /> I am 18 or older
              </label>
              <div className="id-wallet-list">
                {(['kasware', 'kaspire'] as WalletId[]).map((w) => {
                  const has = wallets.includes(w);
                  return (
                    <div key={w} className={`id-wallet-row ${has ? '' : 'missing'}`}>
                      <img src={WALLET_LOGO[w]} alt="" width={40} height={40} />
                      <div className="id-wallet-info">
                        <b>{WALLET_LABEL[w]}</b>
                        <span className={has ? 'ok' : ''}>{has ? '● Detected in this browser' : 'Browser extension · not installed'}</span>
                      </div>
                      {has ? <button type="button" className="btn primary" disabled={!adult || step !== null} onClick={() => void signIn(w)}>Connect wallet</button>
                        : <a className="btn" href={WALLET_INSTALL[w]} target="_blank" rel="noopener noreferrer">Install ↗</a>}
                    </div>
                  );
                })}
              </div>
              {!adult && <p className="id-fine id-center">Tick the box above to connect.</p>}
              {network === 'testnet-10' && <p className="id-fine id-center">Testnet 10: set your wallet to Testnet 10.</p>}
              <button type="button" className="as-link id-close" onClick={() => setGuide(true)}>No wallet? Get one in 1 minute</button>
            </>
          )}
        {step && <div className="id-step"><span className="spin" aria-hidden /> {step}</div>}
        {problem && <div className="id-problem" role="alert">{problem}</div>}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the deposit card

function DepositCard() {
  const card = useChain((s) => s.card);
  const step = useChain((s) => s.step);
  const problem = useChain((s) => s.problem);
  const d = useChain((s) => s.deposit);
  const route = useChain((s) => s.route);
  const offer = useChain((s) => s.sponsorOffer);
  const others = useChain((s) => s.elsewhere);
  const walletCoins = useChain((s) => s.walletCoins);
  const devWallet = !!(globalThis as { kasware?: { __devStandIn?: boolean } }).kasware?.__devStandIn;
  const [text, setText] = useState(fmtKas(SUGGESTED_DEPOSIT));
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (card) { setText(fmtKas(SUGGESTED_DEPOSIT)); setTimeout(() => input.current?.select(), 60); } }, [card]);
  useEffect(() => {
    if (!card) return undefined;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); chainStore.closeCard(); } };
    window.addEventListener('keydown', k, true);
    return () => window.removeEventListener('keydown', k, true);
  }, [card]);
  if (!card) return null;
  const amount = parseKas(text);
  const bad = depositProblem(amount);
  const top = card.mode === 'topup';
  const realWallet = route === 'server' && !devWallet;
  // a real wallet's ordinary send pays one coin: its fee and races are those of one coin
  const plan = amount !== null && !bad ? depositPlan(amount, realWallet ? 1 : undefined) : null;
  const coins = plan ? plan.coins : 0;
  // the wallet picks its own coins: an amount it cannot build a payment for (no KAS for it, or a change too small for
  // Kaspa's storage mass) never opens the wallet; the card says why and offers amounts that work
  const fitOf = (v: bigint | null) => (realWallet && v !== null && depositProblem(v) === null ? depositFitOf(walletCoins, v) : null);
  const fit = fitOf(amount);
  const othersValue = others.reduce((a, o) => a + o.value, 0n);
  const submit = (e: FormEvent) => { e.preventDefault(); if (!bad && !fit && amount !== null) void chainStore.deposit(amount); };
  return (
    <div className="lobby-modal-wrap kc-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) chainStore.closeCard(); }}>
      <form className="glass lobby-modal kc-card" onSubmit={submit} onKeyDown={(e) => e.stopPropagation()}>
        <div className="kc-head"><span className="eyebrow">Race on Kaspa</span>{!realWallet && <span className="kc-fake" title={route === 'server' ? 'The local game server with a fake node, nothing is paid' : 'A local fake chain, nothing is paid'}>{route === 'server' ? 'Fake node' : 'Fake chain'}</span>}</div>
        <h2>{top ? 'Top up to race' : card.then?.kind === 'chat' ? 'Deposit to chat' : 'Deposit to race'}</h2>
        <p className="modal-sub">
          {top
            ? `A race needs ${fmtKasPair(gateFor(d?.values.length ?? 1), d?.value ?? 0n)[0]} KAS in your deposit (the ${fmtKas(MIN_KEEP)} KAS floor of each coin plus one race, about ${fmtKas(RACE_COST)} KAS); yours has ${fmtKasPair(gateFor(d?.values.length ?? 1), d?.value ?? 0n)[1]} KAS. Top up: what is left comes back to your wallet first (no approval), then one approval for the new deposit.`
            : 'Every move and every chat line is its own Kaspa transaction, paid from a deposit in your own RaceDeposit contract.'}
        </p>
        {others.length > 0 && (
          <p className="id-fine kc-others">
            {others.length === 1 ? (othersValue > 0n ? `You also have a deposit of ${fmtKas(othersValue)} KAS open` : 'You also have a deposit open') : `You also have ${others.length} deposits${othersValue > 0n ? ` (${fmtKas(othersValue)} KAS)` : ''} open`} {others.every((o) => o.held) ? 'in this browser' : 'from another browser or device'}. That does not stop a deposit here. {others.length === 1 ? 'It comes' : 'Each comes'} back to your wallet by itself 24 h after it was made ({others.length === 1 ? '' : 'the first '}{fmtReturnsIn(Math.min(...others.map((o) => o.returnsAt)) - Date.now())}); the Deposit menu lists {others.length === 1 ? 'it' : 'them'}.
          </p>
        )}
        {offer && !top && (
          <div className="kc-sponsor">
            <div><b>Your first race is on us</b><span className="kc-soft">A sponsor pays one race on Kaspa for new players. Nothing to approve.</span></div>
            <button type="button" className="btn small primary" disabled={step !== null} onClick={() => void chainStore.sponsorFirst()}>Race free</button>
          </div>
        )}
        <label className="kc-amount">
          <input ref={input} value={text} onChange={(e) => setText(e.target.value)} inputMode="decimal" aria-label="Deposit in KAS" spellCheck={false} autoComplete="off" />
          <span>KAS</span>
        </label>
        <div className="kc-picks" role="group" aria-label="Amounts">
          {['0.5', '1', '2', '5'].map((v) => {
            const no = fitOf(parseKas(v));
            return <button key={v} type="button" className={`kc-pick${text === v ? ' on' : ''}${no ? ' no' : ''}`} disabled={!!no} title={no ? no.text : undefined} onClick={() => setText(v)}>{v}</button>;
          })}
          <span className="kc-soft">any amount from 0.5 KAS</span>
        </div>
        {bad ? <div className="kc-bad">{bad}</div> : (
          <dl className="kc-rows">
            {walletCoins && realWallet && <><dt>In your wallet</dt><dd>{fmtKas(walletCoins.reduce((a, v) => a + v, 0n))} KAS</dd></>}
            <dt>Wallet pays</dt><dd><b>{fmtKas(walletDebit(amount!, coins))} KAS</b> <span className="kc-soft">{fmtKas(amount!)} + a network fee (about {fmtKas(plan!.fee)} KAS)</span></dd>
            <dt>Covers</dt><dd>about {plan!.races} {plan!.races === 1 ? 'race' : 'races'} <span className="kc-soft">about {fmtKas(RACE_COST)} KAS to miners per race</span></dd>
          </dl>
        )}
        {fit && (
          <div className="kc-bad kc-fit" role="alert">
            {fit.text}
            {(fit.below !== null || fit.above !== null || fit.max !== null) && (
              <span className="kc-fit-acts">
                {[...new Set([fit.why === 'funds' ? fit.max : fit.below, fit.why === 'funds' ? null : fit.above].filter((v): v is bigint => v !== null))].map((v) => (
                  <button key={v.toString()} type="button" className="btn small" onClick={() => setText(fmtKas(v))}>Use {fmtKas(v)} KAS</button>
                ))}
              </span>
            )}
          </div>
        )}
        {plan && coins > 1 && (
          <p className="id-fine kc-coins">
            Paid as {coins} coins in your contract, so each move lands in about a second. About {fmtKas(BigInt(coins) * MIN_KEEP)} KAS ({fmtKas(MIN_KEEP)} per coin) stays in the deposit while you race, and all of it comes back on Withdraw.
          </p>
        )}
        <p className="id-fine">The rest is yours: Withdraw any time. Kasseal never holds it: the contract can only pay network fees or give it back to you. Moves and chat fingerprints on Kaspa are public and permanent.</p>
        {step && <div className="id-step"><span className="spin" aria-hidden /> {step}</div>}
        {problem && <div className="id-problem" role="alert">{problem}</div>}
        <div className="modal-actions">
          <button type="button" className="btn" disabled={step !== null} onClick={chainStore.closeCard}>Not now</button>
          <button type="submit" className="btn primary" disabled={!!bad || !!fit || step !== null}>{top ? 'Top up' : 'Deposit'} {amount !== null && !bad ? `${fmtKas(amount)} KAS` : ''} <span className="cap wide">Enter</span></button>
        </div>
      </form>
    </div>
  );
}

// ------------------------------------------------------------------ the fake wallet's window (local development)

function FakeWalletWindow() {
  const p = useWalletPrompt((s) => s.prompt);
  const session = useIdentity((s) => s.session);
  if (!p) return null;
  const w = session?.wallet ?? 'kasware';
  return (
    <div className="kw-wrap" role="dialog" aria-label={`${WALLET_LABEL[w]}: ${p.title}`}>
      <div className="kw-win">
        <div className="kw-top"><img src={WALLET_LOGO[w]} alt="" width={22} height={22} /> {WALLET_LABEL[w]} <span className="kw-fake">fake wallet</span></div>
        <div className="kw-title">{p.title}</div>
        <dl className="kw-rows">{p.rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
        {p.note && <p className="kw-note">{p.note}</p>}
        <div className="kw-acts">
          <button type="button" className="kw-btn" onClick={() => answerWallet(false)}>Reject</button>
          <button type="button" className="kw-btn go" onClick={() => answerWallet(true)}>{p.approve}</button>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ header chip, room strip

export function DepositChip() {
  const owner = useChain((s) => s.owner);
  const d = useChain((s) => s.deposit);
  const elsewhere = useChain((s) => s.elsewhere);
  const otherTab = useChain((s) => s.otherTab);
  const [open, setOpen] = useState(false);
  if (!FLAGS.onChain || !owner) return null;
  const low = !!d && !depositCanRace(d);
  return (
    <div className="id-chip-wrap kc-dep-wrap">
      <button type="button" className={`id-chip kc-dep${low ? ' low' : ''}${d?.state === 'pending' ? ' pend' : ''}`} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)} aria-expanded={open} title="Your Race on Kaspa deposit">
        <i className="kc-k" aria-hidden />{d ? `${fmtKas(d.value)} KAS` : otherTab ? 'Other tab' : 'Deposit'}
      </button>
      {open && (
        <div className="id-menu glass kc-menu" onMouseLeave={() => setOpen(false)}>
          <div className="eyebrow">Race on Kaspa</div>
          {otherTab ? <p className="id-fine">You are racing in another tab. Close it to race here.</p> : d ? (
            <>
              <div className="kc-big">{fmtKas(d.value)} KAS</div>
              <div className="kc-soft">{d.state === 'pending' ? 'Confirming on Kaspa… (you can race already)' : low ? `Below ${fmtKas(gateFor(d.values.length))} KAS: top up to race` : `About ${racesLeft(d.values)} ${racesLeft(d.values) === 1 ? 'race' : 'races'} left`}</div>
              {d.values.length > 1 && <div className="kc-soft">{d.values.length} coins · {fmtKas(BigInt(d.values.length) * MIN_KEEP)} KAS stays in while racing, all back on Withdraw</div>}
              <div className="kc-menu-acts">
                <button type="button" className="btn small primary" onClick={() => { setOpen(false); chainStore.openCard('topup'); }}>Top up</button>
                <button type="button" className="btn small" onClick={() => { setOpen(false); void chainStore.withdraw(); }}>Withdraw rest</button>
              </div>
              <p className="id-fine">If you never come back, it returns to your wallet by itself after 24 h.</p>
            </>
          ) : (
            <>
              <p className="id-fine">No deposit. Racing and chat need one (from 0.5 KAS; {fmtKas(SUGGESTED_DEPOSIT)} KAS covers about {depositPlan(SUGGESTED_DEPOSIT).races} races).</p>
              <button type="button" className="btn small primary" onClick={() => { setOpen(false); chainStore.openCard('deposit'); }}>Deposit</button>
            </>
          )}
          {elsewhere.map((o) => (
            <div className="kc-else" key={o.address}>
              <span>
                {o.held ? `${fmtKas(o.value)} KAS kept aside in this browser` : `${fmtKas(o.value)} KAS in another browser or device`}
                <span className="kc-soft"> · back to your wallet by itself {fmtReturnsIn(o.returnsAt - Date.now())}</span>
              </span>
              {o.held
                ? <button type="button" className="btn small" onClick={() => { setOpen(false); void chainStore.withdrawKept(o.address); }}>Withdraw</button>
                : <button type="button" className="btn small" onClick={() => { setOpen(false); void chainStore.reclaimElsewhere(o.address); }}>Get it back now</button>}
            </div>
          ))}
          <span className="id-menu-addr">{shortAddress(owner)}</span>
        </div>
      )}
    </div>
  );
}

/** In a room: "Top up to race" once the deposit is at the floor (the player sits out until they do). */
export function RoomChainStrip() {
  const d = useChain((s) => s.deposit);
  const owner = useChain((s) => s.owner);
  if (!FLAGS.onChain || !owner || depositCanRace(d)) return null;
  const gate = gateFor(d?.values.length ?? 1);
  return (
    <div className="kc-strip glass" role="status">
      <i className="kc-k" aria-hidden />
      <span>{d ? `Top up to race · needs ${fmtKasPair(gate, d.value)[0]} KAS, you have ${fmtKasPair(gate, d.value)[1]}` : 'Deposit to race · every move goes on Kaspa'}</span>
      <button type="button" className="btn small primary" onClick={() => chainStore.openCard(d ? 'topup' : 'deposit')}>{d ? 'Top up' : `Deposit`}</button>
    </div>
  );
}
