/**
 * Lobby chat on the client: `useChat` (the panel's state) and
 * `chat.*` (send a line, a preset or an emote; mute; open/close). The net
 * store routes the server's chat messages here and gives it the socket.
 * Mutes are per device (localStorage), by player id; everything else is
 * forgotten when you leave the room.
 */
import { create } from 'zustand';
import { CHAT_MAX } from '@kasseal/seal-race-net';
import type { ChatMode, ClientMsg, ServerMsg } from '@kasseal/seal-race-net';
import { addLine, addRefusal, initialChat, resetChat, setHistory, setOpen, toggleMute } from './chatState';
import type { ChatState } from './chatState';
import { useUi } from '../store';
import { chainHooks } from '../chain/hooks'; // RACE ON KASPA (null with the switch off)

const MUTE_KEY = 'sealRace.chatMuted';
const OPEN_KEY = 'sealRace.chatOpen';

function loadMuted(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(MUTE_KEY) ?? '[]') as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(-200) : [];
  } catch { return []; }
}

export const useChat = create<ChatState>(() => {
  const s = initialChat(typeof localStorage === 'undefined' ? [] : loadMuted());
  try { s.open = localStorage.getItem(OPEN_KEY) === '1'; } catch { /* closed */ }
  return s;
});

let sender: ((m: ClientMsg) => void) | null = null;
let meOf: () => string | null = () => null;
let roomOf: () => string | null = () => null;
let lastText: string | null = null;

/** The net store hands over the socket and who "me" is (once, at start-up). */
export function bindChat(send: (m: ClientMsg) => void, me: () => string | null, room?: () => string | null): void {
  sender = send;
  meOf = me;
  if (room) roomOf = room;
}

/** Race on Kaspa: without a deposit chat is read-only; trying to send opens the deposit card. */
function chainBlocks(): boolean {
  if (!chainHooks || chainHooks.chatAllowed()) return false;
  chainHooks.beforePlay({ kind: 'chat' });
  return true;
}

/** The panel is open and the lobby is on screen (a line arriving now is seen). */
function seen(): boolean {
  return useChat.getState().open && useUi.getState().screen === 'lobby';
}

/** A chat message from the server (the net store's onMessage forwards them). */
export function onChatMessage(m: ServerMsg): void {
  const s = useChat.getState();
  if (m.t === 'chatMsg') {
    useChat.setState(addLine(s, m.line, meOf(), seen(), performance.now()));
    chainHooks?.chatLine(m.line, m.line.from !== '' && m.line.from === meOf(), roomOf());
  }
  else if (m.t === 'chatHistory') {
    useChat.setState(setHistory(s, m.lines));
    chainHooks?.chatHistory?.(m.lines, roomOf());
  }
  else if (m.t === 'chatRefused') useChat.setState(addRefusal(s, m.reason, lastText));
}

/** The room view changed: what chat it allows, and whether you host it. */
export function setChatRoom(mode: ChatMode | null, host: boolean, priv: boolean): void {
  const s = useChat.getState();
  if (s.mode !== mode || s.host !== host || s.priv !== priv) useChat.setState({ mode, host, priv });
}

/** Left the room: drop its lines. */
export function clearChat(): void {
  useChat.setState(resetChat(useChat.getState()));
  lastText = null;
}

export const chat = {
  /** Send a typed line (trimmed, capped); false when there is nothing to send. */
  say(text: string): boolean {
    const t = text.replace(/\s+/g, ' ').trim();
    if (!t || !sender || chainBlocks()) return false;
    lastText = [...t].slice(0, CHAT_MAX).join('');
    sender({ t: 'chat', text: lastText });
    return true;
  },
  /** A quick-chat preset (index into QUICK_PHRASES). */
  quick(q: number): void {
    if (chainBlocks()) return;
    sender?.({ t: 'quick', q });
  },
  /** An emote over your seal (index into EMOTES). */
  emote(e: number): void {
    if (chainBlocks()) return;
    sender?.({ t: 'quick', e });
  },
  /** Private-room host: typing on or off for everyone (quick chat stays). */
  setTyping(on: boolean): void {
    sender?.({ t: 'settings', chat: on });
  },
  setOpen(open: boolean): void {
    useChat.setState(setOpen(useChat.getState(), open));
    try { localStorage.setItem(OPEN_KEY, open ? '1' : '0'); } catch { /* fine */ }
  },
  toggleMute(id: string): void {
    const s = toggleMute(useChat.getState(), id);
    useChat.setState(s);
    try { localStorage.setItem(MUTE_KEY, JSON.stringify(s.muted.slice(-200))); } catch { /* fine */ }
  },
  /** The box took the draft back. */
  clearDraft(): void {
    useChat.setState({ draft: null });
  },
};
