/**
 * The deposit registry and the race gate: which `RaceDeposit` coin each signed-in
 * address races and chats on. The node's UTXO set is the truth for every coin; SQLite keeps only what lets the server
 * find a coin again after a restart (the deposit's parameters and its state).
 *
 * - `register`: the tab paid a deposit with its wallet and tells us the parameters. The server derives the same P2SH
 *   address from the signed-in key, looks for the funding output (mempool or accepted) and answers at once: 'live'
 *   when seen, 'pending' otherwise (the player is queued anyway; nothing waits for the chain). A pending deposit not
 *   seen within `fundingWaitMs` is 'failed'. Any amount from DEPOSIT_MIN up, no maximum.
 * - Nothing is written for a payment the server has not seen paying that address (a txid seen in the mempool could
 *   otherwise be posted first under another address and lock its rightful payer out). A txid whose transaction pays
 *   another address is refused; one not visible yet is an unverified claim held in memory only (a negative id), which
 *   only its own address's payment turns into a row. Rows are unique per (funding_txid, script_address), so even an old
 *   row naming someone else's txid blocks nobody.
 * - Up to DEPOSITS_OPEN_MAX open deposits per address: a player may hold one in each browser or device (each tab has
 *   its own session key; a deposit left in another browser returns by itself after 24 h). The address's ACTIVE deposit
 *   is the one its tab plays with (the tab says which with `use`; a new registration becomes it; else the newest open
 *   one): the race gate, chat and emotes look at it. Records name their own deposit by input 0, so a tab records on the
 *   deposit it holds the key for, whichever is active (a sponsored coin only in the race it was gated for).
 * - Registering is idempotent per payment: the same funding transaction registered again (a lost answer, a retry on a
 *   later visit) is the same deposit, and one that failed (its funding not seen in time) is looked for again. A paid
 *   deposit is therefore never refused for being "another" deposit of the address.
 * - Coins: a deposit is up to DEPOSIT_COINS_MAX (3) RaceDeposit outputs of its funding
 *   transaction at the same address, each its own chain of records (one coin records about once every 1.1 s; the tab
 *   sends each move from the next free coin). Each coin has a head, the newest coin of its chain (pending or
 *   accepted): the relay advances it on every record it relays and moves it back to the coin's last accepted coin
 *   when a pending record is lost. Withdraw, reclaim and the keyless refund close the coins one by one; the deposit is
 *   closed when all of them are. Sponsored deposits have one coin.
 * - Coins are tracked by outpoint, never by address: anyone can pay more coins to a deposit
 *   address, so only the funding outputs (index < DEPOSIT_COINS_MAX) and output 0 of the records the relay itself
 *   relayed for a coin ever become a head. (Extra coins at the address are harmless: they too can only go to miners
 *   or the owner, and the sweep refunds them.)
 * - The race gate (`canRaceCoins`, shared with the tab): the coins' value above their floors covers one every-move
 *   race (one coin: 0.288 KAS; three: 0.528 KAS), and the deposit is more than EXPIRY_MARGIN_DAA (about 1 h) before
 *   its expiry: records still pass the contract after expiry, but the keyless refund may take the coins at any moment
 *   then.
 *
 * Tables: `deposits` (one row per verified deposit), `race_chain` (per race and seat: records, moves, fees, landing;
 * kept 30 days), `deposits_meta` (one-time jobs done).
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  COIN_MIN, DEPOSIT_COINS_MAX, DEPOSITS_OPEN_MAX, DEPOSIT_MIN, EXPIRY_MARGIN_DAA, RACE_GATE, canRaceCoins, canRecord, decodeAddress, depositAddress, depositScript, depositStateProblem, fromHex,
  racesLeftOf, splitDeposit, toHex, xOnlyKeyOfAddress,
} from '@kasseal/seal-race-net/chain';
import type { DepositCoin, DepositState, Outpoint } from '@kasseal/seal-race-net/chain';
import type { DepositStateName, DepositWire } from '@kasseal/seal-race-net';
import type { ChainNode, NodeUtxo } from './node.ts';

/**
 * A funding transaction is unique per deposit address, never on its own: one txid can only ever be registered by the
 * owner whose key the deposit address is derived from, so nobody can take another player's payment by posting its
 * txid first. (Older databases had `funding_txid` UNIQUE by itself; `#migrate` rebuilds such a table.)
 */
const DEPOSITS_TABLE = (name: string) => `CREATE TABLE IF NOT EXISTS ${name} (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  address TEXT NOT NULL, owner_pk TEXT NOT NULL, session_pk TEXT NOT NULL, deposit_id TEXT NOT NULL, expiry_daa TEXT NOT NULL,
  script_address TEXT NOT NULL UNIQUE, funding_txid TEXT NOT NULL, sponsored INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL, created_at INTEGER NOT NULL, closed_txid TEXT, chat_lines INTEGER NOT NULL DEFAULT 0, races INTEGER NOT NULL DEFAULT 0,
  coin TEXT,
  UNIQUE (funding_txid, script_address)
)`;
const DEPOSITS_INDEXES = `
CREATE INDEX IF NOT EXISTS deposits_address ON deposits (address, state);
CREATE INDEX IF NOT EXISTS deposits_state ON deposits (state);
CREATE INDEX IF NOT EXISTS deposits_funding ON deposits (funding_txid);
`;
const DEPOSIT_COLUMNS = 'id, address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, sponsored, state, created_at, closed_txid, chat_lines, races, coin';
const SCHEMA = `
${DEPOSITS_TABLE('deposits')};
CREATE TABLE IF NOT EXISTS deposits_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS race_chain (
  race_id TEXT NOT NULL, seat INTEGER NOT NULL, address TEXT NOT NULL, records INTEGER NOT NULL, moves INTEGER NOT NULL,
  fee_sompi TEXT NOT NULL, landed_avg_ms INTEGER NOT NULL, matched INTEGER NOT NULL, sponsored INTEGER NOT NULL, at INTEGER NOT NULL,
  PRIMARY KEY (race_id, seat)
);
`;

/** One coin of a deposit: funding output `slot` and the records chained on it. */
export interface CoinTrack {
  /** The funding output index (0..DEPOSIT_COINS_MAX-1). */
  readonly slot: number;
  /** Newest coin of this chain (pending or accepted); null until seen, and once closed. */
  head: DepositCoin | null;
  /** Newest accepted coin of this chain. */
  accepted: DepositCoin | null;
  /** The withdraw / reclaim / refund relayed for this coin (it takes no more records). */
  closing: string | null;
  closed: boolean;
}

/** The registry's view of one deposit. */
export class Deposit {
  /** The database row id; negative while the deposit is an unverified claim held in memory only (no row yet). */
  id: number;
  /** The player's (signed-in) address. For a sponsored deposit too; its owner key is then the sponsor's. */
  readonly address: string;
  readonly state: DepositState;
  readonly scriptAddress: string;
  readonly fundingTxid: string;
  readonly sponsored: boolean;
  status: DepositStateName;
  /** When it was registered (or looked for again after a failure: the funding wait starts here). */
  createdAt: number;
  closedTxid: string | null;
  chatLines: number;
  races: number;
  /** The deposit's coins by slot (empty until the funding is seen). */
  coins: CoinTrack[] = [];
  /** txids of the records this server relayed, and the coin slot each continues (their output 0 is its next coin). */
  readonly relayed = new Map<string, number>();

  constructor(o: { id: number; address: string; state: DepositState; scriptAddress: string; fundingTxid: string; sponsored: boolean; status: DepositStateName; createdAt: number; closedTxid: string | null; chatLines: number; races: number }) {
    this.id = o.id;
    this.address = o.address;
    this.state = o.state;
    this.scriptAddress = o.scriptAddress;
    this.fundingTxid = o.fundingTxid;
    this.sponsored = o.sponsored;
    this.status = o.status;
    this.createdAt = o.createdAt;
    this.closedTxid = o.closedTxid;
    this.chatLines = o.chatLines;
    this.races = o.races;
  }

  #first(): CoinTrack {
    if (this.coins.length === 0) this.coins.push({ slot: 0, head: null, accepted: null, closing: null, closed: false });
    return this.coins[0]!;
  }

  /** Coin 0's head (the single-coin view; a sponsored deposit has one coin). */
  get head(): DepositCoin | null {
    return this.coins[0]?.head ?? null;
  }

  set head(c: DepositCoin | null) {
    this.#first().head = c;
  }

  get accepted(): DepositCoin | null {
    return this.coins[0]?.accepted ?? null;
  }

  set accepted(c: DepositCoin | null) {
    this.#first().accepted = c;
  }

  /** Coins still recording (not closing, not closed). */
  live(): CoinTrack[] {
    return this.coins.filter((c) => !c.closed && c.closing === null);
  }

  /** The value of every open coin's head, summed. */
  get value(): bigint {
    return this.coins.reduce((a, c) => a + (c.closed ? 0n : (c.head?.value ?? 0n)), 0n);
  }
}

export class DepositError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'DepositError';
    this.status = status;
    this.code = code;
  }
}

export interface RegisterInput {
  address: string;
  txid: string;
  depositId: string;
  sessionPk: string;
  expiryDaa: string;
}

type Row = Record<string, unknown>;
const OPEN: readonly DepositStateName[] = ['pending', 'live', 'closing'];

/**
 * What a funding txid is known to pay, from a source that sees whole transactions (the Kaspa REST API in production,
 * the fake node locally): the address of each output by index (null for one it cannot name), or null when the source
 * does not know the transaction (yet). Rejects when the source cannot be reached.
 */
export type FundingLookup = (txid: string) => Promise<(string | null)[] | null>;

/** Unverified registrations (funding not seen yet) held in memory at once, over every address. */
export const UNVERIFIED_PENDING_MAX = 256;
/** Unverified registrations that failed, kept in memory for the sweep's late-payment refund (oldest dropped first). */
const UNVERIFIED_FAILED_MAX = 2_000;
/** How long the sweep looks at a failed deposit for a late payment (`failedRecent`). */
const FAILED_RECENT_DAYS = 3;
/** The whole-transaction lookup gets this long before the registration goes on without it. */
const LOOKUP_TIMEOUT_MS = 2_500;

export class DepositRegistry {
  readonly #db: DatabaseSync;
  readonly #node: ChainNode;
  readonly #network: string;
  readonly #clock: () => number;
  readonly #minSompi: bigint;
  readonly #waitMs: number;
  readonly #byId = new Map<number, Deposit>();
  /** Open deposits by script address (the node's notifications name addresses). */
  readonly #byScript = new Map<string, Deposit>();
  /** The node's virtual DAA score at its last read (the expiry gate); null until read. */
  virtualDaa: bigint | null = null;
  /** The deposit each address's tab plays with (by id); absent: the newest open one. */
  readonly #active = new Map<string, number>();
  /** One holder socket per address. */
  readonly #holders = new Map<string, unknown>();
  /** A deposit changed (state, head, value): the server tells its holder (`deposit` message). */
  onChange: ((d: Deposit) => void) | null = null;
  readonly #lookup: FundingLookup | null;
  readonly #verifyTries: number;
  readonly #verifyRetryMs: number;
  /**
   * Unverified registrations: the funding was not seen paying the deposit's address yet, so nothing is in the database
   * (a txid nobody can check is never written down). Each is held in memory under its own (negative) id, only its own
   * address's payment can make it real (`#persist`), and it fails after the funding wait like any pending deposit.
   */
  readonly #unverified = new Map<number, Deposit>();
  #nextTempId = -1;
  /** What the migration of an older database did (for the start-up log); null when there was nothing to do. */
  readonly migrated: { rows: number } | null;

  constructor(db: DatabaseSync, node: ChainNode, network: string, opts: { clock?: () => number; minSompi?: bigint; fundingWaitMs?: number; lookup?: FundingLookup | null; verifyTries?: number; verifyRetryMs?: number } = {}) {
    this.#db = db;
    this.#node = node;
    this.#network = network;
    this.#clock = opts.clock ?? Date.now;
    this.#minSompi = opts.minSompi ?? DEPOSIT_MIN;
    this.#waitMs = opts.fundingWaitMs ?? 60_000;
    this.#lookup = opts.lookup ?? null;
    this.#verifyTries = Math.max(1, opts.verifyTries ?? 3);
    this.#verifyRetryMs = opts.verifyRetryMs ?? 400;
    db.exec(SCHEMA);
    try {
      db.exec('ALTER TABLE deposits ADD COLUMN coin TEXT'); // every coin's head outpoint by slot, `txid:index` joined by ','
    } catch {
      /* already there */
    }
    this.migrated = this.#migrate();
    db.exec(DEPOSITS_INDEXES);
    for (const r of db.prepare(`SELECT * FROM deposits WHERE state IN ('pending', 'live', 'closing')`).all() as Row[]) this.#adopt(this.#rowToDeposit(r));
  }

  /**
   * An older table kept `funding_txid` UNIQUE by itself, so a txid registered under the wrong deposit address (someone
   * else's payment, seen in the mempool and posted first) locked its true owner out. Rebuild it keyed on
   * (funding_txid, script_address), every row and id kept, in one transaction. Null when the table is already new.
   */
  #migrate(): { rows: number } | null {
    const db = this.#db;
    const legacy = (db.prepare(`PRAGMA index_list('deposits')`).all() as Row[]).some((ix) => {
      if (Number(ix['unique']) !== 1) return false;
      const cols = (db.prepare(`PRAGMA index_info('${String(ix['name']).replace(/'/g, "''")}')`).all() as Row[]).map((c) => String(c['name']));
      return cols.length === 1 && cols[0] === 'funding_txid';
    });
    if (!legacy) return null;
    const seqOf = (name: string): number => Number((db.prepare('SELECT seq FROM sqlite_sequence WHERE name = ?').get(name) as Row | undefined)?.['seq'] ?? 0);
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = Number((db.prepare('SELECT COUNT(*) AS n FROM deposits').get() as Row)['n']);
      const seq = seqOf('deposits');
      db.exec('DROP TABLE IF EXISTS deposits_rekey');
      db.exec(DEPOSITS_TABLE('deposits_rekey'));
      db.exec(`INSERT INTO deposits_rekey (${DEPOSIT_COLUMNS}) SELECT ${DEPOSIT_COLUMNS} FROM deposits`);
      const after = Number((db.prepare('SELECT COUNT(*) AS n FROM deposits_rekey').get() as Row)['n']);
      if (after !== before) throw new Error(`deposits migration: ${before} rows before, ${after} after`);
      db.exec('DROP TABLE deposits');
      db.exec('ALTER TABLE deposits_rekey RENAME TO deposits');
      // the id sequence carries on where it was (never reuse the id of a row that once existed)
      db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run('deposits_rekey');
      db.prepare('DELETE FROM sqlite_sequence WHERE name = ?').run('deposits');
      db.prepare('INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)').run('deposits', Math.max(seq, Number((db.prepare('SELECT COALESCE(MAX(id), 0) AS m FROM deposits').get() as Row)['m'])));
      db.exec('COMMIT');
      return { rows: after };
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }

  #rowToDeposit(r: Row): Deposit {
    const state: DepositState = {
      sessionKey: fromHex(String(r['session_pk'])), ownerPk: fromHex(String(r['owner_pk'])), depositId: fromHex(String(r['deposit_id'])), expiryDaa: BigInt(String(r['expiry_daa'])),
    };
    const d = new Deposit({
      id: Number(r['id']), address: String(r['address']), state, scriptAddress: String(r['script_address']), fundingTxid: String(r['funding_txid']),
      sponsored: Number(r['sponsored']) === 1, status: String(r['state']) as DepositStateName, createdAt: Number(r['created_at']),
      closedTxid: r['closed_txid'] === null ? null : String(r['closed_txid']), chatLines: Number(r['chat_lines']), races: Number(r['races']),
    });
    // the stored heads say which record txid continues which coin (the coins themselves come from the node)
    String(r['coin'] ?? '').split(',').forEach((h, slot) => {
      const txid = h.split(':')[0];
      if (txid && txid !== d.fundingTxid) d.relayed.set(txid, slot);
    });
    return d;
  }

  #adopt(d: Deposit): void {
    this.#byId.set(d.id, d);
    this.#byScript.set(d.scriptAddress, d);
    this.#node.watch([d.scriptAddress]);
  }

  #save(d: Deposit): void {
    if (d.id < 0) return; // an unverified claim has no row
    this.#db.prepare('UPDATE deposits SET state = ?, closed_txid = ?, chat_lines = ?, races = ? WHERE id = ?').run(d.status, d.closedTxid, d.chatLines, d.races, d.id);
  }

  /** Parse and check a registration; the state the tab's address must have. */
  parse(input: RegisterInput, ownerPk?: Uint8Array): DepositState {
    const hex = (v: unknown, n: number, what: string): Uint8Array => {
      if (typeof v !== 'string' || !new RegExp(`^[0-9a-f]{${2 * n}}$`).test(v)) throw new DepositError(400, 'bad-request', `${what}: ${n} bytes hex`);
      return fromHex(v);
    };
    if (typeof input.expiryDaa !== 'string' || !/^[1-9][0-9]{0,15}$/.test(input.expiryDaa)) throw new DepositError(400, 'bad-request', 'expiryDaa: a DAA score');
    let owner = ownerPk;
    if (!owner) {
      try {
        owner = xOnlyKeyOfAddress(input.address);
      } catch {
        throw new DepositError(400, 'owner', 'the signed-in address is not a Schnorr P2PK address');
      }
    }
    const state: DepositState = { sessionKey: hex(input.sessionPk, 32, 'sessionPk'), ownerPk: owner, depositId: hex(input.depositId, 16, 'depositId'), expiryDaa: BigInt(input.expiryDaa) };
    const p = depositStateProblem(state);
    if (p !== undefined) throw new DepositError(400, 'bad-request', p);
    hex(input.txid, 32, 'txid');
    return state;
  }

  /**
   * Register a deposit the tab paid; it becomes the address's active deposit. The same payment registered again is the
   * same deposit (a failed one is looked for again). Refuses a sponsored deposit while the address has one open, more
   * than DEPOSITS_OPEN_MAX open deposits, an expiry that is too short or too long, and a funding output below the
   * minimum once seen.
   *
   * Nothing is written before the funding transaction is seen paying the deposit address derived from the caller's own
   * key and parameters: a txid that pays another address (someone else's payment) is refused and leaves no trace, and
   * one not visible yet is held in memory only (`#unverified`) until its own address's payment shows up. A sponsored
   * deposit is the server's own payment (already in the node's mempool) and is written at once.
   */
  async register(input: RegisterInput, opts: { sponsoredBy?: Uint8Array; virtualDaa?: bigint; found?: boolean } = {}): Promise<Deposit> {
    const state = this.parse(input, opts.sponsoredBy);
    const scriptAddress = depositAddress(state, this.#network);
    const prev = this.#byPayment(input.txid, scriptAddress);
    if (prev) return this.#again(prev, input.address, opts.sponsoredBy !== undefined);
    // this deposit address already holds a registered payment (another funding txid): the same deposit, not a second
    if (this.#rowAt(scriptAddress)) throw new DepositError(409, 'deposit-used', 'this deposit or funding transaction is already registered');
    const open = this.openAll(input.address).filter((x) => !(x.id < 0 && x.scriptAddress === scriptAddress)); // a claim this one replaces
    if (opts.sponsoredBy && open.length > 0) throw new DepositError(409, 'deposit-open', 'this address already has a deposit');
    if (open.length >= DEPOSITS_OPEN_MAX && !opts.found) {
      throw new DepositError(409, 'deposit-open', `this address has ${open.length} deposits open: withdraw one, or wait until one comes back by itself (24 h after it was made)`);
    }
    const daa = opts.virtualDaa ?? (await this.#node.virtualDaa());
    // the expiry the server handed out is daa + 864,000 at the time: never a far one. A sooner one is a payment
    // registered late (its answer lost, the server down, another deposit open under the old rule): it is still
    // recorded, so the tab can withdraw it and the sweep returns it at its expiry; the gate shuts an hour before it
    if (opts.sponsoredBy ? state.expiryDaa < daa + 36_000n || state.expiryDaa > daa + 80_000n : state.expiryDaa > daa + 900_000n) {
      throw new DepositError(400, 'expiry', 'expiryDaa: about 24 h from now (GET /play/deposit/params)');
    }
    const seen = opts.sponsoredBy ? { paid: true, outputs: null } : await this.#verify(input.txid, scriptAddress);
    if (!seen.paid && seen.outputs !== null) {
      throw new DepositError(422, 'deposit-mismatch', 'this transaction does not pay the deposit address of your key and parameters');
    }
    if (!seen.paid && this.#unverifiedPending() >= UNVERIFIED_PENDING_MAX) {
      throw new DepositError(503, 'busy', 'too many deposits are waiting for their payment; try again in a moment');
    }
    this.#dropUnverifiedAt(scriptAddress); // the owner's own earlier claim at this address (another txid): replaced
    const now = this.#clock();
    const d = new Deposit({
      id: this.#nextTempId--, address: input.address, state, scriptAddress, fundingTxid: input.txid, sponsored: opts.sponsoredBy !== undefined, status: 'pending', createdAt: now,
      closedTxid: null, chatLines: 0, races: 0,
    });
    if (seen.paid) {
      if (!this.#persist(d)) throw new DepositError(409, 'deposit-used', 'this deposit or funding transaction is already registered');
      // rows from before registrations were checked that name this txid under another address: tidied away
      if (this.#db.prepare(`SELECT 1 FROM deposits WHERE funding_txid = ? AND script_address <> ? AND state = 'failed' AND coin IS NULL`).get(input.txid, scriptAddress)) {
        const outputs = seen.outputs ?? (await this.#lookupOutputs(input.txid));
        if (outputs) this.#dropMismatched(input.txid, outputs);
      }
    } else {
      this.#unverified.set(d.id, d);
      this.#pruneUnverified(now);
    }
    this.#adopt(d);
    this.#active.set(d.address, d.id);
    if (seen.paid) {
      await this.refresh(d).catch((e: unknown) => {
        if (e instanceof DepositError) throw e; // a funding output below the minimum; a node error leaves it pending
      });
    }
    return d;
  }

  /**
   * Is the funding transaction paying this deposit address? The node's view of the address first (its funding outputs,
   * accepted or in the mempool), then the whole transaction from the lookup, a few short tries. `paid`: an output at
   * index < DEPOSIT_COINS_MAX pays the address. `outputs`: the transaction's output addresses when the lookup knows it
   * (so `!paid && outputs` means it pays someone else); null when nobody could say.
   */
  async #verify(txid: string, scriptAddress: string): Promise<{ paid: boolean; outputs: (string | null)[] | null }> {
    for (let i = 0; i < this.#verifyTries; i++) {
      if (i > 0 && this.#verifyRetryMs > 0) await new Promise((res) => setTimeout(res, this.#verifyRetryMs));
      try {
        const [acc, pend] = await Promise.all([this.#node.utxos([scriptAddress]), this.#node.pendingOutputs([scriptAddress])]);
        if ([...acc, ...pend].some((u) => u.address === scriptAddress && u.outpoint.txid === txid && u.outpoint.index < DEPOSIT_COINS_MAX)) return { paid: true, outputs: null };
      } catch {
        /* the node is down or slow: the lookup may still say */
      }
      const outputs = await this.#lookupOutputs(txid);
      if (outputs !== null) return { paid: outputs.slice(0, DEPOSIT_COINS_MAX).includes(scriptAddress), outputs };
    }
    return { paid: false, outputs: null };
  }

  async #lookupOutputs(txid: string): Promise<(string | null)[] | null> {
    if (!this.#lookup) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.#lookup(txid),
        new Promise<null>((res) => {
          timer = setTimeout(() => res(null), LOOKUP_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Write a deposit whose funding was seen paying its address; false when its address already has a row. */
  #persist(d: Deposit): boolean {
    let id: number;
    try {
      const r = this.#db.prepare(`INSERT INTO deposits (address, owner_pk, session_pk, deposit_id, expiry_daa, script_address, funding_txid, sponsored, state, created_at, closed_txid, chat_lines, races)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        d.address, toHex(d.state.ownerPk), toHex(d.state.sessionKey), toHex(d.state.depositId), d.state.expiryDaa.toString(), d.scriptAddress, d.fundingTxid, d.sponsored ? 1 : 0,
        d.status, d.createdAt, d.closedTxid, d.chatLines, d.races,
      );
      id = Number(r.lastInsertRowid);
    } catch {
      return false;
    }
    const temp = d.id;
    this.#unverified.delete(temp);
    if (this.#byId.get(temp) === d) {
      this.#byId.delete(temp);
      this.#byId.set(id, d);
    }
    if (this.#active.get(d.address) === temp) this.#active.set(d.address, id);
    d.id = id;
    return true;
  }

  /**
   * The txid's whole transaction is known (`outputs`): failed rows that name it under an address it does not pay and
   * that never saw a coin mean nothing (a claim on someone else's payment, written before registrations were checked).
   */
  #dropMismatched(txid: string, outputs: readonly (string | null)[]): number {
    const pays = new Set(outputs.slice(0, DEPOSIT_COINS_MAX).filter((a): a is string => a !== null));
    let n = 0;
    for (const r of this.#db.prepare(`SELECT id, script_address FROM deposits WHERE funding_txid = ? AND state = 'failed' AND coin IS NULL`).all(txid) as Row[]) {
      if (pays.has(String(r['script_address']))) continue;
      this.#deleteFailedRow(Number(r['id']));
      n++;
    }
    return n;
  }

  #deleteFailedRow(id: number): void {
    this.#db.prepare(`DELETE FROM deposits WHERE id = ? AND state = 'failed'`).run(id);
    if (this.#byId.get(id)?.status === 'failed') this.#byId.delete(id);
  }

  /**
   * One-time clean-up of failed rows written before registrations were verified (the old schema let a txid be claimed
   * under any address): each failed row that never saw a coin is checked against its transaction's outputs, and one
   * whose address the transaction does not pay, with nothing at that address on the node, is removed. Recorded as done
   * once every such row could be checked; until then (no lookup, the lookup or the node down) it runs again at the next
   * start. The rows never block anyone either way (uniqueness is per deposit address); this only tidies them away.
   */
  async cleanupMismatched(limit = 500): Promise<{ checked: number; removed: number; done: boolean }> {
    const DONE = 'cleanup-mismatched-v1';
    if (this.#db.prepare('SELECT 1 FROM deposits_meta WHERE key = ?').get(DONE)) return { checked: 0, removed: 0, done: true };
    if (!this.#lookup) return { checked: 0, removed: 0, done: false };
    const rows = this.#db.prepare(`SELECT id, funding_txid, script_address FROM deposits WHERE state = 'failed' AND coin IS NULL ORDER BY id LIMIT ?`).all(limit + 1) as Row[];
    let checked = 0;
    let removed = 0;
    let unsure = rows.length > limit;
    for (const r of rows.slice(0, limit)) {
      const script = String(r['script_address']);
      const outputs = await this.#lookupOutputs(String(r['funding_txid']));
      if (outputs === null) {
        unsure = true; // unknown to the lookup (or it is down): kept, looked at again at the next start
        continue;
      }
      checked++;
      if (outputs.slice(0, DEPOSIT_COINS_MAX).includes(script)) continue;
      let held: boolean;
      try {
        held = (await this.#node.utxos([script])).some((u) => u.address === script);
      } catch {
        unsure = true;
        continue;
      }
      if (held) continue; // something is at the address after all: the sweep refunds it at the expiry
      this.#deleteFailedRow(Number(r['id']));
      removed++;
    }
    if (!unsure) this.#db.prepare('INSERT OR REPLACE INTO deposits_meta (key, value) VALUES (?, ?)').run(DONE, String(this.#clock()));
    return { checked, removed, done: !unsure };
  }

  /** Is there a deposit row at this deposit address? */
  #rowAt(scriptAddress: string): boolean {
    return this.#db.prepare('SELECT 1 FROM deposits WHERE script_address = ?').get(scriptAddress) !== undefined;
  }

  #unverifiedPending(): number {
    let n = 0;
    for (const d of this.#unverified.values()) if (d.status === 'pending') n++;
    return n;
  }

  /** Unverified registrations held in memory now (pending, failed): for the metrics and tests. */
  get unverifiedCount(): { pending: number; failed: number } {
    const pending = this.#unverifiedPending();
    return { pending, failed: this.#unverified.size - pending };
  }

  /** An unverified claim at this address (the owner's own, under another txid) gives way to a new registration. */
  #dropUnverifiedAt(scriptAddress: string): void {
    for (const d of [...this.#unverified.values()]) {
      if (d.scriptAddress !== scriptAddress) continue;
      this.#forget(d);
      this.#unverified.delete(d.id);
      this.#byId.delete(d.id);
    }
  }

  /** Failed claims older than the sweep's window go; at most UNVERIFIED_FAILED_MAX are kept (oldest dropped). */
  #pruneUnverified(now: number): void {
    const failed = [...this.#unverified.values()].filter((d) => d.status === 'failed').sort((x, y) => x.createdAt - y.createdAt);
    const old = now - FAILED_RECENT_DAYS * 86_400_000;
    const extra = failed.length - UNVERIFIED_FAILED_MAX;
    failed.forEach((d, i) => {
      if (i < extra || d.createdAt <= old) {
        this.#unverified.delete(d.id);
        this.#byId.delete(d.id);
      }
    });
  }

  /**
   * A deposit the tab may have paid without learning the txid (the wallet failed or answered nothing usable after
   * sending): look at its address on the node and, when a payment is there, register it under that payment's txid as
   * if the tab had sent it. Null when nothing is at the address (yet). A deposit already registered at the address is
   * answered as it is. Never refused for the open-deposit limit: the KAS is already at the contract.
   */
  async findPaid(input: Omit<RegisterInput, 'txid'>): Promise<Deposit | null> {
    const state = this.parse({ ...input, txid: '00'.repeat(32) });
    const scriptAddress = depositAddress(state, this.#network);
    const known = this.#db.prepare('SELECT * FROM deposits WHERE script_address = ?').get(scriptAddress) as Row | undefined;
    if (known) {
      const d = [...this.#byId.values()].find((x) => x.id >= 0 && x.scriptAddress === scriptAddress) ?? this.#rowToDeposit(known);
      return this.#again(d, input.address, false);
    }
    const [acc, pend] = await Promise.all([this.#node.utxos([scriptAddress]), this.#node.pendingOutputs([scriptAddress])]);
    const at = [...acc, ...pend].filter((u) => u.address === scriptAddress);
    if (at.length === 0) return null;
    // the payment: a funding output (index < DEPOSIT_COINS_MAX) if there is one, the oldest accepted first
    const pick = [...at].sort((x, y) => Number((x.outpoint.index < DEPOSIT_COINS_MAX ? 0 : 1) - (y.outpoint.index < DEPOSIT_COINS_MAX ? 0 : 1))
      || (x.daaScore === 0n ? 1 : y.daaScore === 0n ? -1 : Number(x.daaScore - y.daaScore)))[0]!;
    return this.register({ ...input, txid: pick.outpoint.txid }, { found: true });
  }

  /** A registered deposit by its payment: the funding txid AT this deposit address (in memory, else the database). */
  #byPayment(txid: string, scriptAddress: string): Deposit | null {
    for (const d of this.#byId.values()) if (d.fundingTxid === txid && d.scriptAddress === scriptAddress) return d;
    const r = this.#db.prepare('SELECT * FROM deposits WHERE funding_txid = ? AND script_address = ?').get(txid, scriptAddress) as Row | undefined;
    return r ? this.#rowToDeposit(r) : null;
  }

  /**
   * The same payment registered again: the same deposit. A failed one (its funding was not seen within the wait) is
   * looked for again. Either becomes active only when the address has no other open deposit (a retry must never take
   * the gate from the deposit a tab is racing on; the tab that adopts it says `use`). A closed one is answered as it is.
   * The deposit address is derived from the owner's key, so for a non-sponsored deposit only its owner gets here.
   */
  async #again(d: Deposit, address: string, sponsored: boolean): Promise<Deposit> {
    if (d.address !== address || d.sponsored !== sponsored) {
      throw new DepositError(409, 'deposit-used', 'this deposit or funding transaction is already registered');
    }
    if (d.status === 'failed') {
      if (d.id < 0 && this.#unverifiedPending() >= UNVERIFIED_PENDING_MAX) throw new DepositError(503, 'busy', 'too many deposits are waiting for their payment; try again in a moment');
      d.status = 'pending';
      d.createdAt = this.#clock();
      if (d.id >= 0) this.#db.prepare('UPDATE deposits SET state = ?, created_at = ? WHERE id = ?').run('pending', d.createdAt, d.id);
      this.#byId.set(d.id, d);
      this.#adopt(d);
    } else if (!OPEN.includes(d.status)) return d;
    if (this.openAll(address).every((x) => x === d)) this.#active.set(address, d.id);
    await this.refresh(d).catch((e: unknown) => {
      if (e instanceof DepositError) throw e;
    });
    return d;
  }

  /** The tab plays with this open deposit of the address (its script address); false when it is not one. */
  use(address: string, scriptAddress: string): Deposit | null {
    const d = this.openAll(address).find((x) => x.scriptAddress === scriptAddress);
    if (!d) return null;
    this.#active.set(address, d.id);
    return d;
  }

  /** Read the deposit's coin from the node (accepted first, then mempool); fail a pending one after the wait. */
  async refresh(d: Deposit): Promise<void> {
    if (!OPEN.includes(d.status)) return;
    const [acc, pend] = await Promise.all([this.#node.utxos([d.scriptAddress]), this.#node.pendingOutputs([d.scriptAddress])]);
    const mine = (u: NodeUtxo) => u.address === d.scriptAddress;
    const a = acc.filter(mine);
    const p = pend.filter(mine);
    const coinOf = (u: NodeUtxo): DepositCoin => ({ outpoint: u.outpoint, value: u.amount, state: d.state });
    if (d.status === 'pending') {
      // the funding transaction's outputs at the deposit address are the coins (1..DEPOSIT_COINS_MAX, by index)
      const funding = [...a, ...p].filter((u) => u.outpoint.txid === d.fundingTxid && u.outpoint.index < DEPOSIT_COINS_MAX).sort((x, y) => x.outpoint.index - y.outpoint.index);
      if (funding.length > 0) {
        // an unverified claim whose own address's payment showed up: written now (it is verified)
        if (d.id < 0 && !this.#persist(d)) {
          d.status = 'failed';
          this.#forget(d);
          this.#unverified.delete(d.id);
          this.#byId.delete(d.id);
          this.onChange?.(d);
          throw new DepositError(409, 'deposit-used', 'this deposit or funding transaction is already registered');
        }
        const total = funding.reduce((t, u) => t + u.amount, 0n);
        const small = total < this.#minSompi ? `the deposit holds ${total} sompi, below ${this.#minSompi}` : funding.length > 1 && funding.some((u) => u.amount < COIN_MIN) ? `a coin holds less than ${COIN_MIN} sompi` : null;
        if (small) {
          d.status = 'failed';
          this.#save(d);
          this.#forget(d);
          this.onChange?.(d);
          throw new DepositError(422, 'deposit-small', small);
        }
        d.coins = funding.map((u) => ({ slot: u.outpoint.index, head: coinOf(u), accepted: u.daaScore > 0n ? coinOf(u) : null, closing: null, closed: false }));
        d.status = 'live';
        this.#save(d);
      } else if (this.#clock() - d.createdAt > this.#waitMs) {
        d.status = 'failed';
        this.#save(d);
        this.#forget(d);
        this.onChange?.(d);
        return;
      } else return;
    }
    if (d.coins.length === 0) {
      // a restart: the coins come from the node (the funding outputs and the records we relayed), slot by slot
      const slots = new Set<number>();
      for (const u of [...a, ...p]) {
        const sl = this.slotOf(d, u.outpoint);
        if (sl !== undefined) slots.add(sl);
      }
      d.coins = [...slots].sort((x, y) => x - y).map((slot) => ({ slot, head: null, accepted: null, closing: null, closed: false }));
      // nothing of it at the address (a node still syncing, or every coin spent while we were down): the stored heads
      // stay as they are, and the next refresh looks again
      if (d.coins.length === 0) return;
    }
    for (const c of d.coins) {
      if (c.closed) continue;
      // only this coin's own outputs, by outpoint: its funding output and output 0 of records we relayed for it
      const ours = (u: NodeUtxo) => this.slotOf(d, u.outpoint) === c.slot || (c.head !== null && sameOutpoint(c.head.outpoint, u.outpoint));
      const oa = a.filter(ours);
      const op = p.filter(ours);
      // the newest coin: a mempool output wins over an accepted one (it spends it)
      if (oa.length > 0) c.accepted = coinOf(oa.sort((x, y) => Number(y.daaScore - x.daaScore))[0]!);
      else if (c.accepted && !a.some((u) => sameOutpoint(u.outpoint, c.accepted!.outpoint))) c.accepted = null;
      c.head = op.length > 0 ? coinOf(op[op.length - 1]!) : c.accepted;
    }
    this.#saveCoin(d);
    this.onChange?.(d);
  }

  /** Is this outpoint one of the deposit's own coins (the funding output, or output 0 of a record we relayed)? */
  isOurs(d: Deposit, o: Outpoint): boolean {
    return this.slotOf(d, o) !== undefined;
  }

  /** The coin slot an outpoint continues: a funding output (its index), or output 0 of a record relayed for a coin. */
  slotOf(d: Deposit, o: Outpoint): number | undefined {
    if (o.txid === d.fundingTxid) return o.index < DEPOSIT_COINS_MAX ? o.index : undefined;
    return o.index === 0 ? d.relayed.get(o.txid) : undefined;
  }

  /** The coin a known outpoint is the head or the accepted coin of. */
  trackOf(d: Deposit, o: Outpoint): CoinTrack | undefined {
    const sl = this.slotOf(d, o);
    return sl === undefined ? undefined : d.coins.find((c) => c.slot === sl);
  }

  #saveCoin(d: Deposit): void {
    if (d.id < 0) return;
    const heads = d.coins.map((c) => (c.head ? `${c.head.outpoint.txid}:${c.head.outpoint.index}` : '')).join(',');
    this.#db.prepare('UPDATE deposits SET coin = ? WHERE id = ?').run(heads === '' ? null : heads, d.id);
  }

  #forget(d: Deposit): void {
    if (this.#active.get(d.address) === d.id) this.#active.delete(d.address);
    const at = this.#byScript.get(d.scriptAddress);
    if (at !== undefined && at !== d) return; // another deposit now holds this address (it stays watched)
    this.#byScript.delete(d.scriptAddress);
    this.#node.unwatch([d.scriptAddress]);
  }

  /** Oldest first: database rows by id, then the unverified claims (held in memory) in the order they came. */
  static #rank(d: Deposit): number {
    return d.id >= 0 ? d.id : 1e12 - d.id;
  }

  /** The address's active deposit: the one its tab said it plays with, else the newest open one; null when none. */
  openOf(address: string): Deposit | null {
    const id = this.#active.get(address);
    const a = id === undefined ? undefined : this.#byId.get(id);
    if (a && OPEN.includes(a.status)) return a;
    const all = this.openAll(address);
    return all.length > 0 ? all[all.length - 1]! : null;
  }

  /** Every open deposit of the address, oldest first. */
  openAll(address: string): Deposit[] {
    const out: Deposit[] = [];
    for (const d of this.#byId.values()) if (d.address === address && OPEN.includes(d.status)) out.push(d);
    return out.sort((x, y) => DepositRegistry.#rank(x) - DepositRegistry.#rank(y));
  }

  /** The open deposit of the address one of whose coins (head or last accepted) is this outpoint. */
  ofCoin(address: string, o: Outpoint): Deposit | null {
    for (const d of this.openAll(address)) {
      if (d.coins.some((c) => !c.closed && [c.head, c.accepted].some((x) => x !== null && sameOutpoint(x.outpoint, o)))) return d;
    }
    return null;
  }

  byScript(scriptAddress: string): Deposit | undefined {
    return this.#byScript.get(scriptAddress);
  }

  /** Every open deposit (the sweep). */
  open(): Deposit[] {
    return [...this.#byId.values()].filter((d) => OPEN.includes(d.status));
  }

  /**
   * Deposits marked failed in the last `days` days (the sweep refunds a payment that arrived after all): the rows, and
   * the unverified claims that failed (held in memory only, until a restart; the tab keeps its own record and asks again).
   */
  failedRecent(days = FAILED_RECENT_DAYS, now = this.#clock()): Deposit[] {
    this.#pruneUnverified(now);
    const since = now - days * 86_400_000;
    const rows = (this.#db.prepare(`SELECT * FROM deposits WHERE state = 'failed' AND created_at > ? ORDER BY id`).all(since) as Row[]).map((r) => this.#rowToDeposit(r));
    return [...rows, ...[...this.#unverified.values()].filter((d) => d.status === 'failed' && d.createdAt > since)];
  }

  /** Rows of an address (open first, the active one leading, then the last 10 closed) for `GET /play/deposit`. */
  listOf(address: string): Deposit[] {
    const active = this.openOf(address);
    const open = active ? [active, ...this.openAll(address).filter((d) => d !== active)] : [];
    const closed = (this.#db.prepare(`SELECT * FROM deposits WHERE address = ? AND state NOT IN ('pending', 'live', 'closing') ORDER BY id DESC LIMIT 10`).all(address) as Row[]).map((r) => this.#rowToDeposit(r));
    return [...open, ...closed];
  }

  /** The relay relayed a record on coin `c`: its head moves to the record's output 0. */
  advance(d: Deposit, c: CoinTrack, next: DepositCoin): void {
    d.relayed.set(next.outpoint.txid, c.slot);
    if (d.relayed.size > 1_536) d.relayed.delete(d.relayed.keys().next().value!);
    c.head = next;
    this.#saveCoin(d);
    this.onChange?.(d);
  }

  /** A record landed: that coin's accepted coin moves (from the node's notification). */
  accept(d: Deposit, coin: DepositCoin): void {
    const c = this.trackOf(d, coin.outpoint); // a coin someone else paid to the address never becomes a head
    if (!c || c.closed) return;
    c.accepted = coin;
    if (c.head === null || c.head.outpoint.txid === coin.outpoint.txid) c.head = coin;
  }

  /** A pending record of coin `c` was lost: back to its last accepted coin (the tab rebuilds from it). */
  rewind(d: Deposit, c?: CoinTrack): void {
    for (const t of c ? [c] : d.coins) t.head = t.accepted;
    this.onChange?.(d);
  }

  /** A withdraw / reclaim / refund of coin `c` was relayed or seen: the deposit takes no more records (closing). */
  closing(d: Deposit, txid: string, c?: CoinTrack): void {
    if (c) c.closing = txid;
    else for (const t of d.coins) t.closing ??= txid;
    d.status = 'closing';
    d.closedTxid = txid;
    this.#save(d);
    this.onChange?.(d);
  }

  /** Coin `c` was refunded (its withdraw landed); the deposit is closed once every coin is. */
  coinClosed(d: Deposit, c: CoinTrack, how: 'refunded' | 'swept', txid: string): void {
    c.closed = true;
    c.head = null;
    if (d.coins.every((t) => t.closed)) this.closed(d, how, txid);
    else {
      this.#saveCoin(d);
      this.onChange?.(d);
    }
  }

  /** A closing coin's refund was lost: it records again; the deposit is live again when no coin is closing. */
  reopen(d: Deposit, c: CoinTrack): void {
    c.closing = null;
    if (d.status === 'closing' && d.coins.every((t) => t.closing === null || t.closed)) d.status = 'live';
    c.head = c.accepted ?? c.head;
    this.#save(d);
    this.onChange?.(d);
  }

  closed(d: Deposit, how: 'refunded' | 'swept', txid: string): void {
    // an unverified claim whose late payment the sweep refunded: it was paid after all, so it gets its row now
    if (d.id < 0) this.#persist(d);
    d.status = how;
    d.closedTxid = txid;
    for (const c of d.coins) {
      c.closed = true;
      c.head = null;
    }
    this.#save(d);
    this.#forget(d);
    this.onChange?.(d);
  }

  countChat(d: Deposit): void {
    d.chatLines++;
    this.#save(d);
  }

  countRace(d: Deposit): void {
    d.races++;
    this.#save(d);
  }

  // ---------------------------------------------------------------- gate and holders

  /** The gate at a race lock: the coin the seat would record on, or why not. */
  gate(address: string | null | undefined): { ok: true; deposit: Deposit } | { ok: false; reason: 'no-deposit' | 'top-up' | 'expired' } {
    const d = address ? this.openOf(address) : null;
    if (!d || d.status === 'closing' || d.status === 'failed') return { ok: false, reason: 'no-deposit' };
    if (this.nearExpiry(d)) return { ok: false, reason: 'expired' };
    if (d.sponsored && d.races >= 1) return { ok: false, reason: 'no-deposit' }; // a sponsored coin is for one race
    return canRaceCoins(this.values(d)) ? { ok: true, deposit: d } : { ok: false, reason: 'top-up' };
  }

  /** May this address put a chat line on chain now? */
  canChat(address: string | null | undefined, sponsoredChatLines: number): boolean {
    const d = address ? this.openOf(address) : null;
    if (!d || d.status === 'closing' || this.nearExpiry(d)) return false;
    if (d.sponsored && d.chatLines >= sponsoredChatLines) return false;
    return this.values(d).some((v) => canRecord(v));
  }

  /** May this address put its emotes on chain now? As chat, but never a sponsored coin (the sponsor pays for one race). */
  canEmote(address: string | null | undefined): boolean {
    const d = address ? this.openOf(address) : null;
    if (!d || d.sponsored || d.status === 'closing' || this.nearExpiry(d)) return false;
    return this.values(d).some((v) => canRecord(v));
  }

  /**
   * The open coins' values (the gate's input). A pending deposit races at once (the funding lands in about a
   * second): it counts as its registered minimum in two coins until the funding is seen.
   */
  values(d: Deposit): bigint[] {
    if (d.coins.length === 0) return d.status === 'pending' ? splitDeposit(this.#minSompi, 2) : [];
    return d.live().map((c) => c.head?.value ?? 0n);
  }

  /** Within EXPIRY_MARGIN_DAA (about 1 h) of the expiry, or past it: no more races or chat on this coin. */
  nearExpiry(d: Deposit): boolean {
    return this.virtualDaa !== null && this.virtualDaa + EXPIRY_MARGIN_DAA >= d.state.expiryDaa;
  }

  /** Past the expiry: records are no longer relayed (the keyless refund may take the coin). */
  expired(d: Deposit): boolean {
    return this.virtualDaa !== null && this.virtualDaa >= d.state.expiryDaa;
  }

  /** Claim the holder slot of an address for a socket; false when another socket holds it. */
  hold(address: string, holder: unknown): boolean {
    const cur = this.#holders.get(address);
    if (cur !== undefined && cur !== holder) return false;
    this.#holders.set(address, holder);
    return true;
  }

  release(address: string, holder: unknown): void {
    if (this.#holders.get(address) === holder) this.#holders.delete(address);
  }

  holderOf(address: string): unknown {
    return this.#holders.get(address);
  }

  // ---------------------------------------------------------------- results and wire

  recordRace(row: { raceId: string; seat: number; address: string; records: number; moves: number; feeSompi: bigint; avgMs: number; matched: number; sponsored: boolean }): void {
    this.#db.prepare(`INSERT OR REPLACE INTO race_chain (race_id, seat, address, records, moves, fee_sompi, landed_avg_ms, matched, sponsored, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.raceId, row.seat, row.address, row.records, row.moves, row.feeSompi.toString(), Math.round(row.avgMs), row.matched, row.sponsored ? 1 : 0, this.#clock());
  }

  /** Drop race_chain rows older than 30 days. */
  prune(now = this.#clock()): void {
    this.#db.prepare('DELETE FROM race_chain WHERE at < ?').run(now - 30 * 86_400_000);
  }

  wire(d: Deposit): DepositWire {
    const open = d.coins.filter((c) => !c.closed && c.head !== null);
    return {
      address: d.scriptAddress, state: d.status, coin: d.head ? `${d.head.outpoint.txid}:${d.head.outpoint.index}` : null, valueSompi: d.value.toString(),
      coins: open.map((c) => ({ slot: c.slot, coin: `${c.head!.outpoint.txid}:${c.head!.outpoint.index}`, valueSompi: c.head!.value.toString(), closing: c.closing !== null })),
      racesLeft: racesLeftOf(d.live().map((c) => c.head?.value ?? 0n)), sponsored: d.sponsored, expiryDaa: d.state.expiryDaa.toString(), sessionPk: toHex(d.state.sessionKey), ownerPk: toHex(d.state.ownerPk),
      depositId: toHex(d.state.depositId), closedTxid: d.closedTxid,
    };
  }

  /** The deposit's P2SH script (for the relay's checks). */
  script(d: Deposit): Uint8Array {
    return depositScript(d.state);
  }

  get raceGate(): bigint {
    return RACE_GATE;
  }

  /** The signed-in address is a P2PK address of this network (deposits need a Schnorr owner). */
  static ownerOk(address: string): boolean {
    try {
      return decodeAddress(address).version === 0;
    } catch {
      return false;
    }
  }

  static outpointKey(o: Outpoint): string {
    return `${o.txid}:${o.index}`;
  }
}

function sameOutpoint(a: Outpoint, b: Outpoint): boolean {
  return a.txid === b.txid && a.index === b.index;
}
