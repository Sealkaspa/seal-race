/**
 * Test bots in a private room or the offline practice lobby: the host picks HOW MANY, 0..9. They stand on pedestals in the lobby (after
 * the humans, so the front row fills first) and the race has exactly humans + bots seals. Humans who
 * join take the seats of the most recently added bots; the host's count is kept, so those bots come
 * back if a seat frees. Public Quick Race rooms are not affected (bots fill to 10 at the start).
 *
 * Pure: the lobby store, the backends, the overlay and the tests use it.
 */
import { DEFAULT_LOADOUT, LOBBY_SIZE } from './types.ts';
import type { LobbyPlayer } from './types.ts';

/** The most bots a room can ask for (one seat is always a human's). */
export const MAX_BOTS = LOBBY_SIZE - 1;
/** A new private room and the offline lobby: a full field, as before. */
export const DEFAULT_BOTS = MAX_BOTS;

/** Body colours the bots wear, in turn, so neighbours read apart. */
const BOT_COLORS = ['coral', 'violet', 'arctic', 'midnight', 'teal'];

/** Bots that actually stand / race: the host's count, clamped to the free seats. */
export function effectiveBots(humans: number, bots: number): number {
  const b = Number.isFinite(bots) ? Math.trunc(bots) : 0;
  return Math.max(0, Math.min(b, MAX_BOTS, LOBBY_SIZE - humans));
}

/** Seats of the race: humans + their bots (1..10). */
export function raceSeats(humans: number, bots: number): number {
  return Math.max(1, Math.min(LOBBY_SIZE, humans + effectiveBots(humans, bots)));
}

/** The stepper: one more / one fewer than what stands now, within 0..free seats. */
export function stepBots(humans: number, bots: number, delta: number): number {
  const now = effectiveBots(humans, bots);
  return Math.max(0, Math.min(LOBBY_SIZE - humans, MAX_BOTS, now + delta));
}

/** The bot players that stand on pedestals, after `humans` (slots continue from theirs). */
export function botPlayers(count: number, firstSlot: number): LobbyPlayer[] {
  return Array.from({ length: Math.max(0, count) }, (_, i) => ({
    id: `bot-${i + 1}`,
    name: `Test bot ${i + 1}`,
    slot: firstSlot + i,
    ready: true,
    host: false,
    ping: null,
    bot: true,
    loadout: { ...DEFAULT_LOADOUT, bodyColor: BOT_COLORS[i % BOT_COLORS.length]! },
  }));
}

/** Humans (in join order) followed by the bots that fit. */
export function withBots(humans: readonly LobbyPlayer[], bots: number): LobbyPlayer[] {
  const h = humans.filter((p) => !p.bot);
  const lastSlot = h.reduce((m, p) => Math.max(m, p.slot), -1);
  return [...h, ...botPlayers(effectiveBots(h.length, bots), lastSlot + 1)];
}
