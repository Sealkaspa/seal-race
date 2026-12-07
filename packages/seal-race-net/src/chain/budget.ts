/**
 * Deposit budget and cadence: the numbers the tab and the server share. This file is the one place the cost constants live; the server's race gate, the tab's deposit
 * card, its races-left line and its "Top up to race" prompt all read them from here. Fees are the mass model's figures
 * at the floor feerate (`packages/txbuilder/src/mass.ts`, checked exact against the node on testnet-10 transactions);
 * the chain-lib suite re-measures them from built transactions. Every figure is re-measured on testnet-10.
 */
import { MIN_KEEP, RECORD_FEE_CAP } from './raceDeposit.ts';
import { STORAGE_MASS_PARAMETER } from './deps.ts';

// ---------------------------------------------------------------- measured costs [V mass model]

/** A one-move record (`KG 01 08`, 27-byte payload): 2,331 g compute, 0.002331 KAS at the floor. */
export const RECORD_FEE_ONE_MOVE = 233_100n;
/** A chat record (`KG 01 0B` fingerprint, 47-byte payload): 2,351 g, 0.002351 KAS. */
export const RECORD_FEE_CHAT = 235_100n;
/** One emote (`KG 01 0D`, 15-byte payload): 2,319 g, 0.002319 KAS; a merged burst of 16 (60 bytes) 0.002364. */
export const RECORD_FEE_EMOTE = 231_900n;
/** A withdraw: 2,293 g, 0.002293 KAS. */
export const WITHDRAW_FEE_MEASURED = 229_300n;
/**
 * What the budget counts per record: the measured one-move and chat records rounded up to 0.0024 KAS (a 12-move
 * catch-up record is 0.002364, a 40-move one 0.002448: rare, and the builder prices each record exactly anyway).
 */
export const RECORD_FEE_ESTIMATE = 240_000n;
/**
 * Records per race by mode: every move ~70 (60–80), 1 s windows ~58, 3 s ~31, 6 s ~15,
 * 12 s ~8. The default is every move.
 */
export const RECORDS_PER_RACE: Readonly<Record<CadenceMs, bigint>> = Object.freeze({ 0: 70n, 1000: 58n, 3000: 31n, 6000: 15n, 12000: 8n });
export const RECORDS_PER_RACE_ESTIMATE = RECORDS_PER_RACE[0];
/** One race in every-move mode: 70 × 0.0024 = 0.168 KAS of record fees ("about 0.17 KAS"). */
export const RACE_COST_ESTIMATE = RECORD_FEE_ESTIMATE * RECORDS_PER_RACE_ESTIMATE;

// ---------------------------------------------------------------- coins of a deposit

/**
 * Coins per deposit, at most. A record spends its coin and a child cannot be accepted in the
 * same block as its parent, so one coin records about once every 1.1 s; with every move a transaction (~1 press a
 * second, in bursts) one coin queues. The deposit is paid as up to three RaceDeposit outputs at the same address
 * (same script, one deposit), and the tab sends each move from the next free coin. The contract is unchanged: each
 * coin is spent alone (`record`: one input, one output back to the same script).
 */
export const DEPOSIT_COINS_MAX = 3;
/**
 * Open deposits per player address, at most (the game server's registry). A player may hold a deposit in each browser
 * or device (each tab has its own session key and races on the one it holds); a deposit left in another browser
 * returns by itself 24 h after it was made. A deposit already paid is always recorded again (the same payment), so the
 * tab checks this number BEFORE the wallet opens.
 */
export const DEPOSITS_OPEN_MAX = 4;
/**
 * KIP-9: every output of value v adds C / v grams of storage mass (C = 10^12), so splitting a deposit D into n coins
 * costs n² × C / D grams on the funding transaction: n = 3 from 0.5 KAS is 180,000 g (0.18 KAS at the floor, and above
 * the node's standard transaction mass of 100,000 g [I, rusty-kaspa mempool; to confirm on testnet-10]). The split
 * keeps the coins' share under this budget, leaving room for the wallet's change and inputs.
 */
export const FUNDING_STORAGE_BUDGET = 90_000n;
/** The node's standard transaction mass limit [I]: a transaction above it is not relayed. */
export const STANDARD_TX_MASS = 100_000n;
/** A coin must at least clear the floor and pay one record at the contract's cap. */
export const COIN_MIN = MIN_KEEP + RECORD_FEE_CAP;

/** The KIP-9 storage mass the coin outputs of a deposit add (grams; the wallet's inputs and change aside). */
export function fundingStorageOf(total: bigint, coins: number): bigint {
  if (coins < 1 || total <= 0n) return 0n;
  return splitDeposit(total, coins).reduce((a, v) => a + STORAGE_MASS_PARAMETER / v, 0n);
}

/** Split a deposit evenly into `coins` coins (the remainder on coin 0). */
export function splitDeposit(total: bigint, coins: number): bigint[] {
  const n = BigInt(Math.max(1, coins));
  const each = total / n;
  return Array.from({ length: Number(n) }, (_, i) => (i === 0 ? each + (total - each * n) : each));
}

/** What starts a race on a deposit of `coins` coins: every coin's floor plus one every-move race. */
export function raceGateFor(coins: number): bigint {
  return BigInt(Math.max(1, coins)) * MIN_KEEP + RACE_COST_ESTIMATE;
}

/**
 * How many coins a deposit of `total` gets: the most (up to DEPOSIT_COINS_MAX) whose funding stays within the storage
 * budget and that still leave one every-move race above the floors. 0.5 KAS → 2 coins (80,000 g, about 0.08 KAS of
 * funding fee); from 1 KAS → 3 coins (90,000 g, about 0.09 KAS); below about 0.29 KAS → 1.
 */
export function coinsFor(total: bigint): number {
  for (let n = DEPOSIT_COINS_MAX; n > 1; n--) {
    if (fundingStorageOf(total, n) <= FUNDING_STORAGE_BUDGET && total >= raceGateFor(n) && total / BigInt(n) >= COIN_MIN) return n;
  }
  return 1;
}

/** About what the wallet adds on top for the funding transaction (the coins' storage mass at the floor, plus change). */
export function fundingFeeEstimate(total: bigint, coins: number = coinsFor(total)): bigint {
  return (fundingStorageOf(total, coins) + 2_000n) * 100n;
}

/** The value above the floor records may still spend, summed over the coins. */
export function spendableOf(values: readonly bigint[]): bigint {
  return values.reduce((a, v) => a + (v > MIN_KEEP ? v - MIN_KEEP : 0n), 0n);
}

/** The floors that stay in the deposit while racing (and come back on Withdraw). */
export function floorsOf(coins: number): bigint {
  return BigInt(Math.max(1, coins)) * MIN_KEEP;
}

/**
 * The race gate of the game (server and tab): the coins' value above their floors covers one every-move race. One
 * coin: 0.12 + 0.168 = 0.288 KAS; three: 0.36 + 0.168 = 0.528 KAS.
 */
export function canRaceCoins(values: readonly bigint[]): boolean {
  return values.length > 0 && spendableOf(values) >= RACE_COST_ESTIMATE;
}

/** About how many every-move races the coins still cover. */
export function racesLeftOf(values: readonly bigint[], cadenceMs: CadenceMs = PER_MOVE): number {
  return Number(spendableOf(values) / (RECORD_FEE_ESTIMATE * RECORDS_PER_RACE[cadenceMs]));
}

/** The one-coin gate (kept for single-coin callers: sponsored coins): MIN_KEEP + one every-move race = 0.288 KAS. */
export const RACE_GATE = raceGateFor(1);
/** Chat lines a sponsored coin may carry. */
export const SPONSORED_CHAT_LINES = 10;

/**
 * The fallback ladder: 0 = every move is its own record (the default), then 1 s, 3 s, 6 s
 * and 12 s windows. The server picks a room's rung from its node's measured acceptance and its tx/s cap; the tab may
 * only go further down (a coin's own budget), never above the server's rung.
 */
export const CADENCES_MS = [0, 1_000, 3_000, 6_000, 12_000] as const;
export type CadenceMs = (typeof CADENCES_MS)[number];
/** Every move its own transaction. */
export const PER_MOVE: CadenceMs = 0;
/** More pending records than this on one coin: the tab merges the next windows into one catch-up batch. */
export const MAX_PENDING_RECORDS = 3;

/** May this single coin start a race? (its floor plus one every-move race) */
export function canRace(valueSompi: bigint): boolean {
  return canRaceCoins([valueSompi]);
}

/** May this coin carry one more record (a chat line, a batch)? */
export function canRecord(valueSompi: bigint, fee: bigint = RECORD_FEE_ESTIMATE): boolean {
  return valueSompi - fee >= MIN_KEEP;
}

/** About how many races the coin still covers at a rung (the results line's "about N races left"; default every move). */
export function racesLeft(valueSompi: bigint, cadenceMs: CadenceMs = PER_MOVE): number {
  return racesLeftOf([valueSompi], cadenceMs);
}

/** Every-move rate assumed for the budget: a human presses about 0.75 times a second (60–80 per ~93 s race). */
export const MOVES_PER_SEC_ESTIMATE = 0.75;

/** About how many records the coin still covers. */
export function recordsLeft(valueSompi: bigint, fee: bigint = RECORD_FEE_ESTIMATE): number {
  return valueSompi <= MIN_KEEP ? 0 : Number((valueSompi - MIN_KEEP) / fee);
}

/**
 * The rung for the rest of a race (widening): the server's rung, widened down the ladder (every move → 1 → 3 → 6 → 12 s)
 * while the coin cannot pay one record per window for the time left. With too little even for 12 s windows it still
 * answers 12 s (record what it can, then "Kaspa record paused"); null when the coin cannot pay a single record.
 */
export function windowFor(valueSompi: bigint, msLeft: number, serverCadenceMs: number, fee: bigint = RECORD_FEE_ESTIMATE): CadenceMs | null {
  const left = recordsLeft(valueSompi, fee);
  const ms = Math.max(0, msLeft);
  for (const w of CADENCES_MS) {
    if (w < serverCadenceMs) continue;
    const need = w === 0 ? Math.ceil((ms / 1000) * MOVES_PER_SEC_ESTIMATE) : Math.ceil(ms / w);
    if (need <= left) return w;
  }
  return left > 0 ? 12_000 : null;
}

/** The KAS value of sompi as a short string for the UI ("0.29"). */
export function kasText(sompi: bigint, digits = 2): string {
  const neg = sompi < 0n;
  const v = neg ? -sompi : sompi;
  const scale = 10n ** BigInt(8 - digits);
  const r = (v + scale / 2n) / scale;
  const s = r.toString().padStart(digits + 1, '0');
  return `${neg ? '-' : ''}${s.slice(0, -digits)}.${s.slice(-digits)}`;
}
