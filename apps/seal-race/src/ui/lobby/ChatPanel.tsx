/**
 * Lobby chat panel: bottom right, closed to a "Chat" pill with a
 * new-message badge, open to the room's last lines, a quick-chat row (presets
 * and emotes) and the text box. Keys: T or / opens it and puts you in the box
 * (when you are not typing elsewhere); Enter sends (an empty box just leaves
 * it); Esc leaves the box. Lobby keys (A/D, Enter, Esc) are untouched outside
 * the box. Hover a player's line to mute them on this device. Lobby only: the
 * panel is not mounted during a race.
 */
import { useEffect, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { CHAT_MAX, CHAT_REFUSAL_TEXT, EMOTES, QUICK_PHRASES, chatLineText } from '@kasseal/seal-race-net';
import type { ChatLine } from '@kasseal/seal-race-net';
import { chat, useChat } from '../../net/chat';
import { chatKey, emoteOf, EMOTE_MS, visibleLines } from '../../net/chatState';
import type { ChatEntry } from '../../net/chatState';
import { useLobby } from '../../lobby/store';
import { bodyHex } from '../../lobby/types';
import './chat.css';
import { ChatDot, openTopUp, useChatChain } from '../../chain/bits'; // chat on Kaspa (switch off: as before)

function sysText(l: ChatLine): string {
  switch (l.sys) {
    case 'joined': return `${l.name} joined`;
    case 'left': return `${l.name} left`;
    case 'merged': return 'You moved to a bigger room';
    case 'moved-in': return `${l.n ?? 'New'} ${l.n === 1 ? 'racer' : 'racers'} moved in from a smaller room`;
    case 'typing-off': return 'The host turned typed chat off. Quick chat still works.';
    case 'typing-on': return 'The host turned typed chat on.';
    default: return '';
  }
}

function Line({ l, youId, colour, muted }: { l: ChatEntry; youId: string; colour: string | null; muted: boolean }) {
  if (l.refused) return <li className={`chat-line refused${l.refused === 'seed' ? ' seed' : ''}`}>{CHAT_REFUSAL_TEXT[l.refused]}</li>;
  if (l.sys) return <li className="chat-line sys">{sysText(l)}</li>;
  const mine = l.from === youId;
  const emote = l.e !== undefined;
  return (
    <li className={`chat-line${mine ? ' mine' : ''}${l.q !== undefined ? ' quick' : ''}${emote ? ' emote' : ''}`}>
      <b className="chat-name" style={colour ? { color: colour } : undefined}>{mine ? 'You' : l.name}</b>
      <span className="chat-text">{chatLineText(l)}</span>
      <ChatDot id={l.id} />{/* every player's line: its Kaspa dot */}
      {!mine && l.from && (
        <button
          type="button"
          className="chat-mute"
          title={muted ? `Unmute ${l.name}` : `Mute ${l.name} (only for you)`}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => chat.toggleMute(l.from)}
        >
          {muted ? 'Unmute' : 'Mute'}
        </button>
      )}
    </li>
  );
}

export function ChatPanel() {
  const mode = useChat((s) => s.mode);
  const open = useChat((s) => s.open);
  const unread = useChat((s) => s.unread);
  const lines = useChat((s) => s.lines);
  const muted = useChat((s) => s.muted);
  const draft = useChat((s) => s.draft);
  const host = useChat((s) => s.host && s.priv);
  const priv = useChat((s) => s.priv);
  const youId = useLobby((s) => s.youId);
  const players = useLobby((s) => s.players);
  const [text, setText] = useState('');
  const box = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);
  const typed = mode === 'typed';
  const onChain = useChatChain();

  // T or / opens the panel and puts you in the box (never while typing in another field)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tgt = e.target as HTMLElement | null;
      const inBox = tgt === box.current;
      const typing = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable);
      const ls = useLobby.getState();
      if (inBox || ls.nameAsk || ls.inviteOpen || ls.settingsOpen || ls.error) return;
      if (chatKey(e.code, false, typing, useChat.getState().mode) !== 'focus' || e.metaKey || e.ctrlKey || e.altKey) return;
      e.preventDefault();
      chat.setOpen(true);
      requestAnimationFrame(() => box.current?.focus());
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // open on screen: what arrived meanwhile (a race) is read now
  useEffect(() => { if (open && unread > 0) chat.setOpen(true); }, [open, unread]);
  // a line refused for speed comes back to the box
  useEffect(() => {
    if (!draft) return;
    setText((t) => t || draft.text);
    chat.clearDraft();
  }, [draft]);
  // newest at the bottom
  useEffect(() => {
    const el = list.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lines, open, muted]);

  if (!mode || mode === 'off') return null;
  const colourOf = (id: string) => {
    const p = players.find((x) => x.id === id);
    return p ? bodyHex(p.loadout.bodyColor) : null;
  };

  const onBoxKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // the lobby's own keys (A/D, Enter, Esc) never see what is typed here
    e.stopPropagation();
    const k = chatKey(e.code, true, true, mode);
    if (k === 'blur') { e.preventDefault(); box.current?.blur(); return; }
    if (k === 'send') {
      e.preventDefault();
      if (!text.trim()) { box.current?.blur(); return; }
      if (chat.say(text)) setText('');
    }
  };

  if (!open) {
    return (
      <button
        type="button"
        className="glass chat-pill rise d3"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => { chat.setOpen(true); requestAnimationFrame(() => box.current?.focus()); }}
        aria-label={unread ? `Chat, ${unread} new` : 'Chat'}
      >
        <svg viewBox="0 0 24 24" aria-hidden><path d="M4 5.5A2.5 2.5 0 0 1 6.5 3h11A2.5 2.5 0 0 1 20 5.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.2 3.6c-.5.4-1.3.1-1.3-.6V16A2.5 2.5 0 0 1 4 13.5Z" /></svg>
        <span>Chat</span>
        <span className="cap">T</span>
        {unread > 0 && <span className="chat-badge">{unread > 9 ? '9+' : unread}</span>}
      </button>
    );
  }

  const shown = visibleLines(lines, muted);
  const hiddenHere = muted.filter((id) => players.some((p) => p.id === id));
  const left = CHAT_MAX - [...text].length;
  return (
    <section className="glass chat-panel rise d3" aria-label="Room chat">
      <header className="chat-head">
        <span className="eyebrow">Room chat</span>
        {priv && host && (
          <button
            type="button"
            className={`chat-switch${typed ? ' on' : ''}`}
            title="Let everyone in this room type (quick chat always works)"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => chat.setTyping(!typed)}
          >
            Typing {typed ? 'on' : 'off'}
          </button>
        )}
        <button type="button" className="chat-close" aria-label="Close chat" onMouseDown={(e) => e.preventDefault()} onClick={() => chat.setOpen(false)}>–</button>
      </header>
      <ul className="chat-lines" ref={list} aria-live="polite">
        {shown.length === 0 && <li className="chat-line sys">Say hi! Be kind: no links, no addresses.</li>}
        {shown.map((l) => <Line key={l.id} l={l} youId={youId} colour={l.from ? colourOf(l.from) : null} muted={muted.includes(l.from)} />)}
      </ul>
      {hiddenHere.length > 0 && (
        <div className="chat-muted-row">
          Muted:
          {hiddenHere.map((id) => (
            <button key={id} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => chat.toggleMute(id)} title="Unmute">
              {players.find((p) => p.id === id)?.name ?? 'player'} ×
            </button>
          ))}
        </div>
      )}
      <div className={`chat-quick${onChain?.readOnly ? ' kc-ro' : ''}`} role="group" aria-label="Quick chat">
        {QUICK_PHRASES.map((q, i) => (
          <button key={q} type="button" className="chat-chip" onMouseDown={(e) => e.preventDefault()} onClick={() => chat.quick(i)}>{q}</button>
        ))}
        {EMOTES.map((em, i) => (
          <button key={em.id} type="button" className="chat-chip emote" title={`${em.label} (over your seal)`} onMouseDown={(e) => e.preventDefault()} onClick={() => chat.emote(i)}>
            {em.glyph}
          </button>
        ))}
      </div>
      <div className="chat-input">
        <input
          ref={box}
          type="text"
          value={text}
          maxLength={CHAT_MAX * 2}
          disabled={!typed && !onChain?.readOnly}
          readOnly={onChain?.readOnly ?? false}
          onClick={onChain?.readOnly ? openTopUp : undefined}
          placeholder={onChain ? (onChain.readOnly || typed ? onChain.placeholder : 'Typed chat is off here · quick chat works') : typed ? 'Say something · Enter to send' : 'Typed chat is off here · quick chat works'}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onBoxKey}
          aria-label="Chat message"
          autoComplete="off"
          spellCheck={false}
        />
        {typed && left < 20 && <span className={`chat-left${left < 0 ? ' over' : ''}`}>{left}</span>}
      </div>
    </section>
  );
}

/** An emote popping over a seal (mounted in its lobby name tag). */
export function ChatEmote({ id }: { id: string }) {
  const at = useChat((s) => s.emotes[id]?.at ?? 0);
  const e = useChat((s) => emoteOf(s, id, performance.now()));
  const [, bump] = useState(0);
  useEffect(() => {
    if (!at) return;
    const t = setTimeout(() => bump((n) => n + 1), EMOTE_MS + 30);
    return () => clearTimeout(t);
  }, [at]);
  if (e === null) return null;
  return <span key={at} className="chat-emote" aria-hidden>{EMOTES[e]?.glyph}</span>;
}
