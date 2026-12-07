/**
 * Kaspa identity for Seal Race:
 * the wire types of the game server's `/play/*` routes, the badge definitions and the shop catalogue.
 *
 * Badges and shop items are plain data: add a badge or an item by editing this file. Nothing here has a
 * money value, nothing is random, and nothing is a token.
 */
import type { LoadoutField } from './loadout.ts';
import type { ChainConfigWire, DepositWire, LockerWire } from './chainWire.ts';

// ---------------------------------------------------------------- sign-in

/** First word of the message a wallet signs to open a play session (never valid on app.kasseal.com). */
export const PLAY_SESSION_PREFIX = 'kasseal-play/1';
/** A play session token: `kp1.<untilMs>.<session id>.<tag>~<address>`. */
export const PLAY_TOKEN_PREFIX = 'kp1';

/** GET /play/config: what this server offers. `enabled` false = no wallet features at all (free play only). */
export interface PlayConfigWire {
  enabled: boolean;
  /** 'mainnet' | 'testnet-10'. */
  network: string;
  /** Where a player's Kasseal profile lives: `${profileBase}/u/<address>`. */
  profileBase: string;
  /** The shop's receiving address (the network's company wallet); null when the shop is off. */
  shopAddress: string | null;
  /** Explorer link for a transaction: `${explorerTx}<txid>`. */
  explorerTx: string;
  /** Free try-on: every shop item can be worn without buying it, until sales open. */
  tryOn?: boolean;
  /** CHAIN (v3): Race on Kaspa on this server (absent = off). */
  chain?: ChainConfigWire;
}

/** POST /play/challenge { address } */
export interface PlayChallengeWire {
  address: string;
  message: string;
  nonce: string;
  expiresMs: number;
}

/** POST /play/session { address, nonce, expiresMs, signature } */
export interface PlaySessionWire {
  address: string;
  token: string;
  expiresMs: number;
}

/** GET /play/me (Bearer session): who I am here. */
export interface PlayMeWire {
  address: string;
  /** The name shown on the tag: .kas / .k name, else the Kasseal profile name, else a short address. */
  name: string;
  kaspaName: string | null;
  badges: string[];
  /** All-time totals. */
  stats: PlayerStats;
  /** Shop item ids this address owns. */
  owned: string[];
  /** Shop payments claimed but not settled yet (the server keeps checking them; the Shop shows them as confirming). */
  pendingClaims?: { itemId: string; txid: string; firstAt: number }[];
  /** Sponsor hook: Kasseal has never sponsored a Race on Kaspa for this address. */
  eligibleForSponsoredRace: boolean;
  /** CHAIN (v3): this address's live deposit (null = none), when Race on Kaspa is on. */
  deposit?: DepositWire | null;
  /** CHAIN (v3): the next race can be sponsored for this address now (caps and the sponsor's balance allow it). */
  sponsorOffer?: boolean;
  /** SHOP CONTRACT: the Locker read from chain (null = none), when the Shop contract is on. */
  locker?: LockerWire | null;
}

// ---------------------------------------------------------------- leaderboards and badges

/** Per address and month (one row of the monthly table), and summed for all time. */
export interface PlayerStats {
  races: number;
  wins: number;
  podiums: number;
  coins: number;
  airCoins: number;
  /** Races finished after getting a DAG storm charge. */
  storms: number;
  /** Best finish time per track (ms), null when none. */
  bestGlacierMs: number | null;
  bestCanyonMs: number | null;
}

export const EMPTY_STATS: Readonly<PlayerStats> = /* @__PURE__ */ Object.freeze({
  races: 0, wins: 0, podiums: 0, coins: 0, airCoins: 0, storms: 0, bestGlacierMs: null, bestCanyonMs: null,
});

export type LeaderboardBy = 'wins' | 'races' | 'coins' | 'glacier-run' | 'ice-canyon';

export interface LeaderboardRowWire {
  rank: number;
  address: string;
  name: string;
  /** The value ranked by (a count, or a time in ms for a track). */
  value: number;
  badges: string[];
}

/** GET /play/leaderboard?season=YYYY-MM&by= */
export interface LeaderboardWire {
  season: string;
  by: LeaderboardBy;
  rows: LeaderboardRowWire[];
  /** Seasons that have rows, newest first. */
  seasons: string[];
}

/**
 * `GET /play/stats/kaspa`: the game's Kaspa totals for the Leaderboard trackers. Sompi as decimal strings.
 * donatedSompi / purchases: confirmed Shop purchases (plain payments to the shop address and Shop covenant purchases),
 * the amount each paid to the fund; exact from the shop's start (every purchase is kept).
 * minersSompi / txCount: network fees of the game's transactions that landed (relayed by the server), counted since `since`.
 */
export interface KaspaStatsWire {
  network: string;
  donatedSompi: string;
  purchases: number;
  minersSompi: string;
  txCount: number;
  /** ms since epoch: when the server started counting (the first start with these totals). */
  since: number;
}

export type BadgeStat =Exclude<keyof PlayerStats, 'bestGlacierMs' | 'bestCanyonMs'>;

export interface BadgeDef {
  id: string;
  name: string;
  /** One line for the hover card. */
  text: string;
  /** A short glyph drawn in the badge chip (plain text). */
  glyph: string;
  /** Earned when the all-time stat reaches `atLeast`. */
  stat: BadgeStat;
  atLeast: number;
}

/** The badges, in display order. Non-monetary, never tradeable. */
export const BADGES: readonly BadgeDef[] = [
  { id: 'first-race', name: 'First race', text: 'Finished a race signed in', glyph: '1', stat: 'races', atLeast: 1 },
  { id: 'regular', name: 'Regular', text: '10 races', glyph: '10', stat: 'races', atLeast: 10 },
  { id: 'veteran', name: 'Veteran', text: '100 races', glyph: 'C', stat: 'races', atLeast: 100 },
  { id: 'first-win', name: 'First win', text: 'Won a race against other players', glyph: 'W', stat: 'wins', atLeast: 1 },
  { id: 'podium-10', name: 'Podium regular', text: '10 podiums against other players', glyph: 'P', stat: 'podiums', atLeast: 10 },
  { id: 'coin-collector', name: 'Coin collector', text: '100 Kaspa coins', glyph: 'K', stat: 'coins', atLeast: 100 },
  { id: 'air-coin-hunter', name: 'Air-coin hunter', text: 'Took 10 coins in the air', glyph: 'A', stat: 'airCoins', atLeast: 10 },
  { id: 'storm-survivor', name: 'Storm survivor', text: 'Finished a race with a DAG storm charge', glyph: 'S', stat: 'storms', atLeast: 1 },
];

/** The badge ids earned by these all-time stats. */
export function badgesOf(stats: PlayerStats): string[] {
  return BADGES.filter((b) => stats[b.stat] >= b.atLeast).map((b) => b.id);
}

export function badgeDef(id: string): BadgeDef | undefined {
  return BADGES.find((b) => b.id === id);
}

/** The season of a time: its UTC month, `YYYY-MM`. */
export function seasonOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 7);
}

// ---------------------------------------------------------------- shop

/**
 * One shop item: a loadout value that only its owners may equip. Prices are fixed in KAS. Add an item by adding a
 * row; `networks` lists where it is sold (test items only on testnet-10; the price is the same on every network).
 */
export interface ShopItem {
  id: string;
  name: string;
  field: LoadoutField;
  value: string;
  priceKas: number;
  networks: readonly string[];
  /** Body colours: the tint (the renderer's BODY_COLOR_HEX gets it). */
  hex?: string;
  /** Wearables: a short id for the shop card's picture. */
  icon?: string;
  /** A free starter item: everyone owns it, it is never sold (the Racing Scarf). */
  starter?: true;
  /** Sold only inside its set, never on its own (the Sutton Package's fedora and glasses). */
  setOnly?: true;
  /** Earned, never sold: owned by every player holding this badge (the Gold Seal for a first win). */
  earnedBy?: string;
}

export const SHOP_ITEMS: readonly ShopItem[] = [
  // Prices (the price list), the same on mainnet. Every KAS goes to the shop address
  // (mainnet: the Kaspa dollar fund, packages/contracts/shop/v1/networks.json `mainnet.fundAddress`).
  // Gold Seal: earned with the player's first win against other players (the First win badge), never sold. The id
  // stays (earlier test purchases still own it).
  { id: 'test-gold-body', name: 'Gold Seal', field: 'bodyColor', value: 'gilded', priceKas: 0, networks: [], hex: '#e8b84a', earnedBy: 'first-win' },
  // Galaxy skin: a nebula with twinkling stars (seal/rig.ts GALAXY_HEX).
  { id: 'galaxy-body', name: 'Galaxy', field: 'bodyColor', value: 'galaxy', priceKas: 750, networks: ['testnet-10', 'mainnet'], hex: '#1b0f4a' },
  // The fitted wearables (render/seal/cosmetics.ts).
  // `icon`: the Shop grid's static picture (public/ui/shop/<icon>.webp).
  { id: 'beanie-head', name: 'Kaspa Beanie', field: 'head', value: 'beanie', priceKas: 200, networks: ['testnet-10', 'mainnet'], icon: 'beanie' },
  { id: 'crown-head', name: 'Ice Crown', field: 'head', value: 'crown', priceKas: 600, networks: ['testnet-10', 'mainnet'], icon: 'crown' },
  // Racing Scarf: the free starter item: everyone owns it, never sold.
  { id: 'scarf-neck', name: 'Racing Scarf', field: 'neck', value: 'scarf', priceKas: 0, networks: ['testnet-10', 'mainnet'], icon: 'scarf', starter: true },
  { id: 'kaspa-chain-neck', name: 'Gold Chain', field: 'neck', value: 'kaspa-chain', priceKas: 400, networks: ['testnet-10', 'mainnet'], icon: 'kaspa-chain' },
  // The Sutton Package's two items: set only, never sold on their own. `priceKas` is only their share of
  // the set (a part bought earlier comes off the set's price).
  { id: 'fedora-head', name: 'Navy Fedora', field: 'head', value: 'fedora', priceKas: 500, networks: ['testnet-10', 'mainnet'], icon: 'fedora', setOnly: true },
  { id: 'glasses-face', name: 'Round Glasses', field: 'face', value: 'glasses', priceKas: 500, networks: ['testnet-10', 'mainnet'], icon: 'glasses', setOnly: true },
  // Kaspa Ski Goggles: eyewear, so it sits in the face field (one of glasses | goggles). Two fitted
  // files: pushed up on the forehead in the lobby, Shop and podium, pulled down over the eyes in a race or under a
  // hat (the wear rule: render/seal/cosmetics.ts wornValues). The loadout only ever holds face: 'goggles'.
  { id: 'goggles-face', name: 'Kaspa Ski Goggles', field: 'face', value: 'goggles', priceKas: 300, networks: ['testnet-10', 'mainnet'], icon: 'goggles' },
  // Puffer Jacket: off (again); its files and attach code stay. To bring it back (testnet: 500 KAS):
  // { id: 'jacket-body', name: 'Puffer Jacket', field: 'body', value: 'jacket', priceKas: 500, networks: ['testnet-10'], icon: 'jacket' },
];

/**
 * A set of shop items sold together ("The Sutton Package"). Owning it unlocks every item in it. Its
 * price drops by the price of each of its items the buyer already owns (bundlePriceKas); buying it when you own
 * them all is refused.
 */
export interface ShopBundle {
  id: string;
  name: string;
  rarity: 'epic';
  items: readonly string[];
  priceKas: number;
  networks: readonly string[];
}

export const SHOP_BUNDLES: readonly ShopBundle[] = [
  // Navy Fedora + Round Glasses, sold only as this set: 1,000 KAS (price list)
  { id: 'sutton-package', name: 'The Sutton Package', rarity: 'epic', items: ['fedora-head', 'glasses-face'], priceKas: 1000, networks: ['testnet-10', 'mainnet'] },
];

export function shopBundlesFor(network: string): ShopBundle[] {
  return SHOP_BUNDLES.filter((b) => b.networks.includes(network));
}

/** Free starter items: everyone owns them. */
export const STARTER_ITEM_IDS: readonly string[] = SHOP_ITEMS.filter((i) => i.starter).map((i) => i.id);

/** Items earned with a badge (the Gold Seal: First win) that these all-time stats have reached. */
export function earnedItemIds(stats: Parameters<typeof badgesOf>[0]): string[] {
  const got = new Set(badgesOf(stats));
  return SHOP_ITEMS.filter((i) => i.earnedBy && got.has(i.earnedBy)).map((i) => i.id);
}

/** The item ids a list of purchases gives (a bundle gives each of its items; everyone has the starter items). */
export function ownedItemIds(purchased: Iterable<string>): Set<string> {
  const out = new Set<string>(STARTER_ITEM_IDS);
  for (const id of purchased) {
    out.add(id);
    for (const it of SHOP_BUNDLES.find((b) => b.id === id)?.items ?? []) out.add(it);
  }
  return out;
}

/** What the bundle costs this buyer: its price less the items it holds that they already own (never below 0); null if they own them all. */
export function bundlePriceKas(bundle: ShopBundle, purchased: Iterable<string>): number | null {
  const owned = ownedItemIds(purchased);
  if (owned.has(bundle.id) || bundle.items.every((i) => owned.has(i))) return null;
  let p = bundle.priceKas;
  for (const id of bundle.items) if (owned.has(id)) p -= SHOP_ITEMS.find((i) => i.id === id)?.priceKas ?? 0;
  return Math.max(0, Math.round(p * 100) / 100);
}

/** The items for sale on their own on this network (not the free starter items, not set-only parts). */
export function shopItemsFor(network: string): ShopItem[] {
  return SHOP_ITEMS.filter((i) => i.networks.includes(network) && !i.starter && !i.setOnly);
}

/** `field:value` keys of the loadout values these items unlock. */
/** Every shop item's loadout key (free try-on). */
export function allUnlocked(): Set<string> {
  return new Set(SHOP_ITEMS.map((i) => `${i.field}:${i.value}`));
}

export function unlockedBy(itemIds: Iterable<string>): Set<string> {
  const ids = ownedItemIds(itemIds); // a bundle unlocks its items
  return new Set(SHOP_ITEMS.filter((i) => ids.has(i.id)).map((i) => `${i.field}:${i.value}`));
}

/** POST /play/shop/claim { itemId, txid } */
export type ShopClaimWire =
  | { status: 'owned'; itemId: string; txid: string }
  /** Not seen on chain yet, or not deep enough: ask again in a few seconds. */
  | { status: 'pending'; reason: 'not-found' | 'unconfirmed'; confirmations: number };

/** GET /play/tx/:txid (tips): the transaction's state on chain. */
export interface TxStatusWire {
  txid: string;
  found: boolean;
  accepted: boolean;
  confirmations: number;
}

/** Blue-score depth that counts as confirmed (the same as Kasseal's app). */
export const CONFIRM_DEPTH = 10;
export const SOMPI_PER_KAS = 100_000_000;
/** Tip presets in KAS (smallest 1 KAS: smaller outputs cost more in mass fees than they are worth). */
export const TIP_PRESETS_KAS: readonly number[] = [1, 5, 10];

/** `kaspa:qr…r3zx` style short form. */
export function shortAddress(address: string): string {
  const i = address.indexOf(':');
  const body = i >= 0 ? address.slice(i + 1) : address;
  return `${body.slice(0, 5)}…${body.slice(-4)}`;
}
