/**
 * Race on Kaspa switches. Every switch is off by
 * default, and with all of them off the game server behaves exactly as before. They need the identity feature
 * (`SEAL_RACE_KASPA_NETWORK`); without it everything here stays off whatever is set.
 *
 *   SEAL_RACE_ON_CHAIN=1             deposits, the relay, the race gate (the node client: SEAL_RACE_NODE_WRPC); every
 *                                    move a record by default (SEAL_RACE_CHAIN_START_RUNG_MS), the ladder steps rooms down
 *   SEAL_RACE_CHAIN_LANE=<40 hex>    move and chat records in the Seal Race lane (KIP-21); empty = native (off)
 *   SEAL_RACE_WALLET_REQUIRED=1      no queue / create / join without a session; protocol v3 only; every racer needs a deposit
 *   SEAL_RACE_CHAT_ON_CHAIN=1        every chat line is a record; read-only without a deposit (needs ON_CHAIN)
 *   SEAL_RACE_EMOTES_ON_CHAIN=0      with chat on chain every emote from a player with a deposit is a record too (on by
 *                                    default with CHAT_ON_CHAIN; 0 keeps emotes off chain); emotes never need a deposit
 *   SEAL_RACE_CHAIN_SWEEP=1          the keyless 24 h refund sweep (needs ON_CHAIN)
 *   SEAL_RACE_SPONSOR_KEY_FILE=path  the sponsor wallet (needs ON_CHAIN); empty = no sponsor
 *   SEAL_RACE_SHOP_CONTRACT=1        Shop claims by chain read and the Locker cache (SHOP_ID + FUND address required)
 *   SEAL_RACE_DEV_FAKE_NODE=1        local development only: an in-memory fake node instead of a real one (testnet-10
 *                                    only, never with SEAL_RACE_NODE_WRPC), a throwaway sponsor, a dev Shop, and the
 *                                    `/play/dev/*` routes the fake wallet uses; nothing touches a network
 */
import { CADENCES_MS, DEPOSIT_MIN, isLaneId } from '@kasseal/seal-race-net/chain';

export interface SponsorConfig {
  /** File holding the sponsor's 32-byte secret key as 64 hex characters; '' = no sponsor. */
  keyFile: string;
  /** Sponsored races ever (100). */
  total: number;
  /** Per UTC day (30). */
  daily: number;
  /** Coins in flight at once (15). */
  concurrent: number;
  /** One per IP per this long (24 h). */
  perIpMs: number;
  /** Chat lines a sponsored coin may carry (10). */
  chatLines: number;
  /** Value of a sponsored coin, sompi (0.5 KAS). */
  coinSompi: bigint;
}

export interface ShopChainConfig {
  enabled: boolean;
  /** The Shop lineage id S of this network (hex, 32 bytes). */
  shopId: string;
  /** The Shop's P2SH address (stable between catalogue changes): its UTXOs are the cells. */
  shopAddress: string;
  /** The fund address the Shop pays (FUND_SPK, compiled into the Shop build). */
  fundAddress: string;
  /** The Shop cell's script at genesis (35-byte P2SH, hex): this network's Shop build with the published catalogue. */
  genesisSpk: string;
  /** Locker reads are cached this long (10 min). */
  lockerCacheMs: number;
  /** `GET /play/shop/cell` is cached this long (1 s). */
  cellCacheMs: number;
  /** The Shop's catalogue state (hex), served with the cells so the tab can build the Shop program (dev Shop). */
  catalogueHex?: string;
}

export interface ChainConfig {
  onChain: boolean;
  walletRequired: boolean;
  chatOnChain: boolean;
  /** Emotes of players with a deposit are records (`KG 01 0D`); on with chat on chain unless SEAL_RACE_EMOTES_ON_CHAIN=0. */
  emotesOnChain: boolean;
  sweep: boolean;
  /** Our node's wRPC JSON URL ('' = no node: nothing can be relayed). */
  nodeUrl: string;
  /**
   * The Seal Race lane (KIP-21 subnetwork id, 40 hex) move and chat records must carry; '' = native (off). Lane rules
   * are unverified until testnet-10.
   */
  lane: string;
  /** The rung a room starts on: 0 = every move a transaction (default), else 1 000 / 3 000 / 6 000 / 12 000 ms. */
  startRungMs: number;
  /** Server-wide relay rate above which new races get wider windows. */
  tpsMax: number;
  /** Relay queue length (beyond it: 'queue-full'). */
  queueMax: number;
  /** Records in flight per deposit coin before the relay refuses more (the tab merges windows from 3 on). */
  pendingPerCoin: number;
  /** A coin's chain of unaccepted records this deep steps its room down the ladder (every move ≈ 1 record a second). */
  depthTrigger: number;
  /** The smallest deposit accepted (any amount from 0.5 KAS). */
  depositMinSompi: bigint;
  /** A deposit whose funding is not seen this long after registration is failed (60 s). */
  fundingWaitMs: number;
  /** The sweep runs this often (10 min) and refunds coins this many DAA past their expiry (6,000 ≈ 10 min). */
  sweepEveryMs: number;
  sweepGraceDaa: bigint;
  /** Node calls give up after this long. */
  nodeTimeoutMs: number;
  /** Chat token refill while chat is on chain (2 s). */
  chatRefillMs: number;
  sponsor: SponsorConfig;
  shop: ShopChainConfig;
  /** Local development: the in-memory fake node (SEAL_RACE_DEV_FAKE_NODE). */
  devFakeNode: boolean;
}

function int(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

/** The chain switches. `identityOn` false (no network configured) forces every switch off. */
export function loadChainConfig(env: NodeJS.ProcessEnv = process.env, identityOn = true): ChainConfig {
  const on = identityOn && env.SEAL_RACE_ON_CHAIN === '1';
  const depositSompi = BigInt(int(env, 'SEAL_RACE_DEPOSIT_SOMPI', Number(DEPOSIT_MIN)));
  if (depositSompi < DEPOSIT_MIN) throw new RangeError(`SEAL_RACE_DEPOSIT_SOMPI: at least ${DEPOSIT_MIN} (0.5 KAS)`);
  const dev = on && env.SEAL_RACE_DEV_FAKE_NODE === '1';
  if (dev && (env.SEAL_RACE_NODE_WRPC ?? '').trim() !== '') throw new RangeError('SEAL_RACE_DEV_FAKE_NODE: not with a real node (SEAL_RACE_NODE_WRPC)');
  if (dev && (env.SEAL_RACE_KASPA_NETWORK ?? '').trim() !== 'testnet-10') throw new RangeError('SEAL_RACE_DEV_FAKE_NODE: testnet-10 only');
  const shopOn = identityOn && env.SEAL_RACE_SHOP_CONTRACT === '1';
  const shopId = (env.SEAL_RACE_SHOP_ID ?? '').trim().toLowerCase();
  // the dev fake node sets up its own Shop (its lineage id and genesis are made at start)
  if (shopOn && !dev && !/^[0-9a-f]{64}$/.test(shopId)) throw new RangeError('SEAL_RACE_SHOP_ID: the Shop lineage id, 64 hex characters');
  return {
    onChain: on,
    walletRequired: identityOn && env.SEAL_RACE_WALLET_REQUIRED === '1',
    chatOnChain: on && env.SEAL_RACE_CHAT_ON_CHAIN === '1',
    emotesOnChain: on && env.SEAL_RACE_CHAT_ON_CHAIN === '1' && env.SEAL_RACE_EMOTES_ON_CHAIN !== '0',
    sweep: on && env.SEAL_RACE_CHAIN_SWEEP === '1',
    nodeUrl: (env.SEAL_RACE_NODE_WRPC ?? '').trim(),
    lane: laneOf(env.SEAL_RACE_CHAIN_LANE),
    startRungMs: rungOf(int(env, 'SEAL_RACE_CHAIN_START_RUNG_MS', 0)),
    tpsMax: Math.max(1, int(env, 'SEAL_RACE_CHAIN_TPS_MAX', 60)),
    queueMax: Math.max(1, int(env, 'SEAL_RACE_CHAIN_QUEUE', 600)),
    pendingPerCoin: Math.max(1, int(env, 'SEAL_RACE_CHAIN_PENDING_PER_COIN', 6)),
    depthTrigger: Math.max(2, int(env, 'SEAL_RACE_CHAIN_DEPTH_TRIGGER', 4)),
    depositMinSompi: depositSompi,
    fundingWaitMs: int(env, 'SEAL_RACE_DEPOSIT_WAIT_MS', 60_000),
    sweepEveryMs: int(env, 'SEAL_RACE_CHAIN_SWEEP_MS', 10 * 60_000),
    sweepGraceDaa: BigInt(int(env, 'SEAL_RACE_CHAIN_SWEEP_GRACE_DAA', 6_000)),
    nodeTimeoutMs: int(env, 'SEAL_RACE_NODE_TIMEOUT_MS', 5_000),
    chatRefillMs: int(env, 'SEAL_RACE_CHAT_CHAIN_REFILL_MS', 2_000),
    sponsor: {
      keyFile: on ? (env.SEAL_RACE_SPONSOR_KEY_FILE ?? '').trim() : '',
      total: int(env, 'SEAL_RACE_SPONSOR_TOTAL', 100),
      daily: int(env, 'SEAL_RACE_SPONSOR_DAILY', 30),
      concurrent: int(env, 'SEAL_RACE_SPONSOR_CONCURRENT', 15),
      perIpMs: int(env, 'SEAL_RACE_SPONSOR_PER_IP_MS', 24 * 3_600_000),
      chatLines: int(env, 'SEAL_RACE_SPONSOR_CHAT_LINES', 10),
      coinSompi: DEPOSIT_MIN,
    },
    shop: {
      enabled: shopOn,
      shopId,
      shopAddress: (env.SEAL_RACE_SHOP_CONTRACT_ADDRESS ?? '').trim(),
      fundAddress: (env.SEAL_RACE_FUND_ADDRESS ?? '').trim(),
      genesisSpk: genesisSpk(shopOn && !dev, env.SEAL_RACE_SHOP_GENESIS_SPK),
      lockerCacheMs: int(env, 'SEAL_RACE_LOCKER_CACHE_MS', 10 * 60_000),
      cellCacheMs: int(env, 'SEAL_RACE_SHOP_CELL_CACHE_MS', 1_000),
    },
    devFakeNode: dev,
  };
}

function genesisSpk(on: boolean, v: string | undefined): string {
  const h = (v ?? '').trim().toLowerCase().replace(/^0000/, '');
  if (on && !/^aa20[0-9a-f]{64}87$/.test(h)) throw new RangeError('SEAL_RACE_SHOP_GENESIS_SPK: the Shop cell\'s P2SH script at genesis (aa20…87)');
  return h;
}

function laneOf(v: string | undefined): string {
  const l = (v ?? '').trim().toLowerCase();
  if (l === '') return '';
  if (!isLaneId(l)) throw new RangeError('SEAL_RACE_CHAIN_LANE: a lane id, 40 hex characters, not the native subnetwork');
  return l;
}

function rungOf(ms: number): number {
  if (!(CADENCES_MS as readonly number[]).includes(ms)) throw new RangeError(`SEAL_RACE_CHAIN_START_RUNG_MS: one of ${CADENCES_MS.join(', ')}`);
  return ms;
}

/** True when any chain module is on (the services are built only then). */
export function anyChain(c: ChainConfig): boolean {
  return c.onChain || c.walletRequired || c.shop.enabled;
}
