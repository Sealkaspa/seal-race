/**
 * Which races count for wins and podiums (the Wins board and the win badges).
 *
 * Counting every race with 2 human seats let one person farm wins alone, with a second idle tab
 * in a private room with no bots. The rule now, kept simple so nothing needs watching:
 *
 *   A race is RANKED only when
 *     1. it ran in a public room (Quick Race): private rooms pick their own field (friends, 0 bots, any tabs), and
 *     2. at least 2 of its humans COMPETED, from at least 2 different networks.
 *   A human COMPETED when they were signed in, still in the room at the end, sent at least MIN_INPUTS inputs, and were
 *   driven by the AFK autopilot for less than half of the race.
 *   "Network" = the IPv4 address, or the /64 of an IPv6 address (one home or phone line has a whole /64).
 *
 *   In a ranked race, only a human who competed is credited a win or podium.
 *
 * Every other race still records what it records today for a signed-in racer who was not auto-driven: races played,
 * coins, air coins, storms and best times. Only wins and podiums need real competition.
 */
import { COUNTDOWN_TICKS } from '@kasseal/seal-race-sim';
import type { RaceState } from '@kasseal/seal-race-sim';

/** A racer presses keys all race long; an idle tab sends none. Low enough that nobody real misses it. */
export const MIN_INPUTS = 5;
/** Different networks among the competitors of a ranked race. */
export const MIN_NETWORKS = 2;

/** One human of a finished race, as the room knows them at the end. */
export interface CompetitorRef {
  seat: number;
  address: string | null;
  /** The socket's IP at the end of the race; null when the player left the room. */
  ip: string | null;
  /** Inputs the server applied for this seat in this race. */
  inputs: number;
}

/** The network an IP belongs to: IPv4 as is, IPv6 by its /64 (IPv4-mapped IPv6 counts as IPv4). */
export function ipNetwork(ip: string): string {
  let s = ip.trim().toLowerCase();
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return s;
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return mapped[1]!;
  // a trailing dotted IPv4 part is two groups
  let tail = '';
  const dotted = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const b = dotted[1]!.split('.').map(Number);
    tail = `:${((b[0]! << 8) | b[1]!).toString(16)}:${((b[2]! << 8) | b[3]!).toString(16)}`;
    s = s.slice(0, dotted.index) + tail;
  }
  const [head, rest] = s.includes('::') ? s.split('::', 2) as [string, string] : [s, null];
  const hs = head === '' ? [] : head.split(':');
  const rs = rest === null || rest === '' ? [] : rest.split(':');
  const groups = rest === null ? hs : [...hs, ...Array<string>(Math.max(0, 8 - hs.length - rs.length)).fill('0'), ...rs];
  const first = groups.slice(0, 4).map((g) => (Number.parseInt(g || '0', 16) || 0).toString(16));
  while (first.length < 4) first.push('0');
  return `${first.join(':')}::/64`;
}

/** The human competed (see the rule above). */
export function competed(h: CompetitorRef, state: RaceState): boolean {
  if (h.address === null || h.ip === null || h.inputs < MIN_INPUTS) return false;
  const seal = state.seals[h.seat];
  if (!seal) return false;
  const raceTicks = Math.max(1, state.tick - COUNTDOWN_TICKS);
  return seal.autoTicks * 2 < raceTicks;
}

/** The seats credited wins and podiums in this race (empty when the race is not ranked). */
export function rankedSeats(isPublic: boolean, humans: readonly CompetitorRef[], state: RaceState, minHumans: number): Set<number> {
  if (!isPublic) return new Set();
  const real = humans.filter((h) => competed(h, state));
  if (real.length < Math.max(2, minHumans)) return new Set();
  if (new Set(real.map((h) => ipNetwork(h.ip!))).size < MIN_NETWORKS) return new Set();
  return new Set(real.map((h) => h.seat));
}
