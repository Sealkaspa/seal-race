/**
 * Share cards: a race result card after every race and an outfit card from the Shop.
 *
 *   GET  /r/<code>                    a link preview bot: a small HTML page with the Open Graph and X card tags;
 *                                     anyone else: a redirect into the game
 *   GET  /f/<code>                    the same for an outfit
 *   GET  /play/og/race/<code>.png     the race card (1200x630)
 *   GET  /play/og/fit/<code>.png      the outfit card
 *   POST /play/share/fit              Bearer { outfit }: the code of the signed-in player's outfit (Identity.http)
 *   raceEnd                           each human gets their own race code in a `shareCode` message (rooms.ts)
 *
 * Every card is drawn from the server's own records: the race row written when the race ended (place, time, PB, combo,
 * outfit, chain figures), the shop tables (what the player owns, what they paid), and the name lookup. A code is only a
 * random key to one row; nothing in a request can change a figure. Only owned items are drawn (checked again when the
 * card is drawn), never try-on items, and no wallet address is ever shown.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { allUnlocked, earnedItemIds, LOADOUT_OPTIONS, ownedItemIds, SHOP_BUNDLES, SHOP_ITEMS, shortAddress, unlockedBy } from '@kasseal/seal-race-net';
import type { RaceResults } from '@kasseal/seal-race-net';
import { KeyedLimiter } from '../limits.ts';
import type { IdentityStore } from '../identity/store.ts';
import type { NameLookup } from '../identity/names.ts';
import { CardCache, fmtTime, ordinalSuffix, pageHtml, RenderBudget, SHARE_BOTS } from './cards.ts';
import { CardRenderer } from './render.ts';
import type { FitCardInput, FitItemLine, Outfit, RaceCardInput } from './cards.ts';
import { CODE_RE, ShareStore } from './store.ts';

/** Track names for cards; a retired track's old cards read 'Seal Race'. */
export const TRACK_NAMES: Readonly<Record<string, string>> = { 'glacier-run': 'Glacier Run', 'ice-canyon': 'Ice Canyon' };
const FREE_SKIN_NAMES: Readonly<Record<string, string>> = { teal: 'Teal', arctic: 'Arctic', coral: 'Coral', violet: 'Violet', midnight: 'Midnight' };
const FREE_SKIN_HEX: Readonly<Record<string, string>> = { teal: '#3cc8bf', arctic: '#bfe3ff', coral: '#ff8a6c', violet: '#9b7bff', midnight: '#34507e' };
const SLOTS = ['head', 'face', 'neck', 'body'] as const;
const SLOT_LABEL: Readonly<Record<string, string>> = { bodyColor: 'Skin', head: 'Head', face: 'Face', neck: 'Neck', body: 'Body' };
/** Fit links one address may make in a day (with the same outfit reused, a cap no real player meets). */
const FITS_PER_DAY = 40;

export interface ShareDeps {
  store: IdentityStore;
  names: NameLookup;
  /** CHAIN: the items in the address's Locker on chain, when the Shop contract is on (a cached read). */
  chainOwned?: (address: string) => string[];
  /** The public origin (`https://play.kasseal.com`). */
  publicUrl: string;
  /**
   * Free try-on (SEAL_RACE_TRY_ON): every item can be worn without buying it, so a card draws what the player wears,
   * as the race does. Off (sales open): owned items only.
   */
  tryOn?: boolean;
  clock?: () => number;
  /** Draw cards on this thread instead of the worker (tests). */
  inlineRender?: boolean;
}

/** One human of a finished race (rooms.ts). */
export interface ShareHuman {
  seat: number;
  address: string | null;
}

export class ShareCards {
  readonly store: ShareStore;
  readonly #deps: ShareDeps;
  readonly #clock: () => number;
  readonly #cache: CardCache;
  readonly #budget: RenderBudget;
  readonly #renderer: CardRenderer;
  readonly #limit = new KeyedLimiter(30, 500);
  #swept = 0;
  /** Cards drawn (metrics, tests). */
  drawn = 0;

  constructor(deps: ShareDeps) {
    this.#deps = deps;
    this.#clock = deps.clock ?? Date.now;
    this.store = new ShareStore(deps.store.db, this.#clock);
    this.#cache = new CardCache({ clock: this.#clock });
    this.#budget = new RenderBudget(2, 6, this.#clock);
    this.#renderer = new CardRenderer({ inline: deps.inlineRender ?? false });
  }

  /** Stop the renderer's thread. */
  close(): void {
    this.#renderer.close();
  }

  /** The public origin, without a trailing slash. */
  get origin(): string {
    return this.#deps.publicUrl.replace(/\/+$/, '');
  }

  /** The host written on the cards (`play.kasseal.com`; a local run says the same). */
  get host(): string {
    try {
      const h = new URL(this.origin).host;
      return /^(localhost|127\.|\[::1\])/.test(h) ? 'play.kasseal.com' : h;
    } catch {
      return 'play.kasseal.com';
    }
  }

  // ---------------------------------------------------------------- figures

  /** Shop item ids the address owns: the shop payments, a bundle's items, and the Locker on chain. */
  ownedIds(address: string): Set<string> {
    const purchased = [...this.#deps.store.owned(address), ...earnedItemIds(this.#deps.store.allTime(address)), ...(this.#deps.chainOwned?.(address) ?? [])];
    return ownedItemIds(purchased);
  }

  /**
   * All-time shop total of an address, sompi: the sum of its shop payments (`purchases.sompi`) and, with the Shop
   * contract on, its Locker items not bought that way at their catalogue price (a set counted at the set's price
   * when the Locker holds all of it). The Locker keeps no amounts, so this never counts more than was paid at the
   * list prices. Every KAS of it went to the Kaspa dollar fund.
   */
  donatedSompi(address: string): bigint {
    let sum = 0n;
    for (const p of this.#purchases(address)) sum += p;
    const chain = this.#deps.chainOwned?.(address) ?? [];
    if (chain.length > 0) {
      const paid = ownedItemIds(this.#deps.store.owned(address));
      const fromChain = [...ownedItemIds(chain)].filter((id) => !paid.has(id) && SHOP_ITEMS.some((i) => i.id === id));
      let kas = fromChain.reduce((a, id) => a + (SHOP_ITEMS.find((i) => i.id === id)?.priceKas ?? 0), 0);
      // a set whose items all came from the Locker: count the set's price, not the sum of its parts
      for (const b of SHOP_BUNDLES) {
        if (!b.items.every((id) => fromChain.includes(id))) continue;
        kas -= b.items.reduce((a, id) => a + (SHOP_ITEMS.find((i) => i.id === id)?.priceKas ?? 0), 0) - b.priceKas;
      }
      sum += BigInt(Math.round(Math.max(0, kas) * 1e8));
    }
    return sum;
  }

  #purchases(address: string): bigint[] {
    const rows = this.#deps.store.db.prepare('SELECT sompi FROM purchases WHERE address = ?').all(address) as { sompi: unknown }[];
    const out: bigint[] = [];
    for (const r of rows) {
      try { out.push(BigInt(String(r.sompi))); } catch { /* not a number: skipped */ }
    }
    return out;
  }

  /**
   * The outfit as a card may draw it: free skins, and shop items only when `unlocked` holds them (owned). Anything
   * else (a try-on item, an unknown value) is left off.
   */
  static ownedOutfit(raw: Partial<Record<string, unknown>> | null | undefined, unlocked: ReadonlySet<string>): Outfit {
    const v = (k: string): string | null => (typeof raw?.[k] === 'string' ? (raw[k] as string) : null);
    const skin = v('bodyColor');
    const out: Outfit = { bodyColor: 'teal' };
    if (skin && (LOADOUT_OPTIONS.bodyColor.includes(skin) || unlocked.has(`bodyColor:${skin}`))) out.bodyColor = skin;
    for (const s of SLOTS) {
      const x = v(s);
      if (x && x !== 'none' && unlocked.has(`${s}:${x}`)) out[s] = x;
    }
    return out;
  }

  #unlocked(address: string | null): Set<string> {
    if (this.#deps.tryOn) return allUnlocked();
    return address ? unlockedBy(this.ownedIds(address)) : new Set();
  }

  /** The name a card shows for a signed-in player: their .kas or profile name, never an address (null then). */
  #nameOf(address: string): string | null {
    const shown = this.#deps.names.now(address);
    void this.#deps.names.resolve(address);
    const short = shortAddress(address);
    return shown.name && !shown.name.includes(short) && !/^(kaspa|kaspatest):/i.test(shown.name) ? shown.name : null;
  }

  // ---------------------------------------------------------------- writes

  /**
   * A race ended: keep one row per human (not the AFK autopilot) from the server's results and returns each seat's
   * code. `results.rows[].chain` holds the Race on Kaspa figures when the race was on chain for that seat.
   */
  raceEnded(results: RaceResults, humans: readonly ShareHuman[], pbSeats: ReadonlySet<number>, combos: ReadonlyMap<number, number>): Map<number, string> {
    const codes = new Map<number, string>();
    const field = results.rows.length;
    for (const h of humans) {
      const row = results.rows.find((r) => r.seat === h.seat);
      if (!row || row.isBot || row.auto) continue;
      const outfit = ShareCards.ownedOutfit(row.loadout as unknown as Record<string, unknown> | null, this.#unlocked(h.address));
      const c = row.chain;
      let fee = 0n;
      try { fee = c ? BigInt(c.feeSompi) : 0n; } catch { fee = 0n; }
      codes.set(h.seat, this.store.addRace({
        address: h.address, name: h.address ? null : row.name, track: results.track, place: row.place, field,
        timeMs: row.dnf ? null : row.timeMs, pb: pbSeats.has(h.seat), combo: combos.get(h.seat) ?? 0, outfit,
        chain: c ? { moves: c.moves, tx: c.tx, feeSompi: fee } : null,
      }));
    }
    return codes;
  }

  /** The signed-in player's outfit link (owned items only). */
  shareFit(address: string, body: unknown): { code: string; url: string; image: string } {
    if (this.store.fitsSince(address, this.#clock() - 86_400_000) >= FITS_PER_DAY) throw new ShareError(429, 'rate-limited', 'too many outfit links today');
    const raw = (body as { outfit?: unknown } | null)?.outfit;
    const outfit = ShareCards.ownedOutfit(raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null, this.#unlocked(address));
    const code = this.store.addFit(address, outfit);
    return { code, url: `${this.origin}/f/${code}`, image: `${this.origin}/play/og/fit/${code}.png` };
  }

  // ---------------------------------------------------------------- cards

  /** The race card's text (the bot page's title and description). */
  raceText(code: string): { title: string; description: string } | null {
    const r = this.store.race(code);
    if (!r) return null;
    const who = (r.address ? this.#nameOf(r.address) : r.name) ?? 'A seal';
    const track = TRACK_NAMES[r.track] ?? 'Seal Race';
    const title = r.timeMs === null ? `${who} raced ${track} in Seal Race` : `${who} finished ${r.place}${ordinalSuffix(r.place)} of ${r.field} on ${track}`;
    const bits = [r.timeMs === null ? null : fmtTime(r.timeMs), r.pb && r.timeMs !== null ? 'personal best' : null, r.combo >= 2 ? `${r.combo}-trick combo` : null].filter(Boolean);
    return { title, description: `${bits.length ? `${bits.join(' · ')}. ` : ''}Seal Race by Kasseal: race seals on Kaspa at ${this.host}.` };
  }

  fitText(code: string): { title: string; description: string } | null {
    const f = this.store.fit(code);
    if (!f) return null;
    const who = this.#nameOf(f.address);
    return { title: who ? `${who}'s Seal Race fit` : 'My Seal Race fit', description: `Seal Race by Kasseal. Get yours at ${this.host}.` };
  }

  /** What the race card of `code` shows, from the server's records (null: no such code, or expired). */
  raceInput(code: string): RaceCardInput | null {
    const r = this.store.race(code);
    if (!r) return null;
    // owned items only, checked again now (a guest owns none)
    const outfit = ShareCards.ownedOutfit(r.outfit as unknown as Record<string, unknown>, this.#unlocked(r.address));
    return {
      name: r.address ? this.#nameOf(r.address) : r.name, track: r.track, trackName: TRACK_NAMES[r.track] ?? 'Seal Race', place: r.place, field: r.field,
      timeMs: r.timeMs, pb: r.pb, combo: r.combo, outfit, chain: r.chain, donatedSompi: r.address ? this.donatedSompi(r.address) : 0n, host: this.host,
    };
  }

  /** What the outfit card of `code` shows: the outfit kept at share time, drawn with what its address owns now. */
  fitInput(code: string): FitCardInput | null {
    const f = this.store.fit(code);
    if (!f) return null;
    const owned = this.ownedIds(f.address);
    const outfit = ShareCards.ownedOutfit(f.outfit as unknown as Record<string, unknown>, this.#unlocked(f.address));
    const lines: FitItemLine[] = [];
    const skinItem = SHOP_ITEMS.find((i) => i.field === 'bodyColor' && i.value === outfit.bodyColor);
    lines.push({ name: skinItem?.name ?? FREE_SKIN_NAMES[outfit.bodyColor] ?? 'Teal', slot: 'Skin', hex: skinItem?.hex ?? FREE_SKIN_HEX[outfit.bodyColor] ?? '#3cc8bf' });
    for (const s of SLOTS) {
      const it = SHOP_ITEMS.find((i) => i.field === s && i.value === outfit[s]);
      if (it) lines.push({ name: it.name, slot: SLOT_LABEL[s]!, ...(it.icon ? { icon: it.icon } : {}) });
    }
    const ownedCount = [...owned].filter((id) => SHOP_ITEMS.some((i) => i.id === id && !i.starter)).length; // the free starter item does not count
    return { name: this.#nameOf(f.address), outfit, lines, ownedCount, donatedSompi: this.donatedSompi(f.address), host: this.host };
  }

  /** The race card: a cache key of everything it shows, and how to draw it. */
  raceCard(code: string): { key: string; draw: () => Promise<Buffer> } | null {
    const input = this.raceInput(code);
    if (!input) return null;
    return { key: `race:${code}:${cardKey(input)}`, draw: () => this.#renderer.draw({ kind: 'race', input }) };
  }

  fitCard(code: string): { key: string; draw: () => Promise<Buffer> } | null {
    const input = this.fitInput(code);
    if (!input) return null;
    return { key: `fit:${code}:${cardKey(input)}`, draw: () => this.#renderer.draw({ kind: 'fit', input }) };
  }

  // ---------------------------------------------------------------- HTTP

  /** `/r/<code>`, `/f/<code>`, `/play/og/(race|fit)/<code>.png`; false when the path is not one of these. */
  async http(req: IncomingMessage, res: ServerResponse, ip: string): Promise<boolean> {
    const path = (req.url ?? '/').split('?')[0]!;
    const page = /^\/(r|f)\/([^/]*)\/?$/.exec(path);
    const png = /^\/play\/og\/(race|fit)\/([^/]*)\.png$/.exec(path);
    if (!page && !png) return false;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain' });
      res.end('GET only');
      return true;
    }
    const now = this.#clock();
    if (now - this.#swept > 60_000) { this.#limit.sweep(now); this.#swept = now; }
    if (!this.#limit.take(ip, now)) {
      res.writeHead(429, { 'retry-after': '2', 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('too many requests');
      return true;
    }
    if (page) {
      const kind = page[1] === 'r' ? 'race' : 'fit';
      const code = page[2] ?? '';
      const ua = String(req.headers['user-agent'] ?? '');
      if (!SHARE_BOTS.test(ua)) {
        // people go into the game
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' });
        res.end();
        return true;
      }
      const text = CODE_RE.test(code) ? (kind === 'race' ? this.raceText(code) : this.fitText(code)) : null;
      const html = pageHtml({
        title: text?.title ?? 'Seal Race · Kasseal',
        description: text?.description ?? `Seal Race by Kasseal: race seals on Kaspa at ${this.host}.`,
        image: text ? `${this.origin}/play/og/${kind}/${code}.png` : null,
        url: text ? `${this.origin}/${page[1]}/${code}` : `${this.origin}/`,
        play: `${this.origin}/`,
      });
      res.writeHead(text ? 200 : 404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300' });
      res.end(req.method === 'HEAD' ? undefined : html);
      return true;
    }
    const code = png![2] ?? '';
    const card = CODE_RE.test(code) ? (png![1] === 'race' ? this.raceCard(code) : this.fitCard(code)) : null;
    if (!card) {
      res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end('no such card');
      return true;
    }
    let p = this.#cache.peek(card.key);
    if (!p) {
      if (!this.#budget.take()) {
        res.writeHead(503, { 'retry-after': '2', 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end('busy drawing cards; try again shortly');
        return true;
      }
      this.drawn++;
      p = this.#cache.put(card.key, card.draw());
    }
    const body = await p;
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(body.length), 'cache-control': 'public, max-age=600', 'x-content-type-options': 'nosniff' });
    res.end(req.method === 'HEAD' ? undefined : body);
    return true;
  }
}

/** A card's figures as text (bigints written out), so a changed figure is a new cache entry. */
const cardKey = (input: RaceCardInput | FitCardInput): string => JSON.stringify(input, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));

export class ShareError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
