/**
 * The emote picker, DOM over the canvas.
 *
 *   - EmotePicker: three round slots in a row, [Heart] [Fish Snack] [Coin Flip], just above your seal (the scene writes
 *     where your seal's head is on screen: render/seal/emotes.ts emoteAnchor); the selected one is bigger with a teal
 *     glow. The coin slot is the official Kaspa logo (public/brand), never a typed K. When your seal is not on screen
 *     (spectating someone else after your finish) it sits above the control bar instead.
 *   - EmoteHint: the matching hint for the control bar: "1–3 Emotes · ↓ more · H love ❤" while closed, the picker's
 *     keys while open. Each slot carries its number key as a small badge.
 *     The lobby shows it under your pedestal (LobbyTags); the race's results / after your finish show it here.
 *   - Keys and rules: lobby/emotes.ts and rules.ts. The mouse works too: the hint opens it, a click plays a slot.
 */
import { useEffect, useRef, useState } from 'react';
import { assetUrl } from '../../render/assets';
import { emoteAnchor } from '../../render/seal/emotes';
import { closePicker, emoteAllowed, installEmoteKeys, openPicker, pickSlot, sendEmote, usePicker } from '../../lobby/emotes';
import { useUi } from '../../store';
import { useLobby } from '../../lobby/store';
import { EMOTE_NAMES, HOTKEY_COUNT, SLOTS } from './rules';
import { EMOTE_HEART } from '@kasseal/seal-race-net';
import type { EmoteId } from '@kasseal/seal-race-net';
import { EmoteKaspaTick } from '../../chain/bits'; // RACE ON KASPA: your emote's record landed
import { useNet } from '../../net';
import './emotes.css';

const ICONS: Readonly<Record<EmoteId, string>> = {
  0: assetUrl('ui/emotes/heart.webp'),
  1: assetUrl('ui/emotes/fish.webp'),
  2: assetUrl('brand/kaspa-logo-official.png'),
};

function SlotIcon({ e }: { e: EmoteId }) {
  return <img className={`emo-icon emo-icon-${e}`} src={ICONS[e]} alt="" draggable={false} />;
}

/**
 * Is the hint shown: emoteAllowed, read after the commit (a new race's runner is made while its scene renders, so a read
 * during this render could still see the last race's finished runner and keep the hint up through the whole race) and
 * again every 200 ms (the 2 s after your own finish has no store change of its own). Hidden until the first read.
 */
function useAllowed(): boolean {
  const key = useUi((s) => s.screen + (s.menuOpen ? 1 : 0) + s.hud.finishedPlace);
  const phase = useLobby((s) => s.phase);
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const read = () => setAllowed(emoteAllowed());
    read();
    const id = window.setInterval(read, 200);
    return () => window.clearInterval(id);
  }, [key, phase]);
  return allowed;
}

/** The number keys as one cap: "1–3" (one slot: "1"). */
const HOTKEY_RANGE = HOTKEY_COUNT > 1 ? `1–${HOTKEY_COUNT}` : '1';

/** The popup over your seal. */
export function EmotePicker() {
  const open = usePicker((s) => s.open);
  const sel = usePicker((s) => s.sel);
  const ref = useRef<HTMLDivElement>(null);
  // follow your seal on screen (no React render per frame)
  useEffect(() => {
    if (!open) return;
    let raf = 0;
    const place = () => {
      const el = ref.current;
      const canvas = document.querySelector('canvas');
      if (el && canvas) {
        const r = canvas.getBoundingClientRect();
        const fresh = performance.now() - emoteAnchor.at < 250 && emoteAnchor.on;
        if (fresh) {
          const x = r.left + ((emoteAnchor.x + 1) / 2) * r.width;
          const y = r.top + ((1 - emoteAnchor.y) / 2) * r.height;
          el.style.transform = `translate(${Math.round(Math.max(90, Math.min(r.right - 90, x)))}px, ${Math.round(Math.max(150, y))}px) translate(-50%, calc(-100% - 2.2rem))`; // clear of the name tag
        } else {
          el.style.transform = `translate(${Math.round(r.left + r.width / 2)}px, ${Math.round(r.bottom - 150)}px) translate(-50%, -100%)`;
        }
      }
      raf = requestAnimationFrame(place);
    };
    place();
    return () => cancelAnimationFrame(raf);
  }, [open]);
  if (!open) return null;
  return (
    <div ref={ref} className="emo-picker" role="listbox" aria-label="Emotes" onMouseDown={(ev) => ev.preventDefault()}>
      <div className="emo-row">
        {SLOTS.map((e, i) => (
          <button
            key={e}
            type="button"
            role="option"
            aria-selected={i === sel}
            title={i < HOTKEY_COUNT ? `${i + 1}  ${EMOTE_NAMES[e]}` : EMOTE_NAMES[e]}
            className={`emo-slot ${i === sel ? 'sel' : ''} ${e === 2 ? 'coin' : ''}`}
            onClick={() => pickSlot(i)}
          >
            <SlotIcon e={e} />
            {i < HOTKEY_COUNT && <span className="emo-num">{i + 1}</span>}
          </button>
        ))}
      </div>
      <div className="emo-name">{EMOTE_NAMES[SLOTS[sel]!]}</div>
    </div>
  );
}

/** The control-bar hint: how to open it, or its keys while it is open. `place`: where it is drawn (the class at-lobby /
 * at-bar; a bare `lobby` class would pick up the lobby root's absolute, full-size rule). */
export function EmoteHint({ place }: { place: 'lobby' | 'bar' }) {
  const open = usePicker((s) => s.open);
  const me = useNet((s) => s.me?.id ?? null);
  const allowed = useAllowed();
  if (!allowed) return null;
  if (open) {
    return (
      <div className={`emo-hint at-${place} open`} onMouseDown={(ev) => ev.preventDefault()}>
        <span className="cap">←</span><span className="cap">→</span> choose
        <span className="sep" />
        <span className="cap">↓</span> play
        <span className="sep" />
        <span className="cap wide">{HOTKEY_RANGE}</span>
        <span className="sep" />
        <button type="button" className="emo-hint-btn" onClick={() => closePicker()}><span className="cap wide">Esc</span> close</button>
      </div>
    );
  }
  return (
    <div className={`emo-hint at-${place}`} onMouseDown={(ev) => ev.preventDefault()}>
      {/* the number keys send at once; a click opens the picker, as ↓ does */}
      <button type="button" className="emo-hint-btn" onClick={() => openPicker()}>
        <span className="cap wide">{HOTKEY_RANGE}</span> Emotes
      </button>
      <span className="sep" />
      <button type="button" className="emo-hint-btn" onClick={() => openPicker()}>
        <span className="cap">↓</span> more
      </button>
      <span className="sep" />
      {/* the "Kaspa Love" heart: the same action as the H key, for a mouse */}
      <button type="button" className="emo-hint-btn love" onClick={() => sendEmote(EMOTE_HEART)}>
        <span className="cap">H</span> love <span aria-hidden>❤</span>
      </button>
      {/* the lobby draws it beside your name tag */}
      {place === 'bar' && <EmoteKaspaTick id={me} place="bar" />}
    </div>
  );
}

/** Mounted once (App): the popup everywhere, and the hint bar on the race's screens and the podium (the lobby has its own). */
export function EmoteLayer() {
  useEffect(() => installEmoteKeys(), []);
  const screen = useUi((s) => s.screen);
  // the lobby's after-race view has no hint bar at all: the bottom centre holds Play again and the bottom right the room
  // chat (a testnet run saw the bar cover both); ↓ and H still work there and How to race lists them
  const bar = screen === 'race' || screen === 'results';
  return (
    <>
      <EmotePicker />
      {bar && <EmoteHint place="bar" />}
    </>
  );
}
