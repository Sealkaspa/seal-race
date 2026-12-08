/**
 * Race on Kaspa inside the game server: the one object the rooms
 * and the HTTP routes talk to. It owns the node client, the deposit registry, the relay and its ladder, the chat
 * records, the keyless sweep, the sponsor and the Shop reads, each behind its own switch (`config.ts`), and keeps all
 * chain work off the race loop: every call from the rooms is synchronous and cheap; node calls run on timers and
 * promises with timeouts.
 *
 * What the rooms call:
 *   raceStart(room, race, seats)   → per seat `RaceInfo.chain` (race chain id, the room's rung, paused?)
 *   gate(address)                  → may this address take a seat (wallet-required mode: the race gate)
 *   onTx(ctx, msg)                 → check and relay a `chainTx`; answers `chainAck` on the socket
 *   raceEnded(room, race, log)     → per seat `ResultRow.chain` (records, moves, fees, landing, matched)
 *   chat: stampLine / canChat / saltHex; emotes: stampEmote
 * What it sends back (through `host`): `chainAck`, `chainLanded` (a chat dot or an emote's tick to the room), `chainCadence` (a room's
 * rung changed), `deposit` (the holder's deposit changed).
 */
import type { DatabaseSync } from 'node:sqlite';
import {
  DEPOSIT_COINS_MAX, RACE_DEPOSIT_TEMPLATE_HASH, RACE_GATE, MIN_KEEP, ChainTxError, expiryFor, fromHex, fromWire, randomBytes16, roomTag, toHex, txidOf,
} from '@kasseal/seal-race-net/chain';
import type { RecordedEmote } from '@kasseal/seal-race-net/chain';
import type { P2pkUtxo } from '@kasseal/seal-race-net/chain';
import type { ChainTx, DepositCoin } from '@kasseal/seal-race-net/chain';
import type {
  ChainConfigWire, ChainRefusal, ChainResultWire, ChatLine, ClientMsg, DepositParamsWire, DepositWire, OwnerRefundWire, RaceChainWire, ReclaimWire, ServerMsg,
} from '@kasseal/seal-race-net';
import type { Registry } from '../../metrics.ts';
import type { IdentityStore } from '../store.ts';
import { ChatChain } from './chatChain.ts';
import { checkBatch, checkChat, checkEmote, checkRefund, MAX_RACE_TICK } from './checks.ts';
import { EmoteChain } from './emoteChain.ts';
import type { ChainConfig } from './config.ts';
import { DepositError, DepositRegistry } from './deposits.ts';
import type { FundingLookup } from './deposits.ts';
import type { CoinTrack, Deposit } from './deposits.ts';
import { Ladder } from './ladder.ts';
import type { ChainNode } from './node.ts';
import { ChainRelay } from './relay.ts';
import type { FakeNode } from './fakeNode.ts';
import type { DevShopLedger } from './devShop.ts';
import type { RelayJob } from './relay.ts';
import { ShopChain } from './shop.ts';
import type { LockerTemplate, ShopChainSource } from './shop.ts';
import { Sponsor } from './sponsor.ts';
import { KaspaTotals } from './totals.ts';
import { RefundSweep } from './sweep.ts';
import { buildReclaim, feeOf, p2pkScriptOf, toWire, xOnlyKeyOfAddress } from '@kasseal/seal-race-net/chain';

/** How the game reaches sockets. */
export interface ChainHost {
  /** To every socket of a signed-in address (normally one: the holder). */
  sendTo(address: string, msg: ServerMsg): void;
  /** To everyone in a room. */
  sendRoom(room: string, msg: ServerMsg): void;
}

interface SeatChain {
  address: string;
  deposit: Deposit;
  records: number;
  moves: number;
  fee: bigint;
  landMs: number[];
  recorded: [number, number][];
}

interface RaceChain {
  room: string;
  race: number;
  raceId: Uint8Array;
  rung: number;
  seats: Map<number, SeatChain>;
  /** The race's current tick (moves after it are refused). */
  tickNow: () => number;
  endedAt: number | null;
}

/** Late catch-up records are taken this long after the race ended. */
const LATE_MS = 5 * 60_000;
/** One coin of the signed-in wallet in `GET /play/deposit/wallet` (sompi and DAA score as decimal strings). */
export interface WalletUtxoWire {
  txid: string;
  index: number;
  amount: string;
  daaScore: string;
}

/** `GET /play/deposit/wallet` answers a wallet of up to this many coins. */
const WALLET_COINS_MAX = 500;

export interface ChainGameDeps {
  db: DatabaseSync;
  store: IdentityStore;
  node: ChainNode;
  network: string;
  clock?: () => number;
  log?: (line: string) => void;
  metrics?: Registry;
  /** The sponsor's secret key (read from the key file by the caller); undefined = no sponsor. */
  sponsorKey?: Uint8Array;
  shopSource?: ShopChainSource;
  lockerTemplate?: LockerTemplate;
  /**
   * The local dev fake node (`SEAL_RACE_DEV_FAKE_NODE=1`, never with a real node): adds `/play/dev/*` (the fake
   * wallet's coins on it, a faucet, broadcast of what the wallet signed). Null everywhere else.
   */
  devNode?: FakeNode | null;
  /** The dev Shop beside the fake node (`/play/dev/shop-submit`). */
  devShop?: DevShopLedger | null;
  /**
   * Whole-transaction lookup for deposit registrations (`deposits.ts`): a txid that pays another deposit address is
   * refused before anything is written. The Kaspa REST API in production, the fake node locally; null = the node only.
   */
  fundingLookup?: FundingLookup | null;
  /** Tries and the pause between them when a registration's funding is not visible yet (default 3 and 400 ms). */
  verifyTries?: number;
  verifyRetryMs?: number;
}

export class ChainGame {
  readonly cfg: ChainConfig;
  readonly node: ChainNode;
  readonly registry: DepositRegistry;
  readonly ladder: Ladder;
  readonly relay: ChainRelay;
  readonly chat: ChatChain | null;
  /** Emote records (on with chat on chain; the room's tag is the chat salt's). */
  readonly emotes: EmoteChain | null;
  readonly sweep: RefundSweep | null;
  readonly sponsor: Sponsor | null;
  readonly shop: ShopChain | null;
  /** The Leaderboard trackers' totals (`GET /play/stats/kaspa`). */
  readonly totals: KaspaTotals;
  readonly #network: string;
  readonly #clock: () => number;
  readonly #log: (line: string) => void;
  readonly #races = new Map<string, RaceChain>();
  readonly #dev: FakeNode | null;
  readonly #devShop: DevShopLedger | null;
  readonly #devFunded = new Set<string>();
  /** Records in flight per deposit coin (`depositId:slot`): each coin is its own chain. */
  readonly #inflight = new Map<string, number>();
  #timers: ReturnType<typeof setInterval>[] = [];
  #lastSweep = 0;
  host: ChainHost | null = null;
  /** Deepest chain of unaccepted records seen on one coin (metrics; reset at each scrape). */
  maxDepth = 0;
  readonly counts = { refused: new Map<ChainRefusal, number>(), relayed: new Map<string, number>() };

  constructor(cfg: ChainConfig, deps: ChainGameDeps) {
    this.cfg = cfg;
    this.node = deps.node;
    this.#network = deps.network;
    this.#clock = deps.clock ?? Date.now;
    this.#log = deps.log ?? (() => {});
    this.#dev = deps.devNode ?? null;
    this.#devShop = deps.devShop ?? null;
    this.registry = new DepositRegistry(deps.db, deps.node, deps.network, {
      clock: this.#clock, minSompi: cfg.depositMinSompi, fundingWaitMs: cfg.fundingWaitMs, lookup: deps.fundingLookup ?? null,
      ...(deps.verifyTries !== undefined ? { verifyTries: deps.verifyTries } : {}), ...(deps.verifyRetryMs !== undefined ? { verifyRetryMs: deps.verifyRetryMs } : {}),
    });
    if (this.registry.migrated) this.#log(`chain: deposits table re-keyed on (funding_txid, script_address), ${this.registry.migrated.rows} rows kept`);
    this.ladder = new Ladder({ tpsMax: cfg.tpsMax, startRungMs: cfg.startRungMs });
    this.relay = new ChainRelay(deps.node, this.ladder, { queueMax: cfg.queueMax, ceilingTps: cfg.tpsMax * 1.5, clock: this.#clock });
    this.totals = new KaspaTotals(deps.db, this.#clock);
    this.relay.onLand = (job) => this.totals.landed(job.fee ?? feeOf(job.tx));
    this.chat = cfg.chatOnChain ? new ChatChain(this.#clock) : null;
    this.emotes = this.chat && cfg.emotesOnChain ? new EmoteChain(this.#clock) : null;
    this.sweep = cfg.sweep ? new RefundSweep(this.registry, deps.node, this.relay, cfg.sweepGraceDaa) : null;
    this.sponsor = cfg.onChain && deps.sponsorKey ? new Sponsor(cfg.sponsor, deps.sponsorKey, { db: deps.db, store: deps.store, registry: this.registry, node: deps.node, network: deps.network, clock: this.#clock }) : null;
    this.shop = cfg.shop.enabled && deps.shopSource && deps.lockerTemplate ? new ShopChain(cfg.shop, deps.shopSource, deps.lockerTemplate, deps.db, this.#clock, this.totals) : null;
    deps.node.onChange = (c) => {
      this.relay.onUtxoChange(c);
      for (const u of c.added) {
        const d = this.registry.byScript(u.address);
        // by outpoint only: `accept` ignores coins someone else paid to the address
        if (d) this.registry.accept(d, { outpoint: u.outpoint, value: u.amount, state: d.state });
      }
    };
    let lastUpNote = -Infinity;
    deps.node.onStatus = (up) => {
      this.#log(`node ${up ? 'up' : 'down'}`);
      if (!up) this.relay.flushDown();
      // a node back up: every room hears its rung again, so the tabs send their catch-up records; at most once every
      // 5 s, so a flapping link cannot flood the rooms (a testnet run saw 497 of these)
      else if (this.#clock() - lastUpNote >= 5_000) {
        lastUpNote = this.#clock();
        for (const r of this.#races.values()) if (r.endedAt === null) this.host?.sendRoom(r.room, { t: 'chainCadence', ms: this.ladder.rungOf(r.room, this.#clock()), race: r.race });
      }
    };
    this.ladder.onChange = (room, ms) => {
      const r = [...this.#races.values()].find((x) => x.room === room && x.endedAt === null);
      this.host?.sendRoom(room, r ? { t: 'chainCadence', ms, race: r.race } : { t: 'chainCadence', ms });
    };
    this.registry.onChange = (d) => this.host?.sendTo(d.address, { t: 'deposit', deposit: this.registry.wire(d) });
    if (deps.metrics) this.#metrics(deps.metrics);
  }

  #metrics(reg: Registry): void {
    const g = (name: string, help: string, f: () => number) => {
      const m = reg.gauge(name, help, () => m.set(f()));
    };
    g('seal_race_chain_tps', 'Relay submits per second over the last 10 s.', () => this.ladder.tps(this.#clock()));
    g('seal_race_chain_node_up', 'Our Kaspa node answers (1) or not (0).', () => (this.node.up ? 1 : 0));
    g('seal_race_chain_queue', 'Transactions waiting in the relay queue.', () => this.relay.queued);
    g('seal_race_chain_in_flight', 'Transactions submitted and not yet accepted.', () => this.relay.inFlight);
    g('seal_race_chain_deposits_open', 'Open deposits.', () => this.registry.open().length);
    g('seal_race_chain_landing_p50_ms', 'Submit to accepted, p50, ms (recent).', () => this.relay.landingPercentiles().p50);
    g('seal_race_chain_landing_p95_ms', 'Submit to accepted, p95, ms (recent).', () => this.relay.landingPercentiles().p95);
    g('seal_race_chain_submitted_total', 'Transactions submitted to the node.', () => this.relay.stats.submitted);
    g('seal_race_chain_landed_total', 'Transactions accepted.', () => this.relay.stats.landed);
    g('seal_race_chain_lost_total', 'Transactions refused by the node, dropped or lost to a node outage.', () => this.relay.stats.rejected + this.relay.stats.dropped + this.relay.stats.nodeDown);
    g('seal_race_chain_refused_total', 'chainTx refused by the checks (all reasons).', () => [...this.counts.refused.values()].reduce((a, b) => a + b, 0));
    g('seal_race_chain_depth_max', 'Deepest chain of unaccepted records on one coin since the last scrape.', () => {
      const v = this.maxDepth;
      this.maxDepth = 0;
      return v;
    });
    g('seal_race_chain_sweeps_total', 'Keyless refunds sent by the sweep.', () => this.sweep?.totals.refunds ?? 0);
    g('seal_race_chain_sponsored_total', 'Sponsored races funded (ever).', () => this.sponsor?.total ?? 0);
    g('seal_race_chain_sponsor_balance_sompi', 'Sponsor wallet balance at its last read.', () => Number(this.sponsor?.balance ?? 0n));
    g('seal_race_chain_sponsor_halted', 'The sponsor halted itself (1).', () => (this.sponsor?.halted ? 1 : 0));
    for (const ms of [0, 1000, 3000, 6000, 12000]) g(`seal_race_chain_rooms_rung_${ms}`, `Rooms on the ${ms === 0 ? 'every-move' : `${ms} ms`} rung.`, () => this.ladder.histogram()[ms] ?? 0);
  }

  /** Start the timers: relay pump (50 ms), ladder and expiry (1 s), pending deposits (5 s), the sweep. */
  start(): void {
    const every = (ms: number, f: () => void) => {
      const t = setInterval(() => {
        try {
          f();
        } catch (e) {
          this.#log(`chain timer: ${(e as Error).message}`);
        }
      }, ms);
      t.unref?.();
      this.#timers.push(t);
    };
    every(50, () => this.relay.pump());
    every(1_000, () => this.tick());
    // pending deposits are looked for; an open deposit with no coin yet (read from the database at start-up) gets its
    // coins from the node: until then it counts 0 KAS and cannot race (the "2 deposits (0 KAS)" after a deploy)
    const refreshOpen = () => {
      for (const d of this.registry.open()) if (d.status === 'pending' || d.coins.length === 0) void this.registry.refresh(d).catch(() => {});
    };
    every(5_000, () => {
      refreshOpen();
      void this.readDaa();
    });
    refreshOpen();
    void this.readDaa();
    // once: failed rows from before registrations were verified, naming a payment to another address, are removed
    const cleanup = setTimeout(() => {
      void this.registry.cleanupMismatched().then(
        (c) => { if (c.checked > 0 || c.removed > 0) this.#log(`chain: deposit clean-up checked ${c.checked} failed rows, removed ${c.removed}${c.done ? '' : ' (more next start)'}`); },
        (e: unknown) => this.#log(`chain: deposit clean-up: ${(e as Error).message}`),
      );
    }, 10_000);
    cleanup.unref?.();
    this.#timers.push(cleanup as unknown as ReturnType<typeof setInterval>);
  }

  /**
   * `GET /play/deposit/wallet`: the signed-in wallet's own coins (UTXO values, sompi) from our node, so the tab can see
   * BEFORE the wallet opens whether a payment of an amount can be built (a change too small for KIP-9 storage mass is
   * refused by the wallet, e.g. 1 KAS from coins of 0.27 + 0.73 KAS). Public data. A wallet of more than
   * WALLET_COINS_MAX coins gets none and `more` (the tab then does not check: such a wallet compounds first anyway).
   * `utxos` lists the same coins with their outpoints: a Kastle payment is built in the tab from them and signed and
   * broadcast by Kastle (`signAndBroadcastTx`), since Kastle's own send is not documented to us.
   */
  async walletCoins(address: string): Promise<{ coins: string[]; more: boolean; utxos: WalletUtxoWire[] }> {
    const own = (await this.node.utxos([address])).filter((u) => u.address === address);
    if (own.length > WALLET_COINS_MAX) return { coins: [], more: true, utxos: [] };
    return {
      coins: own.map((u) => u.amount.toString()),
      more: false,
      utxos: own.map((u) => ({ txid: u.outpoint.txid, index: u.outpoint.index, amount: u.amount.toString(), daaScore: u.daaScore.toString() })),
    };
  }

  /** Refresh the cached virtual DAA score (the expiry gate). */
  async readDaa(): Promise<void> {
    try {
      this.registry.virtualDaa = await this.node.virtualDaa();
    } catch {
      /* node down: keep the last value */
    }
  }

  stop(): void {
    for (const t of this.#timers) clearInterval(t);
    this.#timers = [];
    this.totals.flush();
    this.node.close();
  }

  /** Once a second: the ladder, lost transactions, old race records, the sweep when due. */
  tick(now: number = this.#clock()): void {
    this.ladder.tick(now, this.node.up);
    this.totals.flush();
    this.relay.expire(now);
    this.chat?.sweep(now);
    this.emotes?.sweep(now);
    for (const [k, r] of this.#races) if (r.endedAt !== null && now - r.endedAt > LATE_MS) this.#races.delete(k);
    if (this.sweep && now - this.#lastSweep >= this.cfg.sweepEveryMs) {
      this.#lastSweep = now;
      void this.sweep.run();
      this.registry.prune(now);
      this.sponsor?.prune(now);
    }
  }

  // ---------------------------------------------------------------- config and me

  configWire(): ChainConfigWire {
    const w: ChainConfigWire = {
      enabled: this.cfg.onChain, walletRequired: this.cfg.walletRequired, cadenceMs: this.cfg.startRungMs, depositMinSompi: this.cfg.depositMinSompi.toString(),
      minKeepSompi: MIN_KEEP.toString(), raceGateSompi: RACE_GATE.toString(), templateHash: RACE_DEPOSIT_TEMPLATE_HASH,
      sponsor: this.sponsor !== null && this.sponsor.halted === null && this.sponsor.total < this.cfg.sponsor.total, depositCoinsMax: DEPOSIT_COINS_MAX,
    };
    if (this.cfg.lane !== '') w.lane = this.cfg.lane;
    return w;
  }

  meExtras(address: string, ip: string): { deposit: DepositWire | null; sponsorOffer: boolean } {
    const d = this.registry.openOf(address);
    return { deposit: d ? this.registry.wire(d) : null, sponsorOffer: this.sponsor !== null && d === null && this.sponsor.offer(address, ip) === null };
  }

  // ---------------------------------------------------------------- HTTP (/play/deposit*)

  /** The `/play/deposit*` routes; null when the path is not one of them. Throws DepositError. */
  async http(method: string, path: string, address: string, body: unknown, ip: string): Promise<unknown | null> {
    if (!this.cfg.onChain) return null;
    const o = (body ?? {}) as Record<string, unknown>;
    if (method === 'GET' && path === '/play/deposit/params') return this.params();
    if (method === 'GET' && path === '/play/deposit') return { deposits: this.registry.listOf(address).map((d) => this.registry.wire(d)) };
    if (method === 'GET' && path === '/play/deposit/wallet') return this.walletCoins(address);
    if (method === 'POST' && path === '/play/deposit') {
      if (!DepositRegistry.ownerOk(address)) throw new DepositError(400, 'owner', 'deposits need a Schnorr P2PK address');
      const d = await this.registry.register({ address, txid: String(o['txid'] ?? ''), depositId: String(o['depositId'] ?? ''), sessionPk: String(o['sessionPk'] ?? ''), expiryDaa: String(o['expiryDaa'] ?? '') });
      return this.registry.wire(d);
    }
    if (method === 'POST' && path === '/play/deposit/find') {
      // a deposit the tab may have paid without learning the txid: found at its address, or { found: false }
      if (!DepositRegistry.ownerOk(address)) throw new DepositError(400, 'owner', 'deposits need a Schnorr P2PK address');
      const d = await this.registry.findPaid({ address, depositId: String(o['depositId'] ?? ''), sessionPk: String(o['sessionPk'] ?? ''), expiryDaa: String(o['expiryDaa'] ?? '') });
      return d ? { found: true, txid: d.fundingTxid, deposit: this.registry.wire(d) } : { found: false };
    }
    if (method === 'POST' && path === '/play/deposit/sponsored') {
      if (!this.sponsor) throw new DepositError(404, 'sponsor-off', 'no sponsored races here');
      const d = await this.sponsor.fund({ address, ip, sessionPk: String(o['sessionPk'] ?? ''), depositId: String(o['depositId'] ?? '') });
      return this.registry.wire(d);
    }
    if (method === 'POST' && path === '/play/deposit/use') {
      // the tab plays with this deposit of yours (the one it holds the key for): the race gate, chat and emotes use it
      const d = this.registry.use(address, String(o['address'] ?? ''));
      if (!d) throw new DepositError(404, 'no-deposit', 'no open deposit of yours at that address');
      return this.registry.wire(d);
    }
    if (method === 'POST' && path === '/play/deposit/owner-refund') return this.ownerRefund(address, String(o['address'] ?? ''));
    if (method === 'POST' && path === '/play/deposit/withdraw') return this.withdrawHttp(address, o['tx']);
    if (path.startsWith('/play/dev/')) return this.#devHttp(method, path, address, o);
    return null;
  }

  /** `POST /play/deposit/withdraw { tx }`: one coin's session-signed `withdraw`, through the same checks as `chainTx`. */
  withdrawHttp(address: string, tx: unknown): Promise<{ ok: boolean; txid?: string; reason?: ChainRefusal }> {
    return new Promise((resolve) => {
      this.onTx({ address, playerId: '', room: null, seat: -1 }, { t: 'chainTx', kind: 'refund', id: 0, tx: tx as never }, (m) => {
        if (m.t === 'chainAck') resolve({ ok: m.ok, ...(m.txid ? { txid: m.txid } : {}), ...(m.reason ? { reason: m.reason } : {}) });
      });
    });
  }

  /** The local dev fake node's routes (null when there is none: a real server never has them). */
  async #devHttp(method: string, path: string, address: string, o: Record<string, unknown>): Promise<unknown | null> {
    const n = this.#dev;
    if (!n) return null;
    if (method === 'GET' && path === '/play/dev/utxos') {
      const spent = new Set<string>();
      for (const e of n.mempool.values()) for (const i of e.tx.inputs) spent.add(`${i.outpoint.txid}:${i.outpoint.index}`);
      const all = [...(await n.utxos([address])), ...(await n.pendingOutputs([address]))].filter((u) => !spent.has(`${u.outpoint.txid}:${u.outpoint.index}`));
      return { utxos: all.map((u) => ({ txid: u.outpoint.txid, index: u.outpoint.index, amount: u.amount.toString(), spk: toHex(u.spk) })) };
    }
    if (method === 'POST' && path === '/play/dev/faucet') {
      if (!this.#devFunded.has(address)) {
        this.#devFunded.add(address);
        n.fund(p2pkScriptOf(xOnlyKeyOfAddress(address)), 1_000n * 100_000_000n);
      }
      return { ok: true };
    }
    if (method === 'POST' && path === '/play/dev/shop-submit' && this.#devShop) {
      try {
        return this.#devShop.submit(o['tx']);
      } catch (e) {
        if (e instanceof DepositError) throw e;
        throw new DepositError(422, 'rejected', (e as Error).message);
      }
    }
    if (method === 'POST' && path === '/play/dev/submit') {
      let tx: ChainTx;
      try {
        tx = fromWire(o['tx']);
      } catch {
        throw new DepositError(400, 'bad-tx', 'not a transaction');
      }
      try {
        return { txid: await n.submit(tx) };
      } catch (e) {
        throw new DepositError(422, 'rejected', (e as Error).message);
      }
    }
    return null;
  }

  async params(): Promise<DepositParamsWire> {
    const daa = await this.node.virtualDaa();
    return {
      daaScore: daa.toString(), expiryDaa: expiryFor(daa).toString(), depositMinSompi: this.cfg.depositMinSompi.toString(), minKeepSompi: MIN_KEEP.toString(),
      raceGateSompi: RACE_GATE.toString(), templateHash: RACE_DEPOSIT_TEMPLATE_HASH, network: this.#network,
    };
  }

  /**
   * "Get it back now" (a lost tab): one unsigned `reclaim` per coin of the address's deposit at `depositAddress` (or
   * its open one), for the wallet to sign. The first is funded by the owner's largest UTXO; each next one by the
   * previous one's change (they chain), or the next UTXO when a change was too small to keep. Never for a sponsored
   * deposit (its owner is the sponsor).
   */
  async ownerRefund(address: string, depositAddress: string): Promise<OwnerRefundWire> {
    const d = depositAddress ? this.registry.listOf(address).find((x) => x.scriptAddress === depositAddress) : this.registry.openOf(address);
    if (!d || d.sponsored) throw new DepositError(404, 'no-deposit', 'no deposit of yours to get back');
    await this.registry.refresh(d).catch(() => {});
    const coins = d.coins.filter((c) => !c.closed).map((c) => c.accepted ?? c.head).filter((c): c is DepositCoin => c !== null);
    if (coins.length === 0) throw new DepositError(409, 'no-coin', 'the deposit has nothing left (already withdrawn or refunded)');
    const spk = p2pkScriptOf(d.state.ownerPk);
    const pool: P2pkUtxo[] = (await this.node.utxos([address])).filter((u) => u.address === address).sort((a, b) => (b.amount > a.amount ? 1 : -1))
      .map((u) => ({ outpoint: u.outpoint, amount: u.amount, spk }));
    if (pool.length === 0) throw new DepositError(409, 'no-funds', 'your wallet needs a little KAS for the network fee');
    const reclaims: ReclaimWire[] = [];
    for (const coin of coins) {
      const own = pool.shift();
      if (!own) throw new DepositError(409, 'no-funds', 'your wallet needs a little more KAS for the network fees');
      const built = buildReclaim({ coin, ownerFunding: [own] });
      if (built.tx.outputs.length === 2) pool.unshift({ outpoint: { txid: built.txid, index: 1 }, amount: built.tx.outputs[1]!.value, spk });
      reclaims.push({ tx: toWire(built.tx), signInputs: built.toSign.map((x) => x.index), feeSompi: built.fee.toString(), txid: built.txid, valueSompi: coin.value.toString() });
    }
    const total = coins.reduce((a, c) => a + c.value, 0n);
    const fee = reclaims.reduce((a, r) => a + BigInt(r.feeSompi), 0n);
    return { ...reclaims[0]!, feeSompi: fee.toString(), reclaims, totalSompi: total.toString() };
  }

  // ---------------------------------------------------------------- races

  /** Wallet-required mode: may this address take a seat now? */
  gate(address: string | null | undefined): { ok: true } | { ok: false; reason: 'top-up' | 'no-deposit' | 'expired' } {
    const g = this.registry.gate(address);
    return g.ok ? { ok: true } : g;
  }

  /** A race loads: its chain id, the room's rung, and who records (seats whose deposit passes the gate). */
  raceStart(room: string, race: number, seats: readonly { seat: number; address: string | null | undefined }[], tickNow: () => number): Map<number, RaceChainWire> {
    const now = this.#clock();
    const rc: RaceChain = { room, race, raceId: randomBytes16(), rung: this.ladder.rungOf(room, now), seats: new Map(), tickNow, endedAt: null };
    const out = new Map<number, RaceChainWire>();
    for (const s of seats) {
      const g = this.registry.gate(s.address);
      const w: RaceChainWire = { raceId: toHex(rc.raceId), cadenceMs: rc.rung };
      if (this.cfg.lane !== '') w.lane = this.cfg.lane;
      if (g.ok && s.address) {
        rc.seats.set(s.seat, { address: s.address, deposit: g.deposit, records: 0, moves: 0, fee: 0n, landMs: [], recorded: [] });
        this.registry.countRace(g.deposit);
      } else w.paused = true;
      out.set(s.seat, w);
    }
    this.ladder.racing(room, rc.seats.size, now);
    this.#races.set(`${room}#${race}`, rc);
    return out;
  }

  /** A race ended: per-seat results from what was relayed, compared with the server's input log (information only). */
  raceEnded(room: string, race: number, log: readonly [number, number, number][]): Map<number, ChainResultWire> {
    const rc = this.#races.get(`${room}#${race}`);
    const out = new Map<number, ChainResultWire>();
    if (!rc) return out;
    rc.endedAt = this.#clock();
    for (const [seat, s] of rc.seats) {
      const theirs = log.filter((e) => e[1] === seat).map((e) => [e[0], e[2]] as [number, number]);
      const unmatched = countUnmatched(s.recorded, theirs);
      const avg = s.landMs.length ? s.landMs.reduce((a, b) => a + b, 0) / s.landMs.length : 0;
      const w: ChainResultWire = { tx: s.records, moves: s.moves, feeSompi: s.fee.toString(), avgMs: Math.round(avg), matched: unmatched === 0 ? true : unmatched };
      if (s.deposit.sponsored) w.sponsored = true;
      out.set(seat, w);
      this.registry.recordRace({ raceId: toHex(rc.raceId), seat, address: s.address, records: s.records, moves: s.moves, feeSompi: s.fee, avgMs: avg, matched: unmatched, sponsored: s.deposit.sponsored });
    }
    return out;
  }

  roomClosed(room: string): void {
    this.ladder.forget(room);
    this.chat?.close(room);
    this.emotes?.close(room);
  }

  // ---------------------------------------------------------------- chat

  /** May this address chat (read-only without a deposit; a sponsored coin: 10 lines)? */
  canChat(address: string | null | undefined): boolean {
    if (!this.chat) return true;
    return this.registry.canChat(address, this.cfg.sponsor.chatLines);
  }

  stampLine(room: string, line: ChatLine, address: string | null | undefined): void {
    this.chat?.stamp(room, line, address ?? null, this.registry.canChat(address, this.cfg.sponsor.chatLines));
  }

  saltHex(room: string): string | undefined {
    return this.chat?.saltHex(room);
  }

  // ---------------------------------------------------------------- emotes

  /**
   * An emote the room relays (after its flood guard): its room seq, and 'pending' when the sender's tab is to record it
   * (a deposit that can record, not sponsored). Null with emotes off chain: the emote goes out as before.
   */
  stampEmote(room: string, address: string | null | undefined, emote: number): { seq: number; chain?: 'pending' } | null {
    if (!this.emotes) return null;
    const s = this.emotes.stamp(room, address ?? null, emote, this.registry.canEmote(address));
    return s.pending ? { seq: s.seq, chain: 'pending' } : { seq: s.seq };
  }

  // ---------------------------------------------------------------- chainTx

  /**
   * A tab's `chainTx`. `ctx`: who sent it (the signed-in address, the player id), the room it is in, its seat in the
   * current race (-1: none). Answers `chainAck` through `reply`; relays when every check passes.
   */
  onTx(ctx: { address: string | null; playerId: string; room: string | null; seat: number }, msg: Extract<ClientMsg, { t: 'chainTx' }>, reply: (m: ServerMsg) => void): void {
    const refuse = (reason: ChainRefusal, txid?: string) => {
      this.counts.refused.set(reason, (this.counts.refused.get(reason) ?? 0) + 1);
      reply(txid ? { t: 'chainAck', id: msg.id, ok: false, txid, reason } : { t: 'chainAck', id: msg.id, ok: false, reason });
    };
    if (!this.cfg.onChain) return refuse('off');
    if (!ctx.address) return refuse('signin-required');
    let tx: ChainTx;
    try {
      tx = fromWire(msg.tx);
    } catch (e) {
      if (e instanceof ChainTxError) return refuse('bad-tx');
      throw e;
    }
    const txid = txidOf(tx);
    // the deposit is the one input 0 spends a coin of (a player may hold one deposit per browser); else the active one,
    // whose checks then name what is wrong
    const d = (tx.inputs[0] ? this.registry.ofCoin(ctx.address, tx.inputs[0].outpoint) : null) ?? this.registry.openOf(ctx.address);
    // a closing deposit takes no more records; the withdraws of its other coins still go
    if (!d || (d.status === 'closing' && msg.kind !== 'refund')) return refuse('no-deposit', txid);
    // past the expiry the keyless refund may take the coin at any moment: no more records (a withdraw still goes)
    if (msg.kind !== 'refund' && this.registry.expired(d)) return refuse('no-deposit', txid);
    // every open coin's head and last accepted coin: input 0 must be one of them (by outpoint)
    const open = d.coins.filter((c) => !c.closed && c.closing === null);
    const coins = open.flatMap((c) => [c.head, c.accepted]);
    const track: CoinTrack | undefined = tx.inputs[0] ? open.find((c) => [c.head, c.accepted].some((x) => x !== null && x.outpoint.txid === tx.inputs[0]!.outpoint.txid && x.outpoint.index === tx.inputs[0]!.outpoint.index)) : undefined;
    const coinKey = `${d.id}:${track?.slot ?? -1}`;
    const inflight = this.#inflight.get(coinKey) ?? 0;
    if (msg.kind !== 'refund' && inflight >= this.cfg.pendingPerCoin) return refuse('rate', txid);
    let seat: SeatChain | undefined;
    let chatLine: { room: string; seq: number; payload: Uint8Array; lineId: number } | undefined;
    let emoted: { room: string; list: readonly RecordedEmote[] } | undefined;
    let fee = 0n;
    let moves = 0;
    let coin: DepositCoin;
    let roomKey: string | null = ctx.room;
    if (msg.kind === 'batch') {
      const rc = msg.race !== undefined && ctx.room ? this.#races.get(`${ctx.room}#${msg.race}`) : undefined;
      // the seat this address recorded in that race (a reconnect may have moved the player id, never the address)
      const entry = rc ? [...rc.seats.entries()].find(([, s]) => s.address === ctx.address) : undefined;
      if (!rc || !entry) return refuse('wrong-race', txid);
      seat = entry[1];
      // a sponsored coin pays for the one race it was gated for, never another deposit's race
      if (d.sponsored && seat.deposit !== d) return refuse('no-deposit', txid);
      const maxTick = rc.endedAt === null ? Math.min(MAX_RACE_TICK, rc.tickNow() + 180) : MAX_RACE_TICK;
      const r = checkBatch(tx, { coins, raceId: rc.raceId, seat: entry[0], lane: this.cfg.lane, maxTick });
      if (!r.ok) return refuse(r.reason, txid);
      ({ fee, moves, coin } = r);
      roomKey = rc.room;
    } else if (msg.kind === 'chat') {
      if (!this.chat || !ctx.room || msg.seq === undefined) return refuse('off', txid);
      const exp = this.chat.take(ctx.room, msg.seq, ctx.address);
      if (!exp) return refuse('wrong-line', txid);
      const r = checkChat(tx, { coins, expected: exp.payload, lane: this.cfg.lane });
      if (!r.ok) {
        this.chat.restore(ctx.room, msg.seq, ctx.address, exp.payload, exp.lineId);
        return refuse(r.reason, txid);
      }
      if (d.sponsored && d.chatLines >= this.cfg.sponsor.chatLines) return refuse('sponsor-chat-limit', txid);
      ({ fee, coin } = r);
      chatLine = { room: ctx.room, seq: msg.seq, payload: exp.payload, lineId: exp.lineId };
    } else if (msg.kind === 'emote') {
      const emotes = this.emotes;
      if (!emotes || !this.chat || !ctx.room) return refuse('off', txid);
      const room = ctx.room;
      const address = ctx.address;
      const r = checkEmote(tx, { coins, roomTag: roomTag(this.chat.salt(room)), mine: (list) => emotes.match(room, address, list), lane: this.cfg.lane });
      if (!r.ok) return refuse(r.reason, txid);
      if (d.sponsored) return refuse('wrong-emote', txid); // never stamped 'pending': a sponsored coin is for its race
      ({ fee, coin } = r);
      emoted = { room, list: r.emotes };
    } else {
      const r = checkRefund(tx, coins);
      if (!r.ok) return refuse(r.reason, txid);
      ({ fee, coin } = r);
      roomKey = null;
    }
    const isRecord = msg.kind !== 'refund';
    const t = track!; // the checks above found input 0 among the open coins
    const next: DepositCoin | null = isRecord ? { outpoint: { txid, index: 0 }, value: tx.outputs[0]!.value, state: d.state } : null;
    const addressOf = ctx.address;
    const job: RelayJob = {
      tx, txid, fee, kind: msg.kind, room: roomKey, spends: `${coin.outpoint.txid}:${coin.outpoint.index}`,
      onLanded: (ms) => {
        this.#inflight.set(coinKey, Math.max(0, (this.#inflight.get(coinKey) ?? 1) - 1));
        if (seat) seat.landMs.push(ms);
        if (!isRecord) this.registry.coinClosed(d, t, 'refunded', txid);
        if (chatLine) {
          this.chat?.landed(chatLine.room, chatLine.seq, txid);
          this.host?.sendRoom(chatLine.room, { t: 'chainLanded', txid, ms, seq: chatLine.seq, from: ctx.playerId });
        } else if (emoted) {
          // every tab in the room may show the emote's "on Kaspa" tick (older pages see a txid that is not theirs)
          this.host?.sendRoom(emoted.room, { t: 'chainLanded', txid, ms, from: ctx.playerId, emotes: emoted.list.map((e) => e.seq) });
        }
        else this.host?.sendTo(addressOf, { t: 'chainLanded', txid, ms });
      },
      onLost: (why, detail) => {
        this.#inflight.set(coinKey, Math.max(0, (this.#inflight.get(coinKey) ?? 1) - 1));
        this.#log(`chain: ${msg.kind} ${txid} lost (${why}: ${detail})`);
        if (isRecord) this.registry.rewind(d, t);
        else if (t.closing === txid) this.registry.reopen(d, t);
        // an emote record the node never took (down, or lost): the tab rebuilds the coin's chain and sends it again
        if (emoted && why !== 'rejected') this.emotes?.restore(emoted.room, addressOf, emoted.list);
        this.host?.sendTo(addressOf, { t: 'chainAck', id: msg.id, ok: false, txid, reason: why === 'node-down' ? 'node-down' : 'rejected' });
      },
    };
    const err = this.relay.enqueue(job);
    if (err) {
      if (chatLine) this.chat?.restore(chatLine.room, chatLine.seq, addressOf, chatLine.payload, chatLine.lineId);
      return refuse(err, txid);
    }
    if (emoted) this.emotes?.take(emoted.room, emoted.list);
    this.#inflight.set(coinKey, inflight + 1);
    // each coin is a sequential chain of unaccepted records: a deep chain on one coin means the node is not keeping
    // up with this room, a fallback-ladder trigger like slow landings
    if (roomKey && inflight + 1 >= this.cfg.depthTrigger) this.ladder.trouble(roomKey, this.#clock());
    if (inflight + 1 > this.maxDepth) this.maxDepth = inflight + 1;
    if (next) this.registry.advance(d, t, next);
    else this.registry.closing(d, txid, t);
    if (seat) {
      seat.records++;
      seat.moves += moves;
      seat.fee += fee;
      for (const m of decodeMovesSafe(tx.payload)) seat.recorded.push(m);
    }
    if (chatLine) this.registry.countChat(d);
    this.counts.relayed.set(msg.kind, (this.counts.relayed.get(msg.kind) ?? 0) + 1);
    reply({ t: 'chainAck', id: msg.id, ok: true, txid });
  }
}

function decodeMovesSafe(p: Uint8Array): [number, number][] {
  if (p.length < 24 || p[3] !== 0x08) return [];
  const n = p[23]!;
  const out: [number, number][] = [];
  for (let i = 0; i < n && 24 + 3 * i + 2 < p.length; i++) out.push([(p[24 + 3 * i]! << 8) | p[25 + 3 * i]!, p[26 + 3 * i]!]);
  return out;
}

/**
 * How many of the server's applied inputs of a seat have no recorded press: the same action tagged at or up to 30 ticks
 * before the applied tick (a late input is applied at the server's next tick; docs/NET_PROTOCOL.md).
 */
export function countUnmatched(recorded: readonly [number, number][], applied: readonly [number, number][]): number {
  const left = recorded.slice().sort((a, b) => a[0] - b[0]);
  let missing = 0;
  for (const [t, a] of applied) {
    const i = left.findIndex(([rt, ra]) => ra === a && rt <= t && t - rt <= 30);
    if (i < 0) missing++;
    else left.splice(i, 1);
  }
  return missing;
}

export { fromHex };
