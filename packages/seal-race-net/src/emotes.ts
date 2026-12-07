/**
 * Seal Race emotes (the emote picker): the Heart (the lobby "Kaspa Love" throw), the Fish Snack and the
 * Kaspa Coin Flip. Shared by the game server and the client.
 *
 * Where: the lobby (and its podium view), the race's results screen, and in a race only after the player has crossed
 * the finish line. Never from the countdown to the finish.
 *
 * Back to back: a new emote starts at once, ending the one that plays; every client shows the newest one
 * for that player. No cooldown; the server only drops a flood (EmoteFloodGuard).
 */

export const EMOTE_HEART = 0;
export const EMOTE_FISH = 1;
export const EMOTE_COIN = 2;
export type EmoteId = typeof EMOTE_HEART | typeof EMOTE_FISH | typeof EMOTE_COIN;
export const EMOTE_IDS: readonly EmoteId[] = [EMOTE_HEART, EMOTE_FISH, EMOTE_COIN];

/** How long each emote plays (ms): the heart throw (lobby/heartFx LOVE_SECONDS), the two clips. */
export const EMOTE_MS: Readonly<Record<EmoteId, number>> = { 0: 1800, 1: 1733, 2: 2267 };

export function isEmoteId(e: unknown): e is EmoteId {
  return e === EMOTE_HEART || e === EMOTE_FISH || e === EMOTE_COIN;
}

/** The server's flood guard (per player): about this many emotes a second ... */
export const EMOTE_FLOOD_RATE = 3;
/** ... with this small burst on top. Silent, and never felt in normal play (a quick Fish, Coin, Heart is 3). */
export const EMOTE_FLOOD_BURST = 5;

/**
 * Back to back: a new emote starts at once and the newest one for a player wins; no cooldown. Only a
 * token bucket per player guards the server and the other players against a flood: `take` is false (drop it, silently)
 * when that player's bucket is empty.
 */
export class EmoteFloodGuard<K = string> {
  private readonly buckets = new Map<K, { tokens: number; at: number }>();
  private readonly rate: number;
  private readonly burst: number;

  constructor(rate = EMOTE_FLOOD_RATE, burst = EMOTE_FLOOD_BURST) {
    this.rate = rate;
    this.burst = burst;
  }

  take(key: K, now: number): boolean {
    let b = this.buckets.get(key);
    if (!b) { b = { tokens: this.burst, at: now }; this.buckets.set(key, b); }
    b.tokens = Math.min(this.burst, b.tokens + (Math.max(0, now - b.at) * this.rate) / 1000);
    b.at = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  forget(key: K): void {
    this.buckets.delete(key);
  }
}
