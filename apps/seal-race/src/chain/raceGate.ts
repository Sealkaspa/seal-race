/**
 * Is this race recorded on Kaspa? Pure, so the tests can walk the reload case: the server's `raceLoad` can arrive
 * (about 300 ms after the socket opens) before the tab has picked up its deposit again (`/play/deposit`), so a race
 * marked off for "no deposit" is turned back on once the deposit is in, if the server still records this seat.
 */
import type { RaceChain } from './state.ts';

export type OffWhy = NonNullable<RaceChain['offWhy']>;

export interface GateInput {
  /** The game server's node (true) or the in-page fake chain. */
  serverRoute: boolean;
  /** The server's `RaceInfo.chain` for this seat (absent: the server records nothing). */
  chain?: { paused?: boolean } | undefined;
  /** The tab holds a deposit that can pay for a race. */
  depositReady: boolean;
  otherTab: boolean;
}

export function raceGate(g: GateInput): { live: true } | { live: false; why: OffWhy } {
  if (g.serverRoute && !g.chain) return { live: false, why: 'server' };
  if (g.serverRoute && g.chain?.paused) return { live: false, why: 'sit-out' };
  if (g.otherTab) return { live: false, why: 'other-tab' };
  if (!g.depositReady) return { live: false, why: 'no-deposit' };
  return { live: true };
}

/** The deposit arrived after the race was loaded: turn the race back on? (Only an unfinished race that was off for want of the deposit.) */
export function shouldRevive(race: RaceChain | null, g: GateInput): boolean {
  return !!race && race.off && !race.ended && race.offWhy === 'no-deposit' && raceGate(g).live;
}
