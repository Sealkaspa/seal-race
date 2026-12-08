/** The game server's `/play/*` routes (same origin as the socket; see `net/config.ts`). */
import type {
  DepositFindWire, DepositParamsWire, DepositWire, OwnerRefundWire, ShopCellWire, KaspaStatsWire,
  LeaderboardBy, LeaderboardWire, PlayChallengeWire, PlayConfigWire, PlayMeWire, PlaySessionWire, ShopClaimWire, ShopItem, TxStatusWire,
} from '@kasseal/seal-race-net';
import type { ChainTxWire } from '@kasseal/seal-race-net/chain';
import { statsUrl } from '../net/config';

/** `/play` next to `/stats` (same origin, or next to VITE_SEAL_RACE_WS). */
function base(): string {
  return statsUrl().replace(/\/stats$/, '/play');
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function call<T>(path: string, init: RequestInit = {}, token?: string | null): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers['authorization'] = `Bearer ${token}`;
  let r: Response;
  try {
    r = await fetch(`${base()}${path}`, { ...init, headers, credentials: 'omit' });
  } catch {
    throw new ApiError(0, 'offline', 'The game server cannot be reached.');
  }
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) throw new ApiError(r.status, String(j['error'] ?? 'error'), String(j['detail'] ?? 'Something went wrong.'));
  return j as T;
}

/** One coin of the signed-in wallet (`GET /play/deposit/wallet`): sompi and DAA score as decimal strings. */
export interface WalletUtxoWire {
  txid: string;
  index: number;
  amount: string;
  daaScore: string;
}

const post = (body: unknown): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

export const playApi = {
  config: () => call<PlayConfigWire>('/config'),
  challenge: (address: string) => call<PlayChallengeWire>('/challenge', post({ address })),
  session: (b: { address: string; nonce: string; expiresMs: number; signature: string }) => call<PlaySessionWire>('/session', post(b)),
  me: (token: string) => call<PlayMeWire>('/me', {}, token),
  leaderboard: (season: string | null, by: LeaderboardBy) => call<LeaderboardWire>(`/leaderboard?by=${by}${season ? `&season=${season}` : ''}`),
  /** The Leaderboard trackers: raised for the Kaspa dollar by the Shop, fees paid to Kaspa miners. */
  kaspaStats: () => call<KaspaStatsWire>('/stats/kaspa'),
  shop: () => call<{ network: string; address: string | null; items: ShopItem[] }>('/shop'),
  claim: (token: string, itemId: string, txid: string) => call<ShopClaimWire>('/shop/claim', post({ itemId, txid }), token),
  tx: (txid: string) => call<TxStatusWire>(`/tx/${txid}`),
  /** SHARE: the link of the signed-in player's outfit card (the server keeps owned items only). */
  shareFit: (token: string, outfit: Record<string, string | undefined>) => call<{ code: string; url: string; image: string }>('/share/fit', post({ outfit }), token),
};

/** Race on Kaspa and the Shop contract (`/play/deposit*`, `/play/shop/cell`; chainWire.ts). */
export const chainApi = {
  params: (token: string) => call<DepositParamsWire>('/deposit/params', {}, token),
  register: (token: string, b: { txid: string; depositId: string; sessionPk: string; expiryDaa: string }) => call<DepositWire>('/deposit', post(b), token),
  /** A deposit paid without a known txid (the wallet's answer was lost): looked for at its address, registered when found. */
  find: (token: string, b: { depositId: string; sessionPk: string; expiryDaa: string }) => call<DepositFindWire>('/deposit/find', post(b), token),
  list: (token: string) => call<{ deposits: DepositWire[] }>('/deposit', {}, token),
  /**
   * The signed-in wallet's own coins (UTXO values in sompi) from the game's node; `more`: too many to list. `utxos`: the
   * same coins with their outpoints (a Kastle payment is built from them; absent from an older server).
   */
  wallet: (token: string) => call<{ coins: string[]; more: boolean; utxos?: WalletUtxoWire[] }>('/deposit/wallet', {}, token),
  /** This tab plays with that open deposit of yours (the race gate, chat and emotes look at it). */
  use: (token: string, address: string) => call<DepositWire>('/deposit/use', post({ address }), token),
  sponsored: (token: string, b: { sessionPk: string; depositId: string }) => call<DepositWire>('/deposit/sponsored', post(b), token),
  ownerRefund: (token: string, address: string) => call<OwnerRefundWire>('/deposit/owner-refund', post({ address }), token),
  /** Withdraw one coin (a session-signed `withdraw`), relayed by the server's checks. */
  withdraw: (token: string, tx: ChainTxWire) => call<{ ok: boolean; txid?: string; reason?: string }>('/deposit/withdraw', post({ tx }), token),
  shopCell: () => call<ShopCellWire>('/shop/cell'),
  claim: (token: string, txid: string) => call<ShopClaimWire>('/shop/claim', post({ txid }), token),
};

/**
 * The local dev game server's fake node (`SEAL_RACE_DEV_FAKE_NODE=1`, never on a real server): the fake wallet's coins
 * on it, a faucet, and broadcast for what the wallet signed (a real wallet broadcasts its own payments).
 */
export const devChainApi = {
  utxos: (token: string) => call<{ utxos: { txid: string; index: number; amount: string; spk: string }[] }>('/dev/utxos', {}, token),
  faucet: (token: string) => call<{ ok: boolean }>('/dev/faucet', post({}), token),
  submit: (token: string, tx: ChainTxWire) => call<{ txid: string }>('/dev/submit', post({ tx }), token),
};
