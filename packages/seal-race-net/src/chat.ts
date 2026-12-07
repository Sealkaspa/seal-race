/**
 * Lobby chat: typed lines, quick-chat
 * presets and emotes, in the lobby of public and private rooms, never during a
 * race. Moderation is automatic and lives on the server (filter, rate limit,
 * no links, auto-mute); mute per player is the client's. Nothing is stored
 * beyond the last lines of each room, in memory, gone when the room closes.
 * An addition inside protocol v2: older pages ignore the new server messages.
 */

/** Longest typed line, in characters (code points) after cleaning. */
export const CHAT_MAX = 120;
/** Lines a room keeps (and sends to a newcomer). */
export const CHAT_HISTORY = 50;

/** Quick-chat presets: sent by index, need no moderation. Append only (the index is the wire value). */
export const QUICK_PHRASES = ['gl hf', 'gg', 'nice!', 'one more?', 'so close!', 'thanks!', 'wow', 'brb'] as const;
/** Emotes that pop over the sender's seal. Append only. */
export const EMOTES = [
  { id: 'wave', glyph: '👋', label: 'Wave' },
  { id: 'laugh', glyph: '😂', label: 'Laugh' },
  { id: 'fire', glyph: '🔥', label: 'Fire' },
  { id: 'heart', glyph: '❤️', label: 'Heart' },
] as const;

/**
 * What a room allows: 'typed' (typed lines + quick chat), 'quick' (presets and
 * emotes only), 'off' (nothing). Public rooms follow SEAL_RACE_CHAT_PUBLIC; a
 * private room's host can switch typing off (quick chat stays); SEAL_RACE_CHAT=0
 * turns all of it off.
 */
export type ChatMode = 'typed' | 'quick' | 'off';

/** System lines the server adds. 'moved-in': players from a smaller room arrived (merge). */
export type ChatSys = 'joined' | 'left' | 'merged' | 'moved-in' | 'typing-off' | 'typing-on';

export interface ChatLine {
  /** Unique per server process (ids never collide across rooms, so merged histories keep them). */
  id: number;
  /** Sender's player id ('' for a system line). */
  from: string;
  /** Sender's name (system lines: the player the line is about, if any). */
  name: string;
  /** Typed text (already filtered and masked), or '' for presets, emotes and system lines. */
  text: string;
  /** A quick-chat preset (index into QUICK_PHRASES). */
  q?: number;
  /** An emote (index into EMOTES). */
  e?: number;
  sys?: ChatSys;
  /** System lines: how many players (moved-in). */
  n?: number;
  /** CHAIN (v3): the line's room sequence number (the chat record's `seq`), on a server with Race on Kaspa on. */
  seq?: number;
  /** CHAIN (v3): the dot: pending until Kaspa accepts the line's record, 'none' when it will not be recorded. */
  chain?: 'pending' | 'landed' | 'none';
  /** CHAIN (v3): the record's txid once relayed (the dot's link). */
  tx?: string;
}

/** Why a line was not sent (shown to its sender only). */
export type ChatRefusal =
  | 'off' | 'typing-off' | 'in-race' | 'empty' | 'too-long' | 'rate' | 'muted' | 'duplicate' | 'blocked' | 'link' | 'address' | 'seed'
  /** CHAIN (v3): every line is a Kaspa transaction; without a deposit (or a sponsored coin past 10 lines) chat is read-only. */
  | 'top-up';

export const CHAT_REFUSAL_TEXT: Readonly<Record<ChatRefusal, string>> = {
  off: 'Chat is off right now.',
  'typing-off': 'Typed chat is off in this room. Quick chat still works.',
  'in-race': 'Chat opens again after the race.',
  empty: 'Type something first.',
  'too-long': `Keep it under ${CHAT_MAX} characters.`,
  rate: 'Slow down a little.',
  muted: 'You are muted for a while for spamming.',
  duplicate: 'You just said that.',
  blocked: 'Not sent: that language is not allowed here.',
  link: 'Not sent: links are not allowed in chat.',
  address: 'Not sent: wallet addresses are not allowed in chat.',
  seed: 'Not sent. Never share your seed phrase or private key with anyone.',
  'top-up': 'Top up to chat: every message is a Kaspa transaction.',
};

/** The text a line shows (presets and emotes resolved). */
export function chatLineText(l: ChatLine): string {
  if (l.q !== undefined) return QUICK_PHRASES[l.q] ?? '';
  if (l.e !== undefined) return EMOTES[l.e]?.glyph ?? '';
  return l.text;
}
