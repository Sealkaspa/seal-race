/**
 * Identity settings (Kaspa sign-in, leaderboards, badges, shop), from the environment. All optional: with
 * `SEAL_RACE_KASPA_NETWORK` unset the whole feature is off and the game runs exactly as before (free play only).
 */
import { randomBytes } from 'node:crypto';
import { addressPrefixOf, decodeAddress } from './kaspa.ts';

export interface IdentityConfig {
  enabled: boolean;
  /** 'mainnet' | 'testnet-10'. */
  network: string;
  /** HMAC key of challenges and session tokens (32+ bytes). Random per process when not set (sessions end on restart). */
  secret: Buffer;
  /** SQLite file directory; '' = in memory (tests, local runs without a volume). */
  dataDir: string;
  /** Kasseal API for read-only profile and .kas name lookups (`GET /v1/profiles/{address}`). '' = no lookups. */
  kassealApi: string;
  /** Kasseal app base for profile links (`/u/<address>`). */
  profileBase: string;
  /** Public Kaspa REST API (read-only transaction lookups for shop payments and tip confirmations). */
  kaspaRest: string;
  /** Explorer link prefix for a txid. */
  explorerTx: string;
  /** The shop's receiving address; '' = shop off. */
  shopAddress: string;
  /** A shop payment must have been accepted at most this long ago (an old payment cannot buy a new item). */
  shopMaxAgeMs: number;
  /** Wins and podiums count only in races with at least this many (at least 2) humans who competed (`ranked.ts`). */
  minHumans: number;
  /** Daily database snapshots kept in `<dataDir>/snapshots` (SEAL_RACE_DB_SNAPSHOTS, default 7; 0 = none). */
  snapshotsKeep: number;
  /** SEAL_RACE_TRY_ON=1: every shop item can be worn without buying it (a preview mode before sales open). */
  tryOn: boolean;
  /** SHARE: the public origin for share links and card URLs (SEAL_RACE_PUBLIC_URL); absent = the first allowed origin. */
  publicUrl?: string;
}

const DEFAULTS: Record<string, { kassealApi: string; profileBase: string; kaspaRest: string; explorerTx: string }> = {
  mainnet: {
    kassealApi: 'https://api.kasseal.com',
    profileBase: 'https://app.kasseal.com',
    kaspaRest: 'https://api.kaspa.org',
    explorerTx: 'https://explorer.kaspa.org/txs/', // every transaction (kascov only lists smart-coin traffic)
  },
  'testnet-10': {
    kassealApi: 'https://api-testnet.kasseal.com',
    profileBase: 'https://testnet.kasseal.com',
    kaspaRest: 'https://api-tn10.kaspa.org',
    explorerTx: 'https://explorer-tn10.kaspa.org/txs/',
  },
};

function int(v: string | undefined, def: number): number {
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

export function loadIdentityConfig(env: NodeJS.ProcessEnv = process.env): IdentityConfig {
  const network = (env.SEAL_RACE_KASPA_NETWORK ?? '').trim();
  const enabled = network !== '';
  if (enabled && DEFAULTS[network] === undefined) throw new RangeError(`SEAL_RACE_KASPA_NETWORK: 'mainnet' or 'testnet-10', not ${JSON.stringify(network)}`);
  const d = DEFAULTS[network] ?? DEFAULTS['testnet-10']!;
  const secretHex = env.SEAL_RACE_ID_SECRET ?? '';
  if (secretHex !== '' && !/^(?:[0-9a-f]{2}){32,}$/i.test(secretHex)) throw new RangeError('SEAL_RACE_ID_SECRET: at least 64 hex characters (32 bytes)');
  const shopAddress = (env.SEAL_RACE_SHOP_ADDRESS ?? '').trim();
  if (enabled && shopAddress !== '') {
    const a = decodeAddress(shopAddress);
    if (a.prefix !== addressPrefixOf(network)) throw new RangeError(`SEAL_RACE_SHOP_ADDRESS is not a ${network} address`);
  }
  return {
    enabled,
    network: enabled ? network : '',
    secret: secretHex !== '' ? Buffer.from(secretHex, 'hex') : randomBytes(32),
    dataDir: env.SEAL_RACE_DATA_DIR ?? '',
    kassealApi: (env.SEAL_RACE_KASSEAL_API ?? d.kassealApi).replace(/\/$/, ''),
    profileBase: (env.SEAL_RACE_PROFILE_BASE ?? d.profileBase).replace(/\/$/, ''),
    kaspaRest: (env.SEAL_RACE_KASPA_REST ?? d.kaspaRest).replace(/\/$/, ''),
    explorerTx: env.SEAL_RACE_EXPLORER_TX ?? d.explorerTx,
    shopAddress,
    shopMaxAgeMs: int(env.SEAL_RACE_SHOP_MAX_AGE_MS, 24 * 3_600_000),
    minHumans: int(env.SEAL_RACE_LB_MIN_HUMANS, 2),
    snapshotsKeep: Math.max(0, int(env.SEAL_RACE_DB_SNAPSHOTS, 7)),
    tryOn: env.SEAL_RACE_TRY_ON === '1',
    ...((env.SEAL_RACE_PUBLIC_URL ?? '').trim() !== '' ? { publicUrl: env.SEAL_RACE_PUBLIC_URL!.trim().replace(/\/+$/, '') } : {}), // SHARE
  };
}
