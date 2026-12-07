/**
 * Lobby data shared by the lobby scene, the lobby overlay and the net layer.
 *
 * A lobby holds up to 10 people (a room = SEATS). Each has a loadout, synced
 * through the lobby state, so cosmetics can be added later without touching
 * the scene: bodyColor tints the teal body only, head / neck / face name a
 * model hung on the seal's anchors (render/seal/attach.ts), trail colours the
 * boost trail and emote names a gesture. null = the default.
 */
import type { TrackId } from '../store';
import { BODY_COLOR_HEX } from '@kasseal/seal-race-net'; // IDENTITY

/**
 * Every field is an id string, checked by the room server against its
 * allowlist (docs/NET_PROTOCOL.md). 'none' / the default id = nothing.
 */
export interface Loadout {
  /** Body tint id: teal (the model's own), arctic, coral, violet, midnight. Never touches the face or belly. */
  bodyColor: string;
  /** Model on the head anchor (beanie, crown); 'none' = nothing. */
  head: string;
  /** Model on the neck anchor (scarf); 'none' = nothing. */
  neck: string;
  /** Wrap item over the body (puffer jacket), swapped with the seal model; 'none' = nothing. */
  body: string;
  /** Model on the face anchor (goggles); 'none' = nothing. */
  face: string;
  /** Boost trail colour id; 'teal' = the teal/gold default. */
  trail: string;
  /** Idle gesture id; 'wave' = the default wave. */
  emote: string;
}

export const DEFAULT_LOADOUT: Readonly<Loadout> = Object.freeze({
  bodyColor: 'teal', head: 'none', neck: 'none', body: 'none', face: 'none', trail: 'teal', emote: 'wave',
});

/** Body colour ids with the hex the renderer tints with (null = the model's own teal, untinted). */
export const BODY_COLORS: readonly { id: string; name: string; hex: string | null }[] = [
  { id: 'teal', name: 'Teal', hex: null },
  { id: 'arctic', name: 'Arctic', hex: '#bfe3ff' },
  { id: 'coral', name: 'Coral', hex: '#ff8a6c' },
  { id: 'violet', name: 'Violet', hex: '#9b7bff' },
  { id: 'midnight', name: 'Midnight', hex: '#34507e' },
];

/** The colours a player can pick (three for now). The others stay valid for bots and old saves. */
export const PICKABLE_COLORS: readonly string[] = ['teal', 'coral', 'violet'];

/** Tint for a body colour id (also accepts a raw #hex); null = no tint. */
export function bodyHex(id: string | null | undefined): string | null {
  if (!id) return null;
  if (id.startsWith('#')) return id;
  const c = BODY_COLORS.find((b) => b.id === id);
  return c ? c.hex : BODY_COLOR_HEX[id] ?? null; // IDENTITY: shop colours (BODY_COLOR_HEX) after the free ones
}

/** Trail colour id → [main, edge] colours (teal/gold default). */
export function trailColors(id: string | null | undefined): [string, string] {
  switch (id) {
    case 'gold': return ['#ffc56b', '#fff1cf'];
    case 'violet': return ['#9b7bff', '#ffc56b'];
    case 'coral': return ['#ff8a6c', '#ffc56b'];
    default: return ['#22d8c4', '#ffc56b'];
  }
}

export interface LobbyPlayer {
  id: string;
  name: string;
  /** Join order in the room (0 = first). The local player is always drawn on the centre pedestal. */
  slot: number;
  ready: boolean;
  host: boolean;
  /** Round-trip time in ms, null = unknown (offline or not measured yet). */
  ping: number | null;
  loadout: Loadout;
  /** A test bot (offline lobby only). */
  bot?: boolean;
}

/** offline = a local lobby (no server); connecting; open = in a server room; closed = left or failed. */
export type LobbyStatus = 'offline' | 'connecting' | 'open' | 'closed';
export type LobbyPhase = 'lobby' | 'countdown' | 'race' | 'post';
/**
 * Room / matchmaking errors the lobby shows as a card. busy = the server's rate limit (too many tries),
 * cooldown = the Quick Race cool-down after repeated leaves at the start, server-full = no room slots.
 */
export type LobbyError = 'full' | 'closed' | 'expired' | 'host-left' | 'unreachable' | 'name' | 'busy' | 'cooldown' | 'server-full' | null;

/** private = an invite room with a host; public = a Quick Race room (no host); offline / local = no server. */
export type RoomKind = 'private' | 'public';

/** Server phase of a public room (MATCHMAKING_PLAN 3.1). */
export type PubPhase = 'filling' | 'locked' | 'loading' | 'racing' | 'intermission';

/** The public-room block, with times already in this page's Date.now() ms. */
export interface PubInfo {
  phase: PubPhase;
  /** When the race starts (Date.now() ms). */
  startAt: number;
  /** No joins after this (Date.now() ms). */
  lockAt: number;
  humans: number;
  votes: Record<TrackId, number>;
  /** The track the next race runs on (the vote leader between races). */
  nextTrack: TrackId;
  /** Humans who pressed Start now. */
  startNow: number;
  /** When Start now may show (Date.now() ms; Infinity = not offered). */
  skipAt: number;
  /** The track vote is open until (Date.now() ms; 0 = no vote). */
  voteUntil: number;
  /** Did I press Start now / which track did I vote (server's word if it sends it, else local). */
  startNowMine: boolean;
  myVote: TrackId | null;
}

/** One finisher of the last race, as the lobby shows it after the race. */
export interface LobbyResult {
  place: number;
  name: string;
  /** Party player id, or null for a bot that filled a seat. */
  playerId: string | null;
  timeS: number | null;
  /** Did not finish (the race ended by the finish window or the hard cap; NET). */
  dnf?: boolean;
}

export interface LobbySnapshot {
  status: LobbyStatus;
  code: string | null;
  inviteUrl: string | null;
  youId: string;
  hostId: string;
  players: LobbyPlayer[];
  track: TrackId;
  fillBots: boolean;
  /** Private rooms and the offline lobby: the host's bot count 0..9 (lobby/bots.ts). Public rooms: unused. */
  bots: number;
  phase: LobbyPhase;
  /** performance.now() time the 3-2-1 countdown reaches GO (phase 'countdown'). */
  countdownAt: number;
  seed: number;
  error: LobbyError;
  lastResults: LobbyResult[] | null;
  /** Room kind (private for the local backends). */
  kind?: RoomKind;
  /** Public rooms only. */
  pub?: PubInfo | null;
}

/** Seats per room = pedestals in the lobby (the sim's SEATS, NET's MAX_PLAYERS). */
export const LOBBY_SIZE = 10;
export const NAME_MIN = 3;
export const NAME_MAX = 16;

/** Display-name rule: 3-16 characters, letters, digits, space, - _ . */
export function cleanName(raw: string): string {
  return raw.replace(/[^\p{L}\p{N} _.-]/gu, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
}
export function nameOk(name: string): boolean {
  const n = cleanName(name);
  return n.length >= NAME_MIN && n.length <= NAME_MAX && n === name.trim();
}
