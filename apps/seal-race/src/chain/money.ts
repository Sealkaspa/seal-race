/**
 * Deposit math for Race on Kaspa (any deposit from 0.5 KAS up plus the network fee; the
 * 0.12 KAS floor per coin; every move its own transaction, ~0.17 KAS a race). Pure, all in sompi (bigint). Every cost
 * constant and the race gate come from the shared chain library (`@kasseal/seal-race-net/chain`, budget.ts), the same
 * numbers the game server's gate reads; a deposit is up to 3 coins at one address.
 */
import {
  DEPOSIT_COINS_MAX, DEPOSIT_MIN, EXPIRY_DAA_DEFAULT, EXPIRY_MARGIN_DAA, MIN_KEEP as LIB_MIN_KEEP, RACE_COST_ESTIMATE, RECORD_FEE_CAP as LIB_RECORD_FEE_CAP,
  RECORD_FEE_ESTIMATE, WITHDRAW_FEE_MEASURED, canRaceCoins, coinsFor, floorsOf, fundingFeeEstimate, racesLeftOf, raceGateFor, spendableOf, splitDeposit,
} from '@kasseal/seal-race-net/chain';

export { DEPOSIT_COINS_MAX, canRaceCoins, coinsFor, floorsOf, fundingFeeEstimate, racesLeftOf, raceGateFor, spendableOf, splitDeposit };

export const SOMPI_PER_KAS = 100_000_000n;
/** The smallest deposit. There is no maximum. */
export const MIN_DEPOSIT = DEPOSIT_MIN;
/** The contract's MIN_KEEP: a record never takes a coin below this. */
export const MIN_KEEP = LIB_MIN_KEEP;
/** The contract's cap on a record's fee. */
export const RECORD_FEE_CAP = LIB_RECORD_FEE_CAP;
/** What the budget counts per record (the measured one-move and chat records, rounded up). */
export const RECORD_FEE = RECORD_FEE_ESTIMATE;
/** What Withdraw pays miners per coin (measured). */
export const WITHDRAW_FEE = WITHDRAW_FEE_MEASURED;
/** One every-move race (~70 records): 0.168 KAS. */
export const RACE_COST = RACE_COST_ESTIMATE;
/** Moves a second in an average race (~70 in ~93 s), for the budget of every-move mode. */
export const MOVES_PER_SECOND = 0.8;
/** A deposit expires 24 h after it is made (10 blocks a second). */
export const EXPIRY_DAA = Number(EXPIRY_DAA_DEFAULT);
/** The tab stops using a coin 1 h before its expiry. */
export const RETIRE_BEFORE_DAA = Number(EXPIRY_MARGIN_DAA);
/** The suggested deposit on the card (1 KAS; three coins from here). */
export const SUGGESTED_DEPOSIT = 100_000_000n;

export function kasToSompi(kas: number): bigint {
  return BigInt(Math.round(kas * 1e8));
}

/** "0.5", "1.25", "0.0022": what the player typed, read as sompi; null when it is not an amount. */
export function parseKas(text: string): bigint | null {
  const t = text.trim().replace(',', '.');
  const m = /^(\d{0,9})(?:\.(\d{0,8}))?$/.exec(t);
  if (!m || (m[1] === '' && (m[2] ?? '') === '')) return null;
  return BigInt(m[1] || '0') * SOMPI_PER_KAS + BigInt((m[2] ?? '').padEnd(8, '0') || '0');
}

/**
 * KAS for people: 2 decimals from 0.01 KAS up (0.29, 0.07, 12.5), 4 below (0.0022), trailing zeros dropped.
 */
export function fmtKas(sompi: bigint): string {
  const neg = sompi < 0n;
  const v = neg ? -sompi : sompi;
  const digits = v >= 1_000_000n || v === 0n ? 2 : 4;
  const unit = 10n ** BigInt(8 - digits);
  const r = (v + unit / 2n) / unit;
  const whole = r / 10n ** BigInt(digits);
  const frac = (r % 10n ** BigInt(digits)).toString().padStart(digits, '0').replace(/0+$/, '');
  return `${neg ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/** Why a deposit amount cannot be used, or null. */
export function depositProblem(sompi: bigint | null): string | null {
  if (sompi === null) return 'Enter an amount in KAS';
  if (sompi < MIN_DEPOSIT) return 'At least 0.5 KAS';
  return null;
}

/** What the wallet will show for a deposit: the amount plus its own network fee (about: the coins' storage mass). */
export const walletDebit = (sompi: bigint, coins: number = coinsFor(sompi)): bigint => sompi + fundingFeeEstimate(sompi, coins);

/** The part of a coin records may still spend. */
export const spendable = (value: bigint): bigint => (value > MIN_KEEP ? value - MIN_KEEP : 0n);

/** One more record fits above the floor. */
export const canRecord = (value: bigint, fee: bigint = RECORD_FEE): boolean => value - fee >= MIN_KEEP;

/**
 * The race gate (shared with the server): the coins above their floors cover one every-move race. One coin: 0.288 KAS
 * ("about 0.29"); a value alone counts as one coin. "Top up to race" shows below it.
 */
export const canRace = (value: bigint | readonly bigint[]): boolean => canRaceCoins(typeof value === 'bigint' ? [value] : value);

/** The gate for a deposit of `coins` coins (the Top up prompt's number). */
export const gateFor = (coins: number): bigint => raceGateFor(coins);

/** About how many more every-move races the deposit covers (its coins above their floors). */
export const racesLeft = (value: bigint | readonly bigint[]): number => racesLeftOf(typeof value === 'bigint' ? [value] : value);

/**
 * What a new deposit of `amount` covers: its coins, the floors that stay in it, about how many races. `coins` overrides
 * the split: a real wallet's ordinary send pays ONE coin (testnet-10: fee about 0.002 KAS, 1 KAS about 5 races).
 */
export function depositPlan(amount: bigint, coinsOverride?: number): { coins: number; floors: bigint; races: number; fee: bigint } {
  const coins = coinsOverride ?? coinsFor(amount);
  return { coins, floors: floorsOf(coins), races: racesLeftOf(splitDeposit(amount, coins)), fee: fundingFeeEstimate(amount, coins) };
}

/** How many records the coin can still pay. */
export const recordsLeft = (value: bigint, fee: bigint = RECORD_FEE): number => Number(spendable(value) / fee);

/** What Withdraw sends back (the coin less its fee). */
export const refundOf = (value: bigint): bigint => (value > WITHDRAW_FEE ? value - WITHDRAW_FEE : 0n);

/**
 * The step on the ladder the deposit can pay for (widening, on the ladder): the server's step
 * (0 = every move, else a window) unless the deposit cannot pay its records to the end of the race; then the next
 * step down: 1 s, 3 s, 6 s, 12 s.
 */
export function windowFor(spendableSompi: bigint, fee: bigint, msLeft: number, baseMs: number): number {
  for (const w of [0, 1_000, 3_000, 6_000, 12_000]) {
    if (w < baseMs) continue;
    // a window sends nothing without a move and merges a burst: about 80 % of the moves at 1 s (§6.2: ~55–60 of ~70)
    const moves = Math.ceil((msLeft / 1000) * MOVES_PER_SECOND);
    const records = w === 0 ? moves : Math.min(Math.ceil(msLeft / w), Math.ceil(moves * 0.8));
    if (spendableSompi >= BigInt(Math.max(1, records)) * fee) return w;
  }
  return Math.max(baseMs, 12_000);
}

/** A race's expected remaining time for the widening rule: ~93 s typical, never assume less than 20 s. */
export const raceMsLeft = (elapsedMs: number): number => Math.max(20_000, 95_000 - elapsedMs);

/** Two amounts side by side ("needs 0.408, you have 0.4072"): more digits when they would round the same. */
export function fmtKasPair(a: bigint, b: bigint): [string, string] {
  if (fmtKas(a) !== fmtKas(b)) return [fmtKas(a), fmtKas(b)];
  const f = (v: bigint) => (Number(v) / 1e8).toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return [f(a), f(b)];
}

// ------------------------------------------------------------------ can the wallet build the payment? (KIP-9)

/** KIP-9's storage mass parameter C: an output of value v costs C / v grams. */
const STORAGE_C = 1_000_000_000_000n;
/**
 * The node's standard transaction mass is 100,000 g; a wallet refuses to build above it ("Storage mass exceeds
 * maximum"). The check keeps 10 % below it, for the wallet's own fee and rounding.
 */
export const SEND_MASS_LIMIT = 90_000n;
/** About a wallet's fee for a plain payment with `inputs` inputs and two outputs (about 1 sompi a gram), rounded up. */
const sendFee = (inputs: number): bigint => 2_000n + 1_200n * BigInt(inputs);
/** More inputs than this and a wallet compounds first: nothing can be said from here. */
const SEND_INPUTS_MAX = 80;
/** The step of the amounts the card suggests instead (0.01 KAS). */
const SUGGEST_STEP = 1_000_000n;

/**
 * KIP-9 storage mass of a plain transaction (rusty-kaspa `calc_storage_mass`, one storage unit per UTXO):
 * max(0, Σ C/o − |I|·C/mean(I)), or Σ C/o − Σ C/i under the relaxed rule (|O| = 1, |I| = 1, or |O| = |I| = 2).
 */
export function storageMassOf(ins: readonly bigint[], outs: readonly bigint[]): bigint {
  if (outs.some((o) => o <= 0n)) return 1n << 64n; // incomputable: too high
  const harmonic = outs.reduce((a, o) => a + STORAGE_C / o, 0n);
  if (ins.length === 0) return harmonic;
  const relaxed = outs.length === 1 || ins.length === 1 || (outs.length === 2 && ins.length === 2);
  const relief = relaxed ? ins.reduce((a, i) => a + STORAGE_C / i, 0n) : BigInt(ins.length) * (STORAGE_C / (ins.reduce((a, i) => a + i, 0n) / BigInt(ins.length)));
  return harmonic > relief ? harmonic - relief : 0n;
}

/** Whether the wallet can build a payment of the amount from its coins: yes, not enough KAS, or a change Kaspa refuses. */
export type SendFit = { ok: true } | { ok: false; why: 'funds' } | { ok: false; why: 'change'; change: bigint };

/** One way a wallet picks coins: in `order` until the amount and the fee are covered; the change left must be mass-safe. */
function fitIn(order: readonly bigint[], amount: bigint): SendFit | null {
  const ins: bigint[] = [];
  let sum = 0n;
  for (const v of order) {
    ins.push(v);
    sum += v;
    if (ins.length > SEND_INPUTS_MAX) return null;
    const fee = sendFee(ins.length);
    if (sum < amount + fee) continue;
    const change = sum - amount - fee;
    return storageMassOf(ins, change > 0n ? [amount, change] : [amount]) <= SEND_MASS_LIMIT ? { ok: true } : { ok: false, why: 'change', change };
  }
  return { ok: false, why: 'funds' };
}

const ascending = (coins: readonly bigint[]): bigint[] => coins.filter((v) => v > 0n).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * Can a wallet holding `coins` (its UTXO values) pay `amount` to one address? A wallet picks its coins itself (KasWare
 * 0.11: smallest first for the fee estimate on its confirm screen, largest first for the send), so both orders must
 * work. A change below about 0.1 KAS makes the storage mass explode (C / change: 0.0036 KAS is 2.7 million grams) and
 * the wallet cannot build the transaction at all (e.g. 1 KAS from coins of 0.272 + 0.7316 KAS).
 */
export function walletSendFit(coins: readonly bigint[], amount: bigint): SendFit {
  const up = ascending(coins);
  for (const order of [up, [...up].reverse()]) {
    const f = fitIn(order, amount);
    if (f && !f.ok) return f;
  }
  return { ok: true };
}

/**
 * What the card offers instead of an amount the wallet cannot pay: the nearest amounts below and above it (0.01 KAS
 * steps, from `min`) that it can, and the most it can pay at all. null where there is none.
 */
export function sendableNear(coins: readonly bigint[], amount: bigint, min: bigint): { below: bigint | null; above: bigint | null; max: bigint | null } {
  const total = ascending(coins).reduce((a, v) => a + v, 0n);
  const ok = (a: bigint) => walletSendFit(coins, a).ok;
  const down = (from: bigint): bigint | null => {
    for (let a = from, n = 0; a >= min && n < 2_000; a -= SUGGEST_STEP, n++) if (ok(a)) return a;
    return null;
  };
  const first = (amount / SUGGEST_STEP) * SUGGEST_STEP;
  const below = down(first === amount ? amount - SUGGEST_STEP : first);
  let above: bigint | null = null;
  for (let a = first + SUGGEST_STEP, n = 0; a <= total && n < 2_000; a += SUGGEST_STEP, n++) if (a > amount && ok(a)) { above = a; break; }
  return { below, above, max: down((total / SUGGEST_STEP) * SUGGEST_STEP) };
}

/** What the deposit card and the Deposit button say about an amount the wallet cannot pay; null when it can. */
export interface DepositFit {
  /** The wallet's coins summed. */
  total: bigint;
  why: 'funds' | 'change';
  /** The change the wallet would leave ('change'). */
  change: bigint;
  /** Amounts it can pay instead (null: none). */
  below: bigint | null;
  above: bigint | null;
  max: bigint | null;
  /** In words, for the card and the step's problem line. */
  text: string;
}

export function depositFitOf(coins: readonly bigint[] | null, amount: bigint, min: bigint = MIN_DEPOSIT): DepositFit | null {
  if (!coins) return null;
  const fit = walletSendFit(coins, amount);
  if (fit.ok) return null;
  const total = coins.reduce((a, v) => a + (v > 0n ? v : 0n), 0n);
  const near = sendableNear(coins, amount, min);
  const change = fit.why === 'change' ? fit.change : 0n;
  let text: string;
  if (fit.why === 'funds') {
    text = near.max !== null
      ? `Your wallet has ${fmtKas(total)} KAS, not enough for ${fmtKas(amount)} KAS and the network fee. The most you can deposit now is ${fmtKas(near.max)} KAS.`
      : `Your wallet has ${fmtKas(total)} KAS, not enough for a deposit (at least ${fmtKas(min)} KAS and the network fee).`;
  } else {
    const alt = [near.below, near.above].filter((v): v is bigint => v !== null).map((v) => `${fmtKas(v)} KAS`);
    text = `Your wallet cannot send exactly ${fmtKas(amount)} KAS now: its coins would leave ${fmtKas(change)} KAS of change, too small for Kaspa (storage mass), so the wallet cannot build it.`
      + (alt.length ? ` Deposit ${alt.join(' or ')} instead.` : '');
  }
  return { total, why: fit.why, change, ...near, text };
}
