/**
 * Race on Kaspa wire types: the `/play/deposit*` and
 * `/play/shop/cell` HTTP bodies and the protocol v3 socket messages. Everything here is additive: a server with
 * `SEAL_RACE_ON_CHAIN` off never sends these, and a v2 page never sees them.
 *
 * Amounts in sompi travel as decimal strings (u64 does not fit a JSON number safely).
 */
import type { ChainTxWire } from './chain/tx.ts';

/** Protocol v3: a socket must be signed in (`auth`) before `queue` / `create` / `join` when the server requires a wallet. */
export const PROTOCOL_VERSION_CHAIN = 3;

/** What the chain side of this server offers (`GET /play/config` → `chain`). Absent or `enabled: false` = off. */
export interface ChainConfigWire {
  enabled: boolean;
  /** No queue / create / join without a session. */
  walletRequired: boolean;
  /** The server's current rung of the ladder: 0 = every move a transaction (default), else 1 000 / 3 000 / 6 000 / 12 000 ms windows. */
  cadenceMs: number;
  /** The Seal Race lane id (KIP-21 subnetwork, 40 hex) records go in; absent = native (the lane switch is off). */
  lane?: string;
  /** The game's minimum deposit, sompi. */
  depositMinSompi: string;
  minKeepSompi: string;
  raceGateSompi: string;
  /** The deposit template hash (RaceDeposit build), for the client to check it binds the same build. */
  templateHash: string;
  /** Sponsored first races are on (and not yet used up or halted). */
  sponsor: boolean;
  /** Coins a deposit may have (absent = 1). */
  depositCoinsMax?: number;
}

/** GET /play/deposit/params (Bearer). */
export interface DepositParamsWire {
  /** The node's current virtual DAA score. */
  daaScore: string;
  /** The expiry to put in a new deposit's state (daaScore + 864 000). */
  expiryDaa: string;
  depositMinSompi: string;
  minKeepSompi: string;
  raceGateSompi: string;
  templateHash: string;
  network: string;
}

export type DepositStateName = 'pending' | 'live' | 'closing' | 'refunded' | 'swept' | 'failed';

/** One deposit as the server knows it (`POST /play/deposit` answer, `GET /play/deposit` rows, the `deposit` message). */
/** `POST /play/deposit/find`: a deposit paid without a known txid, looked for at its address (registered when found). */
export type DepositFindWire = { found: false } | { found: true; txid: string; deposit: DepositWire };

export interface DepositWire {
  /** The deposit's P2SH address. */
  address: string;
  state: DepositStateName;
  /** Coin 0's current coin (`txid:index`), or null before the funding is seen / after it closed. */
  coin: string | null;
  /** Every open coin's value, summed (a deposit is up to 3 coins at one address). */
  valueSompi: string;
  /** The deposit's open coins (each its own chain of records; withdraw, reclaim and refund go coin by coin). */
  coins?: DepositCoinWire[];
  /** About how many every-move races it still covers (the coins above their floors). */
  racesLeft: number;
  /** Funded by the sponsor (owner = the sponsor: nothing can reach the player). */
  sponsored: boolean;
  expiryDaa: string;
  /** The session key (x-only hex) this deposit's records are signed with. */
  sessionPk: string;
  /** The owner's key (x-only hex): the player's, or the sponsor's for a sponsored deposit (every refund goes there). */
  ownerPk?: string;
  depositId: string;
  /** The transaction that closed it (withdraw, reclaim, refund), when closed. */
  closedTxid: string | null;
}

/** One coin of a deposit: its funding output index, its current coin, its value. */
export interface DepositCoinWire {
  slot: number;
  coin: string;
  valueSompi: string;
  /** Its withdraw or refund is on the way (it takes no more records). */
  closing: boolean;
}

/** POST /play/deposit { txid, depositId, sessionPk, expiryDaa } (Bearer). */
export interface DepositRegisterBody {
  /** The wallet payment that funded the deposit. */
  txid: string;
  depositId: string;
  sessionPk: string;
  expiryDaa: string;
}

/** POST /play/deposit/sponsored { sessionPk, depositId } (Bearer): the sponsor funds a coin for this address's first race. */
export interface SponsoredBody {
  sessionPk: string;
  depositId: string;
}

/** One unsigned `reclaim` (one coin): the transaction (wire form), the owner's P2PK inputs to sign, its fee. */
export interface ReclaimWire {
  tx: ChainTxWire;
  signInputs: number[];
  feeSompi: string;
  txid: string;
  /** The coin's value it returns. */
  valueSompi: string;
}

/**
 * POST /play/deposit/owner-refund { address } (Bearer): "Get it back now", one unsigned `reclaim` per coin for the
 * player's wallet to sign (shown as one action). Each reclaim after the first is funded by the previous one's change,
 * so they chain; the first coin's fields are repeated at the top level.
 */
export interface OwnerRefundWire extends ReclaimWire {
  reclaims: ReclaimWire[];
  /** Every coin's value, summed. */
  totalSompi: string;
}

/** GET /play/shop/cell: the current Shop cell(s) and catalogue version. */
export interface ShopCellWire {
  /** `txid:index` of each live Shop cell of lineage S. */
  cells: { outpoint: string; valueSompi: string }[];
  /** The catalogue version (from the last `KG 01 0C` record). */
  version: number;
  /** The Shop lineage id S of this network (hex). */
  shopId: string;
  /** The catalogue state (132 bytes hex: version, admin key, prices, bundles), when the server knows it: the tab builds the Shop program from it. */
  catalogue?: string;
  /** The fund address the Shop pays (this network's build). */
  fundAddress?: string;
}

/** A Locker as the server reads it from chain (`/play/me` owned items with the Shop contract on). */
export interface LockerWire {
  /** `txid:index` of the Locker's current cell. */
  outpoint: string;
  /** Owned flags, 32 of 0/1 (slot = item code). */
  owned: number[];
  /** The Locker's lineage id K (hex). */
  id?: string;
  /** The Locker's value, sompi (2 KAS unless topped up). */
  valueSompi?: string;
}

/** Per seat in `RaceResults.rows[].chain`: what this racer's records did (information only, never a penalty). */
export interface ChainResultWire {
  /** Record transactions relayed for this race. */
  tx: number;
  /** Moves recorded. */
  moves: number;
  /** Fees of those records, sompi. */
  feeSompi: string;
  /** Average submit → accepted, ms (0 = none landed yet). */
  avgMs: number;
  /** The server's input log against the recorded moves: true = all match; a number = how many did not. */
  matched: true | number;
  /** The race was sponsored. */
  sponsored?: boolean;
}

/** The race's chain id (16 random bytes, hex) and the batch window, given with `raceLoad` (`RaceInfo.chain`). */
export interface RaceChainWire {
  raceId: string;
  /** The room's rung: 0 = every move its own record, else the window in ms (1 000 / 3 000 / 6 000 / 12 000). */
  cadenceMs: number;
  /** The lane records go in (absent = native). */
  lane?: string;
  /** This seat cannot record (no deposit, or below the gate): the race goes on unrecorded for it. */
  paused?: boolean;
}

/** Chat line chain state (`ChatLine.chain`): the dot. */
export type ChatChainState = 'pending' | 'landed' | 'none';

/** 'emote': an emote record (`KG 01 0D`): the seqs are in its payload. */
export type ChainTxKind = 'batch' | 'chat' | 'emote' | 'refund';

/** Why the server did not relay a transaction (`chainAck.reason`). */
export type ChainRefusal =
  | 'off' | 'signin-required' | 'no-deposit' | 'bad-tx' | 'not-your-coin' | 'bad-shape' | 'bad-payload' | 'wrong-race' | 'wrong-line'
  | 'wrong-emote' | 'rate' | 'queue-full' | 'node-down' | 'rejected' | 'sponsor-chat-limit';
