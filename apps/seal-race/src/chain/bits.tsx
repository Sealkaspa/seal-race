/**
 * Race on Kaspa's small pieces in the game's first bundle (they read `state.ts` only and render nothing with the
 * switch off): the HUD chip, the results line, the chat dot, the emote's "on Kaspa" tick and the chat box's wording. Their buttons load the rest
 * (`store.ts`) on the first press.
 */
import { useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { FLAGS } from './flags';
import { canRecord } from './money';
import { kasShort, Moments, secs, SHOW_MS } from './moments';
import type { Moment } from './moments';
import { EMOTE_TICK_MS, onLanding, setKaspaPops, spendBlock, spendBlockText, useChain, useEmoteTicks, useKaspaPrefs, useOwnSends } from './state';
import { useWalletWatch } from '../identity/walletWatch';
import { liveSends, noteLife, sendText } from './ownSends';
import type { RaceChain } from './state';
import { Switch } from '../ui/common';
import { useUi } from '../store';
import './chain.css';

const act = (f: (m: typeof import('./store')) => void) => (e?: MouseEvent) => {
  e?.preventDefault();
  void import('./store').then(f);
};
export const openTopUp = act((m) => m.openCard(m.useChain.getState().deposit ? 'topup' : 'deposit'));
export const doWithdraw = act((m) => { void m.withdraw(); });

/**
 * Race on Kaspa, signed in: what stops a recorded race now (state.ts spendBlock, the same rule as beforePlay and the
 * emote keys), as the words for Play again / Start race / Quick Race ("Deposit to race"), or null when it may go.
 */
export function useRaceBlockText(): string | null {
  const owner = useChain((s) => s.owner);
  const deposit = useChain((s) => s.deposit);
  const otherTab = useChain((s) => s.otherTab);
  const walletOff = useWalletWatch((s) => s.mismatch !== null);
  if (!FLAGS.onChain || !owner) return null;
  const b = spendBlock({ deposit, otherTab }, 'race', walletOff);
  return b === null || b === 'other-tab' ? null : spendBlockText(b, 'race');
}

const avgS = (r: RaceChain): string => (r.landed ? (r.msSum / r.landed / 1000).toFixed(1) : '–');
const link = (base: string, txid: string | null): string | undefined => (base && txid ? base + txid : undefined);
const FIRST_KEY = (network: string): string => `sealrace.kaspa.firstMove.${network}`;
const reducedMotion = (): boolean => typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const chipText = (r: RaceChain): string => (r.paused ? 'Kaspa record paused' : r.delayed ? 'Kaspa record delayed' : `On Kaspa · ${r.moves} ${r.moves === 1 ? 'move' : 'moves'} · ${r.lastMs === null ? '–' : secs(r.lastMs)}`);

/**
 * HUD, right edge above the snowball slot: the chip (`On Kaspa · 23 moves · 1.0 s`, the last move's landing time, grey
 * while waiting, never red) with what has gone to miners under it, and one short "Kaspa moment" at a time above it
 * (moments.ts). Each landing pulses the chip's dot. Drawn through refs from the chain state and the landing events: no
 * React render per move. 'Quiet' (settings) keeps the chip and its counters only. Nothing with Race on Kaspa off.
 */
export function HudChainChip() {
  if (!FLAGS.onChain) return null;
  return <KaspaHud />;
}

function KaspaHud() {
  const root = useRef<HTMLDivElement>(null);
  const chip = useRef<HTMLDivElement>(null);
  const ring = useRef<HTMLElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const miners = useRef<HTMLSpanElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const popText = useRef<HTMLElement>(null);
  const popSub = useRef<HTMLElement>(null);
  useEffect(() => {
    const firstDone = (): boolean => { try { return !!localStorage.getItem(FIRST_KEY(useChain.getState().network)); } catch { return true; } };
    const moments = new Moments(false);
    let raceId: number | null = null;
    let endShown = false;
    let lastText = '';
    let lastMiners = '';
    let popAnim: Animation | null = null;
    const quiet = () => useKaspaPrefs.getState().pops === 'quiet';
    const show = (m: Pick<Moment, 'tone' | 'text'> & { sub?: string | undefined }, ms = SHOW_MS) => {
      const el = pop.current;
      if (!el || !popText.current || !popSub.current) return;
      popText.current.textContent = m.text;
      popSub.current.textContent = m.sub ?? '';
      el.dataset.tone = m.tone;
      popAnim?.cancel();
      const rm = reducedMotion();
      popAnim = el.animate(
        rm
          ? [{ opacity: 0 }, { opacity: 1, offset: 0.08 }, { opacity: 1, offset: 0.85 }, { opacity: 0 }]
          : [
            { opacity: 0, transform: 'translateX(0.8rem) scale(0.96)' },
            { opacity: 1, transform: 'translateX(0) scale(1.02)', offset: 0.1 },
            { opacity: 1, transform: 'none', offset: 0.16 },
            { opacity: 1, transform: 'none', offset: 0.85 },
            { opacity: 0, transform: 'translateY(-0.4rem)' },
          ],
        { duration: ms, easing: 'ease-out', fill: 'both' },
      );
      if (m.tone === 'first') { try { localStorage.setItem(FIRST_KEY(useChain.getState().network), '1'); } catch { /* fine */ } }
    };
    const hide = () => { popAnim?.cancel(); popAnim = null; };
    const draw = (r: RaceChain | null) => {
      const el = root.current;
      if (!el || !chip.current || !text.current || !miners.current) return;
      el.classList.toggle('on', !!r && !r.off);
      if (!r) return;
      if (r.id !== raceId) { raceId = r.id; endShown = false; moments.reset(performance.now()); moments.firstEver = !firstDone(); hide(); }
      const t = chipText(r);
      if (t !== lastText) { lastText = t; text.current.textContent = t; }
      chip.current.classList.toggle('wait', r.lastMs === null || r.paused || r.delayed);
      const mt = r.landedFee > 0n ? `${kasShort(r.landedFee)} KAS to miners` : '';
      if (mt !== lastMiners) { lastMiners = mt; miners.current.textContent = mt; miners.current.hidden = !mt; }
      if (r.ended) finish();
    };
    // your seal crossed the line (or the race ended): one line with the race's count; the results then show it in full
    const finish = () => {
      const r = useChain.getState().race;
      if (endShown || !r || r.off || r.landed === 0) return;
      endShown = true;
      if (!quiet()) show({ tone: 'summary', text: `${r.landed} Kaspa ${r.landed === 1 ? 'transaction' : 'transactions'} this race`, sub: `avg ${avgS(r)} s · ${kasShort(r.landedFee)} KAS to miners` }, 4_000);
    };
    const unfin = useUi.subscribe((s, p) => { if (s.hud.finishedPlace > 0 && p.hud.finishedPlace <= 0) finish(); });
    draw(useChain.getState().race);
    const unsub = useChain.subscribe((s, p) => { if (s.race !== p.race) draw(s.race); });
    const unland = onLanding((e) => {
      const r = useChain.getState().race;
      if (e.kind !== 'move' || !r || r.off) return;
      moments.land(e, performance.now());
      if (quiet() || reducedMotion() || !ring.current) return;
      ring.current.animate([{ transform: 'scale(0.6)', opacity: 0.95 }, { transform: 'scale(2.6)', opacity: 0 }], { duration: 650, easing: 'ease-out' });
    });
    const tick = setInterval(() => {
      const r = useChain.getState().race;
      if (!r || r.off || r.ended || endShown) return;
      const m = moments.next(performance.now());
      if (m && !quiet()) show(m);
    }, 200);
    return () => { unsub(); unfin(); unland(); clearInterval(tick); hide(); };
  }, []);
  return (
    <div ref={root} className="kc-hud" aria-hidden>
      <div ref={pop} className="kc-pop"><i className="kc-k" /><b ref={popText} /><small ref={popSub} /></div>
      <div ref={chip} className="kc-chip wait" title="Every move is its own Kaspa transaction, paid from your deposit. The race never waits for it.">
        <span className="kc-chip-row"><span className="kc-kwrap"><i className="kc-k" /><i ref={ring} className="kc-ring" /></span><span ref={text}>On Kaspa</span></span>
        <span ref={miners} className="kc-miners" hidden />
      </div>
    </div>
  );
}

/** Settings: the Kaspa pop-ups, full or quiet (the chip and its counters only). Nothing with Race on Kaspa off. */
export function KaspaPopsSetting() {
  const pops = useKaspaPrefs((s) => s.pops);
  if (!FLAGS.onChain) return null;
  return (
    <div className="setting-row">
      <span>Kaspa pop-ups<span className="sub">{pops === 'quiet' ? 'Quiet: the On Kaspa chip and its counters only' : 'A short line as your moves land on Kaspa'}</span></span>
      <Switch label="Kaspa pop-ups" on={pops === 'full'} onToggle={() => setKaspaPops(pops === 'full' ? 'quiet' : 'full')} />
    </div>
  );
}

/** Beside your own chat line: hollow while it is on its way, filled when Kaspa accepted it (a link). */
export function ChatDot({ id }: { id: number }) {
  const dot = useChain((s) => s.dots[id]);
  const base = useChain((s) => s.explorerTx);
  if (!FLAGS.onChain || !dot) return null;
  const href = link(base, dot.txid ?? null);
  const title = dot.state === 'landed' ? `On Kaspa${dot.ms ? ` in ${(dot.ms / 1000).toFixed(1)} s` : ''}` : dot.state === 'failed' ? 'Not recorded: the deposit is at its floor' : 'On its way to Kaspa';
  const cls = `kc-dot ${dot.state}`;
  // just landed (seen by this tab a moment ago): a short "on Kaspa" tick beside the dot, once
  const fresh = dot.state === 'landed' && dot.at !== undefined && Date.now() - dot.at < 2_000;
  const tick = fresh ? <span className="kc-tick" aria-hidden>on Kaspa{dot.ms ? ` · ${secs(dot.ms)}` : ''}</span> : null;
  return href && dot.state === 'landed'
    ? <><a className={cls} href={href} target="_blank" rel="noopener noreferrer" title={title} aria-label={title} onMouseDown={(e) => e.preventDefault()} />{tick}</>
    : <span className={cls} title={title} aria-label={title} />;
}

/**
 * A player's emote just landed on Kaspa (anyone's, by player id): a tiny teal "✓ on Kaspa" for about one emote, beside
 * their name tag in the lobby ('tag') or in the emote bar on the race's screens ('bar', your own). Nothing otherwise.
 */
export function EmoteKaspaTick({ id, place }: { id: string | null | undefined; place: 'tag' | 'bar' }) {
  const t = useEmoteTicks((s) => (id ? s[id] : undefined));
  const base = useChain((s) => s.explorerTx);
  const [, bump] = useState(0);
  useEffect(() => {
    if (!t) return;
    const left = t.at + EMOTE_TICK_MS - Date.now();
    if (left <= 0) return;
    const h = setTimeout(() => bump((n) => n + 1), left + 30);
    return () => clearTimeout(h);
  }, [t]);
  if (!FLAGS.onChain || !t || Date.now() - t.at >= EMOTE_TICK_MS) return null;
  const title = `${t.n > 1 ? `${t.n} emotes` : 'Emote'} on Kaspa in ${secs(t.ms)}`;
  const href = link(base, t.txid);
  const body = <>✓ on Kaspa<span className="kc-emo-ms"> · {secs(t.ms)}</span></>;
  return href
    ? <a key={t.at} className={`kc-emo-tick ${place}`} href={href} target="_blank" rel="noopener noreferrer" title={title} onMouseDown={(e) => e.preventDefault()}>{body}</a>
    : <span key={t.at} className={`kc-emo-tick ${place}`} title={title}>{body}</span>;
}

/**
 * Lobby, top centre under the "Drag or A D" hint: a short note for each of your own emote and chat records — "Sending…",
 * then what it paid to miners and its landing time once Kaspa accepted it, or that it was not recorded (no fee). Newest
 * on top, at most three, each settled one fades after ~3 s (ownSends.ts). 'Quiet' Kaspa pop-ups (settings) hide them.
 */
export function OwnSendNotes() {
  const list = useOwnSends((s) => s.list);
  const quiet = useKaspaPrefs((s) => s.pops === 'quiet');
  const base = useChain((s) => s.explorerTx);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!list.length) return;
    const t = Date.now();
    const next = Math.min(...list.map((x) => x.at + noteLife(x) - t));
    const h = setTimeout(() => {
      setNow(Date.now());
      const live = liveSends(useOwnSends.getState().list, Date.now());
      if (live.length !== useOwnSends.getState().list.length) useOwnSends.setState({ list: live });
    }, Math.max(30, next + 30));
    return () => clearTimeout(h);
  }, [list, now]);
  if (!FLAGS.onChain || quiet) return null;
  const shown = liveSends(list, Date.now());
  if (!shown.length) return null;
  return (
    <div className="kc-sends" role="status" aria-live="polite">
      {shown.map((x) => {
        const { text, sub } = sendText(x);
        const href = x.state === 'landed' ? link(base, x.txid ?? null) : undefined;
        const body = <><i className="kc-k" aria-hidden /><b>{text}</b>{sub && <small>{sub}</small>}</>;
        const cls = `kc-send ${x.state}`;
        if (x.state === 'blocked') {
          // nothing was sent: the note asks for the deposit (the existing deposit card)
          const act = x.block === 'no-deposit' || x.block === 'top-up';
          return (
            <div key={`${x.id}-${x.state}`} className={cls}>
              {body}
              {act && <button type="button" className="btn small primary kc-send-act" onMouseDown={(e) => e.preventDefault()} onClick={openTopUp}>{x.block === 'top-up' ? 'Top up' : 'Deposit'}</button>}
            </div>
          );
        }
        return href
          ? <a key={`${x.id}-${x.state}`} className={cls} href={href} target="_blank" rel="noopener noreferrer" title="This transaction on the Kaspa explorer" onMouseDown={(e) => e.preventDefault()}>{body}</a>
          : <div key={`${x.id}-${x.state}`} className={cls}>{body}</div>;
      })}
    </div>
  );
}

/** The chat box with Race on Kaspa: null when the switch is off (the box is as before). */
export function useChatChain(): { readOnly: boolean; placeholder: string } | null {
  const deposit = useChain((s) => s.deposit);
  const otherTab = useChain((s) => s.otherTab);
  const walletOff = useWalletWatch((s) => s.mismatch !== null);
  if (!FLAGS.onChain) return null;
  // the one rule (state.ts spendBlock), as the emote keys and the race start
  const b = spendBlock({ deposit, otherTab }, 'chat', walletOff);
  if (b === null) return { readOnly: false, placeholder: 'Message · recorded publicly and permanently on Kaspa' };
  return { readOnly: true, placeholder: b === 'no-deposit' ? 'Deposit to chat · reading is free' : spendBlockText(b, 'chat') };
}
