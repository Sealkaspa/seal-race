/**
 * A stand-in for ServerRace that ends after a fixed time and runs no sim: the
 * matchmaking tests and the arrival simulation care about rooms and timers,
 * not physics, and simulate hours of play in seconds with it.
 */
import type { NetRaceSetup, RaceResults, ResultRow } from '@kasseal/seal-race-net';
import type { RaceFactory } from '../src/rooms.ts';
import type { ServerRace, SeatInfo, SubmitResult } from '../src/race.ts';

export class StubRace {
  readonly id: number;
  readonly setup: NetRaceSetup;
  readonly startAt: number;
  readonly endAt: number;
  readonly humanLog: [number, number, number][] = [];
  readonly state = { seals: [] as { trainHeld: boolean }[] };
  private now = 0;

  constructor(id: number, setup: NetRaceSetup, startAt: number, durMs: number) {
    this.id = id;
    this.setup = setup;
    this.startAt = startAt;
    this.endAt = startAt + durMs;
    for (let i = 0; i < setup.seats; i++) this.state.seals.push({ trainHeld: false });
  }

  get finished(): boolean {
    return this.now >= this.endAt;
  }

  advance(now: number): number {
    this.now = now;
    return 0;
  }

  flush(): null {
    return null;
  }

  submit(_seat: number, _seq: number, _tick: number, _code: number, _now: number): SubmitResult {
    return 'ok';
  }

  inject(): void {}

  snapshot(): never {
    throw new Error('stub race has no snapshot');
  }

  results(raceNo: number, seats: readonly SeatInfo[]): RaceResults {
    const rows: ResultRow[] = [];
    for (let seat = 0; seat < this.setup.seats; seat++) {
      const info = seats.find((x) => x.seat === seat);
      rows.push({
        place: seat + 1, seat, name: info?.name ?? `Bot ${seat}`, id: info?.id ?? null, isBot: this.setup.bots.includes(seat),
        finishTick: 5_000 + seat, timeMs: 90_000 + seat, fish: 0, loadout: info?.loadout ?? null, dnf: false, auto: false, splitsMs: [],
      });
    }
    return { raceNo, track: this.setup.track, finishHash: 'stub', endTick: 6_000, rows };
  }
}

/** A race factory whose races last `durMs` (or `dur()` per race). */
export function stubRaces(dur: number | (() => number) = 90_000): RaceFactory {
  return (id, setup, startAt) => new StubRace(id, setup, startAt, typeof dur === 'number' ? dur : dur()) as unknown as ServerRace;
}
