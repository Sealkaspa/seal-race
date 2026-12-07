/**
 * Lobby chat state, pure (no React, no socket): lines in, what the panel shows
 * out. The zustand store in chat.ts applies these; tests drive them directly.
 */
import type { ChatLine, ChatMode, ChatRefusal } from '@kasseal/seal-race-net';

/** Lines the panel keeps (the server sends the last 50 of the room). */
export const CHAT_KEEP = 50;
/** An emote stays over its seal this long. */
export const EMOTE_MS = 3_200;

/** A line as the panel holds it: a server line, or a "not sent" note for this player only. */
export interface ChatEntry extends ChatLine {
  /** Local only: why your line was not sent. */
  refused?: ChatRefusal;
}

export interface ChatState {
  lines: ChatEntry[];
  /** The panel is expanded. */
  open: boolean;
  /** Lines from others that arrived while the panel was closed or you were racing. */
  unread: number;
  /** Player ids muted on this device. */
  muted: string[];
  /** Latest emote per player id (pops over the seal). */
  emotes: Record<string, { e: number; at: number }>;
  /** Text to put back in the box (a line refused for speed, so it can be sent again). */
  draft: { text: string; id: number } | null;
  /** What the room allows (null: not in a room, or a server without chat). */
  mode: ChatMode | null;
  /** You host this private room (the typing switch is yours). */
  host: boolean;
  /** The room is private (the host may switch typing off). */
  priv: boolean;
}

export const initialChat = (muted: string[] = []): ChatState => ({ lines: [], open: false, unread: 0, muted, emotes: {}, draft: null, mode: null, host: false, priv: false });

/** May this line count as unread? Others' typed lines, presets and emotes; not system lines, not yours, not muted. */
export function countsUnread(l: ChatLine, meId: string | null, muted: readonly string[]): boolean {
  return !l.sys && l.from !== '' && l.from !== meId && !muted.includes(l.from);
}

/**
 * A new line from the server. `seen`: the panel is open and the lobby is on
 * screen (not racing), so it does not count as unread.
 */
export function addLine(s: ChatState, l: ChatLine, meId: string | null, seen: boolean, now: number): ChatState {
  const lines = s.lines.concat(l).slice(-CHAT_KEEP);
  const emotes = l.e !== undefined && l.from && !s.muted.includes(l.from) ? { ...s.emotes, [l.from]: { e: l.e, at: now } } : s.emotes;
  const unread = !seen && countsUnread(l, meId, s.muted) ? s.unread + 1 : s.unread;
  return { ...s, lines, emotes, unread };
}

/** The room's history (joining, a resume or a merge): it replaces the lines; nothing counts as unread. */
export function setHistory(s: ChatState, lines: readonly ChatLine[]): ChatState {
  return { ...s, lines: lines.slice(-CHAT_KEEP), unread: 0, emotes: {} };
}

let localId = -1;
/** "Not sent" for your own line (only you see it). A refusal for speed puts your text back in the box. */
export function addRefusal(s: ChatState, reason: ChatRefusal, lastText: string | null): ChatState {
  const note: ChatEntry = { id: localId--, from: '', name: '', text: '', refused: reason };
  const draft = (reason === 'rate' || reason === 'muted') && lastText ? { text: lastText, id: -localId } : s.draft;
  // one note at a time for the same reason (spamming Enter does not fill the panel)
  const lines = s.lines.filter((l) => l.refused !== reason).concat(note).slice(-CHAT_KEEP);
  return { ...s, lines, draft };
}

export function setOpen(s: ChatState, open: boolean): ChatState {
  return { ...s, open, unread: open ? 0 : s.unread };
}

export function toggleMute(s: ChatState, id: string): ChatState {
  const muted = s.muted.includes(id) ? s.muted.filter((x) => x !== id) : s.muted.concat(id);
  const emotes = { ...s.emotes };
  delete emotes[id];
  return { ...s, muted, emotes };
}

/** What the panel lists: muted players' lines are hidden (system lines always show). */
export function visibleLines(lines: readonly ChatEntry[], muted: readonly string[]): ChatEntry[] {
  return lines.filter((l) => !l.from || !muted.includes(l.from));
}

/** The emote over a player's seal now, if any. */
export function emoteOf(s: ChatState, id: string, now: number): number | null {
  const x = s.emotes[id];
  return x && now - x.at < EMOTE_MS && !s.muted.includes(id) ? x.e : null;
}

/** Everything back to empty when you leave the room (mutes stay: they are per device). */
export function resetChat(s: ChatState): ChatState {
  return { ...initialChat(s.muted), open: s.open };
}

// ------------------------------------------------------------------ keys

export type ChatKey = 'focus' | 'blur' | 'send' | null;

/**
 * The chat's keys, never clashing with the lobby's (A/D turn the seal, Enter is
 * Quick Race / Ready / Start now, Esc is settings):
 *  - T or / (not typing anywhere): open the panel and focus the box;
 *  - in the box: Enter sends (an empty box just leaves it), Esc leaves the box.
 * `inBox`: the key went to the chat box; `typing`: to any other text field.
 */
export function chatKey(code: string, inBox: boolean, typing: boolean, mode: ChatMode | null): ChatKey {
  if (!mode || mode === 'off') return null;
  if (inBox) {
    if (code === 'Escape') return 'blur';
    if (code === 'Enter' || code === 'NumpadEnter') return 'send';
    return null;
  }
  if (typing) return null;
  if (code === 'KeyT' || code === 'Slash') return 'focus';
  return null;
}
