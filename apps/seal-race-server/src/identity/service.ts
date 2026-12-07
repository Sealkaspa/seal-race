/**
 * Kaspa identity for the game server (kept deliberately small: nothing to operate and nothing to watch).
 *
 * HTTP, same origin as the game (`/play/*` on the game port; Caddy already proxies it):
 *   GET  /play/config                     what this server offers (off = free play only)
 *   POST /play/challenge, /play/session   the signed sign-in (`session.ts`)
 *   GET  /play/me                         Bearer: name, badges, stats, owned items, the sponsor flag
 *   GET  /play/leaderboard?season=&by=    a month's top 50 (wins | races | coins | glacier-run | ice-canyon)
 *   GET  /play/shop                       the catalogue for this network
 *   POST /play/shop/claim                 Bearer { itemId, txid }: the payment checked on L1, then the item is owned; a claim
 *                                         not settled yet is kept and checked again by the server (retryClaims)
 *   GET  /play/tx/<txid>                  a transaction's depth (the tip toast)
 *
 * The room server calls `authOf` (the socket's `auth` message), `shown` / `badges` / `unlocked` and `raceEnded`. The
 * race result recorded is always the server's own (`ServerRace.results` + its sim state), never a client claim.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { allUnlocked, badgesOf, bundlePriceKas, earnedItemIds, ownedItemIds, seasonOf, shopBundlesFor, shopItemsFor, SOMPI_PER_KAS, unlockedBy } from '@kasseal/seal-race-net';
import type { KaspaStatsWire, LeaderboardBy, LeaderboardWire, PlayConfigWire, PlayMeWire, RaceResults, ShopClaimWire, TxStatusWire } from '@kasseal/seal-race-net';
import { pickupTaken, trackPickups } from '@kasseal/seal-race-sim';
import type { RaceState } from '@kasseal/seal-race-sim';
import type { IdentityConfig } from './config.ts';
import { KeyedLimiter } from '../limits.ts';
import { depthOf, judgePayment, KaspaRestSource } from './l1.ts';
import type { L1Tx, TxDepth, TxSource } from './l1.ts';
import { DailySnapshots } from './snapshots.ts';
import { join } from 'node:path';
import { NameLookup } from './names.ts';
import type { ShownName } from './names.ts';
import { IdentityError, PlaySessions } from './session.ts';
import { IdentityStore } from './store.ts';
import { rankedSeats } from './ranked.ts';
import type { ChainGame } from './chain/game.ts'; // CHAIN
import { DepositError } from './chain/deposits.ts'; // CHAIN
import { ShopClaimError } from './chain/shop.ts'; // CHAIN
import { KaspaTotals } from './chain/totals.ts';
import type { CompetitorRef } from './ranked.ts';
import { ShareCards, ShareError } from '../share/service.ts'; // SHARE

export interface IdentityDeps {
  clock?: () => number;
  txSource?: TxSource;
  names?: NameLookup;
  store?: IdentityStore;
  /** CHAIN: Race on Kaspa (deposits, sponsor, Shop reads); null / absent = off. */
  chain?: ChainGame | null;
}

/** One human of a finished race, as the room server knows them (`ranked.ts`: ip and inputs decide who competed). */
export interface RaceHumanRef extends CompetitorRef {
  id: string;
}

const BY: readonly LeaderboardBy[] = ['wins', 'races', 'coins', 'glacier-run', 'ice-canyon'];
const MAX_BODY = 4096;
const TOP = 50;
/** Unsettled Shop claims kept per address (a claim past it is refused until some settle). */
const PENDING_CLAIMS_MAX = 10;
/**
 * A claimed txid the Kaspa API never knew this long after its first claim is dropped (a real payment is known within
 * seconds; sign-ins are free, so junk txids must not stay for long).
 */
export const PENDING_UNSEEN_MS = 10 * 60_000;
/** A claim whose transaction the Kaspa API did know once, but no longer finds, is dropped after this long. */
const PENDING_NOT_FOUND_MS = 24 * 3_600_000;
/** Never-seen claims kept over every address at once: past it a new one is not kept (the tab asks again). */
export const PENDING_UNSEEN_MAX = 500;
/** How often the server checks the unsettled Shop claims again. */
const SHOP_RETRY_MS = 30_000;

export class Identity {
  readonly cfg: IdentityConfig;
  readonly sessions: PlaySessions;
  readonly store: IdentityStore;
  readonly names: NameLookup;
  /** SHARE: race and outfit share cards (`/r/`, `/f/`, `/play/og/`). */
  readonly share: ShareCards;
  /** CHAIN: Race on Kaspa, when on. */
  chain: ChainGame | null;
  readonly #src: TxSource;
  /** The trackers' totals when Race on Kaspa is off (plain Shop purchases only). */
  #totals: KaspaTotals | null = null;
  readonly #clock: () => number;
  readonly #post = new KeyedLimiter(20, 3_000);
  readonly #read = new KeyedLimiter(60, 500);
  /**
   * Shop claims per IP, every ask counted, the tab's repeated asks about the same payment included (it asks every 1.5 s
   * at first, then every 4 s; a 429 makes it wait and ask again).
   */
  readonly #claims = new KeyedLimiter(12, 1_500);
  /** New never-seen claims kept per IP (10, then one a minute): free sign-ins cannot fill the kept list. */
  readonly #keepPerIp = new KeyedLimiter(10, 60_000);
  readonly #badges = new Map<string, string[]>();
  readonly #jobs: ReturnType<typeof setTimeout>[] = [];
  /** Called when a name lookup finishes, so the rooms can redraw the tag. */
  onName: ((address: string, shown: ShownName) => void) | null = null;

  constructor(cfg: IdentityConfig, allowedOrigins: readonly string[], deps: IdentityDeps = {}) {
    this.cfg = cfg;
    this.#clock = deps.clock ?? Date.now;
    this.sessions = new PlaySessions({ network: cfg.network, secret: cfg.secret, allowedOrigins, clock: this.#clock });
    this.store = deps.store ?? new IdentityStore(cfg.dataDir);
    this.names = deps.names ?? new NameLookup(cfg.kassealApi);
    this.#src = deps.txSource ?? new KaspaRestSource(cfg.kaspaRest);
    this.chain = deps.chain ?? null;
    // SHARE: the cards read the shop tables and the Locker (Shop contract on) for owned items and the donation total
    this.share = new ShareCards({
      store: this.store, names: this.names, chainOwned: (a) => this.chain?.shop?.ownedCached(a) ?? [], clock: this.#clock,
      publicUrl: cfg.publicUrl ?? allowedOrigins[0] ?? 'http://127.0.0.1:5288', tryOn: cfg.tryOn,
    });
  }

  close(): void {
    for (const t of this.#jobs) clearTimeout(t);
    this.#jobs.length = 0;
    this.share.close(); // SHARE
    this.store.close();
  }

  // ---------------------------------------------------------------- room hooks

  /** The address of a socket's session token, or null (a bad or expired token is simply "not signed in"). */
  authOf(token: string | null | undefined): string | null {
    const a = this.sessions.holder(token);
    if (a === null) return null;
    this.store.seen(a, this.#clock());
    void this.names.resolve(a).then((v) => this.onName?.(a, v));
    return a;
  }

  /** The tag name to show now (cached lookup or a short address). */
  shown(address: string): ShownName {
    return this.names.now(address);
  }

  badges(address: string): string[] {
    let b = this.#badges.get(address);
    if (b === undefined) {
      b = badgesOf(this.store.allTime(address));
      this.#badges.set(address, b);
    }
    return b;
  }

  /** `field:value` loadout keys the address's shop items unlock. */
  unlocked(address: string | null | undefined): ReadonlySet<string> {
    if (this.cfg.tryOn) return allUnlocked(); // free try-on: everything, signed in or not
    if (!address) return new Set();
    const shop = this.chain?.shop; // CHAIN: items in the player's Locker on chain
    const earned = earnedItemIds(this.store.allTime(address)); // the Gold Seal after a first win
    return unlockedBy([...this.store.owned(address), ...earned, ...(shop ? shop.ownedCached(address) : [])]);
  }

  /**
   * A race ended: put each signed-in human's address on their result row (for Tip) and record the race for them from
   * the server's own results and sim state. Rows driven by the AFK autopilot are not recorded. Wins and podiums count
   * only in a ranked race and only for a human who competed in it (`ranked.ts`: public room, 2+ signed-in humans who
   * raced, from 2+ networks); every other recorded race adds races, coins and best times only.
   */
  raceEnded(results: RaceResults, humans: readonly RaceHumanRef[], state: RaceState, isPublic: boolean): Set<number> {
    const now = this.#clock();
    const pb = new Set<number>(); // SHARE: seats that beat their own best on this track (the share card's PERSONAL BEST)
    const season = seasonOf(now);
    const rankedFor = rankedSeats(isPublic, humans, state, this.cfg.minHumans);
    const coins = trackPickups(state.config.track, 'coin');
    for (const h of humans) {
      if (h.address === null) continue;
      const row = results.rows.find((r) => r.seat === h.seat);
      if (!row) continue;
      row.addr = h.address;
      if (row.auto || row.isBot) continue;
      let air = 0;
      for (const c of coins) if (c.air && pickupTaken(state, 'coin', h.seat, c.id)) air++;
      const seal = state.seals[h.seat];
      // SHARE: a personal best, against the best kept before this race (tracks with a leaderboard time only)
      const bestKey = results.track === 'glacier-run' ? 'bestGlacierMs' : results.track === 'ice-canyon' ? 'bestCanyonMs' : null;
      if (bestKey && !row.dnf && row.timeMs !== null) {
        const prior = this.store.allTime(h.address)[bestKey];
        if (prior === null || row.timeMs < prior) pb.add(h.seat);
      }
      this.store.record({
        address: h.address, season, finished: !row.dnf && row.timeMs !== null, ranked: rankedFor.has(h.seat), place: row.place, timeMs: row.timeMs,
        track: results.track, coins: row.coins ?? 0, airCoins: air, storm: seal?.stormGrant === 1,
      });
      this.#badges.delete(h.address);
    }
    return pb;
  }

  // ---------------------------------------------------------------- HTTP

  /** Handle a `/play/*` request; false when the path is not one of ours. */
  async http(req: IncomingMessage, res: ServerResponse, ip: string): Promise<boolean> {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    if (!path.startsWith('/play/')) return false;
    const send = (status: number, body: unknown) => {
      if (res.headersSent) return;
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      const now = this.#clock();
      if (path.startsWith('/play/og/') && (await this.share.http(req, res, ip))) return true; // SHARE: the card PNGs (own limits)
      if (req.method === 'POST') {
        if (!this.#post.take(ip, now)) throw new IdentityError(429, 'rate-limited', 'too many requests; try again shortly');
        const origin = req.headers.origin;
        const body = await readJson(req, path === '/play/dev/shop-submit' ? 64 * 1024 : MAX_BODY); // CHAIN: a signed Shop purchase (dev fake node only) carries its programs
        if (path === '/play/challenge') return send(200, this.sessions.challenge(body, origin)), true;
        if (path === '/play/session') return send(200, this.sessions.open(body, origin)), true;
        if (path === '/play/share/fit') { // SHARE: the signed-in player's outfit link
          this.sessions.domainOf(origin);
          return send(200, this.share.shareFit(this.sessions.require(req.headers.authorization), body)), true;
        }
        if (path === '/play/shop/claim') {
          this.sessions.domainOf(origin);
          const who = this.sessions.require(req.headers.authorization);
          if (!this.#claims.take(ip, now)) throw new IdentityError(429, 'rate-limited', 'too many requests; try again shortly');
          // CHAIN: with the Shop contract on, the claim is a chain read of the purchase
          if (this.chain?.shop) {
            const r = await this.chain.shop.claim(who, (body as Record<string, unknown> | null)?.['txid']);
            return send(200, r.status === 'owned' ? { status: 'owned', itemId: r.items[r.items.length - 1] ?? '', txid: r.txid, items: r.items, locker: r.locker } : r), true;
          }
          return send(200, await this.claim(who, body, ip)), true;
        }
        if (this.chain && (path.startsWith('/play/deposit') || path.startsWith('/play/dev/'))) { // CHAIN (dev/: the local fake node only)
          this.sessions.domainOf(origin);
          const r = await this.chain.http('POST', path, this.sessions.require(req.headers.authorization), body, ip);
          if (r !== null) return send(200, r), true;
        }
        throw new IdentityError(404, 'not-found', 'no such route');
      }
      if (req.method !== 'GET') throw new IdentityError(405, 'method', 'GET or POST');
      if (!this.#read.take(ip, now)) throw new IdentityError(429, 'rate-limited', 'too many requests; try again shortly');
      if (path === '/play/config') return send(200, this.config()), true;
      if (path === '/play/me') {
        const who = this.sessions.require(req.headers.authorization);
        const me: PlayMeWire = this.me(who);
        if (this.chain?.cfg.onChain) Object.assign(me, this.chain.meExtras(who, ip)); // CHAIN: deposit, sponsor offer
        if (this.chain?.shop) { // CHAIN: the Locker on chain
          me.locker = await this.chain.shop.lockerOf(who);
          me.owned = [...new Set([...me.owned, ...this.chain.shop.ownedCached(who)])];
        }
        return send(200, me), true;
      }
      if (this.chain && (path === '/play/deposit' || path === '/play/deposit/params' || path === '/play/deposit/wallet' || path === '/play/dev/utxos')) { // CHAIN
        const r = await this.chain.http('GET', path, this.sessions.require(req.headers.authorization), null, ip);
        if (r !== null) return send(200, r), true;
      }
      if (this.chain?.shop && path === '/play/shop/cell') return send(200, await this.chain.shop.cells(1)), true; // CHAIN
      if (path === '/play/stats/kaspa') return send(200, this.kaspaStats()), true; // the Leaderboard trackers
      if (path === '/play/leaderboard') return send(200, this.leaderboard(url.searchParams.get('season'), url.searchParams.get('by'))), true;
      if (path === '/play/shop') return send(200, { network: this.cfg.network, address: this.cfg.shopAddress || null, items: this.cfg.shopAddress ? shopItemsFor(this.cfg.network) : [], bundles: this.cfg.shopAddress ? shopBundlesFor(this.cfg.network) : [] }), true;
      const tx = /^\/play\/tx\/([0-9a-f]{64})$/.exec(path);
      if (tx) return send(200, await this.txStatus(tx[1]!)), true;
      throw new IdentityError(404, 'not-found', 'no such route');
    } catch (e) {
      if (e instanceof IdentityError) send(e.status, { error: e.code, detail: e.message });
      else if (e instanceof DepositError || e instanceof ShopClaimError) send(e.status, { error: e.code, detail: e.message }); // CHAIN
      else if (e instanceof ShareError) send(e.status, { error: e.code, detail: e.message }); // SHARE
      else send(502, { error: 'upstream', detail: 'try again shortly' });
      return true;
    }
  }

  config(): PlayConfigWire {
    return {
      enabled: true, network: this.cfg.network, profileBase: this.cfg.profileBase,
      shopAddress: this.cfg.shopAddress || null, explorerTx: this.cfg.explorerTx, tryOn: this.cfg.tryOn,
      ...(this.chain ? { chain: this.chain.configWire() } : {}), // CHAIN
    };
  }

  me(address: string): PlayMeWire & { eligibleForSponsoredRace: boolean } {
    const shown = this.names.now(address);
    void this.names.resolve(address);
    return {
      address, name: shown.name, kaspaName: shown.kaspaName, badges: this.badges(address), stats: this.store.allTime(address),
      owned: [...this.store.owned(address), ...earnedItemIds(this.store.allTime(address))],
      pendingClaims: this.store.pendingClaims(address).map((c) => ({ itemId: c.itemId, txid: c.txid, firstAt: c.firstAt })),
      // Sponsor hook: true while Kasseal never sponsored this address
      eligibleForSponsoredRace: this.store.sponsorEligible(address),
    };
  }

  leaderboard(rawSeason: string | null, rawBy: string | null): LeaderboardWire {
    const season = rawSeason !== null && /^\d{4}-\d{2}$/.test(rawSeason) ? rawSeason : seasonOf(this.#clock());
    const by = (BY as readonly string[]).includes(rawBy ?? '') ? (rawBy as LeaderboardBy) : 'wins';
    const rows = this.store.top(season, by, TOP).map((r, i) => ({ rank: i + 1, address: r.address, name: this.names.now(r.address).name, value: r.value, badges: this.badges(r.address) }));
    for (const r of rows) void this.names.resolve(r.address);
    return { season, by, rows, seasons: this.store.seasons() };
  }

  /** `GET /play/stats/kaspa`: raised for the Kaspa dollar fund by the Shop, and fees paid to miners (cached in `totals.ts`). */
  kaspaStats(): KaspaStatsWire {
    // the chain game's totals (it adds the miners' fees as records land); without it the plain Shop purchases still count
    const t = (this.chain?.totals ?? (this.#totals ??= new KaspaTotals(this.store.db, this.#clock))).snapshot();
    return {
      network: this.cfg.network, donatedSompi: t.donatedSompi.toString(), purchases: t.purchases,
      minersSompi: t.minersSompi.toString(), txCount: t.txCount, since: t.since,
    };
  }

  /** A Shop claim (`POST /play/shop/claim`; `ip` absent: the server's own retry, which no IP limit counts). */
  async claim(address: string, body: unknown, ip?: string): Promise<ShopClaimWire> {
    if (!this.cfg.shopAddress) throw new IdentityError(404, 'shop-off', 'the shop is not open');
    const o = (body ?? {}) as Record<string, unknown>;
    const txid = typeof o['txid'] === 'string' ? o['txid'].toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(txid)) throw new IdentityError(400, 'bad-request', 'txid: 64 hex characters');
    // settled here, one way or the other: the claim is no longer kept
    const settle = <T>(v: T): T => {
      this.store.dropPendingClaim(txid, address);
      return v;
    };
    // an item, or a bundle (The Sutton Package) priced for this buyer (less the parts they already own)
    const single = shopItemsFor(this.cfg.network).find((i) => i.id === o['itemId']);
    const bundle = single ? undefined : shopBundlesFor(this.cfg.network).find((b) => b.id === o['itemId']);
    if (!single && !bundle) throw settle(new IdentityError(404, 'no-item', 'no such item here'));
    const item = { id: (single ?? bundle)!.id, priceKas: single ? single.priceKas : (bundlePriceKas(bundle!, this.store.owned(address)) ?? 0) };
    // one txid = one purchase
    const prior = this.store.purchaseOf(txid);
    if (prior) {
      if (prior.address === address && prior.itemId === item.id) return settle({ status: 'owned', itemId: item.id, txid });
      throw settle(new IdentityError(409, 'txid-used', 'this payment was already used for a purchase'));
    }
    if (ownedItemIds(this.store.owned(address)).has(item.id) || (bundle && bundlePriceKas(bundle, this.store.owned(address)) === null)) {
      throw settle(new IdentityError(409, 'already-owned', 'you already own this item'));
    }
    const now = this.#clock();
    const kept = this.store.pendingClaimOf(txid, address);
    if (!kept && this.store.pendingClaims(address).length >= PENDING_CLAIMS_MAX) {
      throw new IdentityError(429, 'too-many-pending', 'several of your payments are still confirming; try again once they are done');
    }
    // the payment's age counts from its first claim: a claim that waited (the Kaspa API down, a slow network) is not "too old"
    const firstAt = kept ? Math.min(kept.firstAt, now) : now;
    /**
     * Keep the claim for later checks. A new one the Kaspa API does not know (yet) is kept only within the limits (per IP,
     * and over every address): past them it is not kept, and the tab, which asks again by itself, is told to wait.
     */
    const keep = (seen: boolean | null): boolean => {
      if (!kept && seen !== true) {
        if (this.store.pendingClaimCount(true) >= PENDING_UNSEEN_MAX) return false;
        if (ip !== undefined && !this.#keepPerIp.take(ip, now)) return false;
      }
      this.store.addPendingClaim({ txid, address, itemId: item.id, at: firstAt });
      if (seen !== null) this.store.claimChecked(txid, address, now, seen);
      return true;
    };
    const busy = () => new IdentityError(429, 'busy', 'many payments are confirming right now; this one is checked again when you ask');
    let tx: L1Tx | null;
    let depth: TxDepth;
    try {
      tx = await this.#src.tx(txid);
      depth = await depthOf(this.#src, tx);
    } catch (e) {
      keep(null); // the Kaspa API is down or slow: checked again by the server (retryClaims) and by the tab
      throw e;
    }
    const v = judgePayment(tx, depth, {
      sender: address, receiver: this.cfg.shopAddress, priceSompi: BigInt(Math.round(item.priceKas * SOMPI_PER_KAS)),
      now: firstAt, maxAgeMs: this.cfg.shopMaxAgeMs,
    });
    if (!v.ok) {
      if (v.pending) {
        // never known to the Kaspa API ten minutes after its first claim: not a payment that will show up (a mistyped
        // txid, another network, junk); one it knew once and lost is given a day
        const seenBefore = kept?.seenAt !== null && kept?.seenAt !== undefined;
        if (v.reason === 'not-found' && now - firstAt > (seenBefore ? PENDING_NOT_FOUND_MS : PENDING_UNSEEN_MS)) throw settle(new IdentityError(422, 'not-found', 'this payment was not found on Kaspa'));
        if (!keep(tx !== null)) throw busy();
        return { status: 'pending', reason: v.reason, confirmations: v.confirmations };
      }
      throw settle(new IdentityError(422, v.reason, PAYMENT_TEXT[v.reason]));
    }
    if (!this.store.addPurchase({ txid, address, itemId: item.id, sompi: v.paidSompi, at: now })) {
      throw settle(new IdentityError(409, 'txid-used', 'this payment was already used for a purchase'));
    }
    return settle({ status: 'owned', itemId: item.id, txid });
  }

  /**
   * Check the unsettled Shop claims again (every SHOP_RETRY_MS, `limit` a pass): a payment the tab stopped asking about
   * (closed, offline) still becomes owned once Kaspa has it. The order is fair (`claimsToRetry`): payments the Kaspa API
   * has seen first, newest first, then never-seen txids round robin over addresses, least recently checked first. Stops
   * at the first upstream error (the Kaspa API down). `left`: claims still kept, all of them.
   */
  async retryClaims(limit = 50): Promise<{ owned: number; left: number }> {
    let owned = 0;
    for (const c of this.store.claimsToRetry(limit)) {
      try {
        if ((await this.claim(c.address, { itemId: c.itemId, txid: c.txid })).status === 'owned') owned++;
      } catch (e) {
        if (!(e instanceof IdentityError)) break; // upstream: the next pass
      }
    }
    const now = this.#clock();
    this.#claims.sweep(now);
    this.#keepPerIp.sweep(now);
    return { owned, left: this.store.pendingClaimCount() };
  }

  /** Background jobs (the production server only): the Shop claim retry and the daily database snapshot. */
  startJobs(log: (line: string) => void = () => {}): void {
    if (this.#jobs.length > 0) return;
    if (this.cfg.shopAddress) {
      const t = setInterval(() => void this.retryClaims().catch(() => {}), SHOP_RETRY_MS);
      t.unref?.();
      this.#jobs.push(t);
    }
    if (this.cfg.dataDir !== '' && this.cfg.snapshotsKeep > 0) {
      const snaps = new DailySnapshots(this.store.db, join(this.cfg.dataDir, 'snapshots'), { keep: this.cfg.snapshotsKeep, clock: this.#clock });
      const run = (): void => {
        try {
          const made = snaps.runOnce();
          if (made) log(`snapshot: ${made}`);
        } catch (e) {
          log(`snapshot failed: ${(e as Error).message}`);
        }
      };
      const first = setTimeout(run, 60_000);
      first.unref?.();
      const t = setInterval(run, 3_600_000); // a look an hour; one snapshot a UTC day
      t.unref?.();
      this.#jobs.push(first, t);
    }
  }

  async txStatus(txid: string): Promise<TxStatusWire> {
    const tx = await this.#src.tx(txid);
    const d = await depthOf(this.#src, tx);
    return { txid, ...d };
  }
}

const PAYMENT_TEXT: Record<'wrong-sender' | 'wrong-receiver' | 'wrong-amount' | 'too-old', string> = {
  'wrong-sender': 'this payment was not sent from your signed-in address',
  'wrong-receiver': 'this payment did not go to the shop address',
  'wrong-amount': 'this payment is less than the price',
  'too-old': 'this payment is too old to buy a new item',
};

function readJson(req: IncomingMessage, max = MAX_BODY): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new IdentityError(413, 'too-large', 'request too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new IdentityError(400, 'bad-request', 'body: JSON'));
      }
    });
    req.on('error', reject);
  });
}
