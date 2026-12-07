/**
 * Local development only (`SEAL_RACE_DEV_FAKE_NODE=1` with `SEAL_RACE_SHOP_CONTRACT=1`): a Shop on the fake node, so
 * the tab's real Shop purchases (`@kasseal/txbuilder` `buildShopOpen` / `buildShopBuy`, signed by the stand-in
 * wallet's test key) go through the server's Shop claim (`ShopChain.claim`, `GET /play/shop/cell`) end to end.
 *
 * A ledger of covenant-bound cells beside the fake node (whose `ChainTx` has no covenant bindings): the Shop genesis
 * (the tn10 build with its published genesis catalogue, a throwaway admin key, lineage S by KIP-20), purchases taken in
 * the KIP-24 plain form, outputs recorded with their bindings, a Locker's genesis remembered as authorised by S, and
 * acceptance about 1.1 s after submit (blue score +10 a second, so CONFIRM_DEPTH passes about a second later). The
 * buyer's P2PK coins are the fake node's (spent there; change paid back there). It runs no script: the contracts' rules
 * are the covenant VM's job (checked during development), and the builders' own `checkShopTx` ran in the tab. Never on a real server.
 */
import { covenantIdKip20 } from '../../../../../packages/codec/src/blake2b.ts';
import { txidV1, type PlainTx } from '../../../../../packages/codec/src/kip24.ts';
import { addressOfScriptOn, fromHex, newSecretKey, shopProgram, toHex, xOnlyPublicKey } from '@kasseal/seal-race-net/chain';
import type { GenesisTxView, ShopState } from '@kasseal/seal-race-net/chain';
import { p2shScript } from '../../../../../packages/codec/src/blake2b.ts';
import { SHOP_BUILDS } from '../../../../../packages/txbuilder/src/shop-programs.ts';

/** The Shop cell's value (txbuilder SHOP_KAS_DEFAULT: 10 KAS). */
const SHOP_KAS_DEFAULT = 1_000_000_000n;
import type { FakeNode } from './fakeNode.ts';
import type { CovTx, ShopChainSource } from './shop.ts';
import { DepositError } from './deposits.ts';

interface Cell { amount: bigint; spk: Uint8Array; covenantId: string | null; address: string }
interface Rec { txid: string; tx: CovTx; at: number; acceptAt: number }

const NET = 'testnet-10';
const isP2pk = (spk: Uint8Array): boolean => spk.length === 34 && spk[0] === 0x20 && spk[33] === 0xac;

export class DevShopLedger implements ShopChainSource {
  readonly shopId: string;
  readonly shopAddress: string;
  readonly fundAddress = SHOP_BUILDS.tn10.fundAddress;
  readonly genesisSpk: string;
  /** The catalogue state (hex), for `GET /play/shop/cell`: the tab builds the Shop program from it. */
  readonly catalogueHex: string;
  readonly #node: FakeNode;
  readonly #clock: () => number;
  readonly #t0: number;
  readonly #cells = new Map<string, Cell>();
  readonly #txs = new Map<string, Rec>();
  readonly #genesisOfK = new Map<string, { txid: string; auth: string }>();
  readonly #genesis: GenesisTxView;

  constructor(node: FakeNode, clock: () => number = Date.now) {
    this.#node = node;
    this.#clock = clock;
    this.#t0 = clock();
    // the tn10 build with its published genesis catalogue (networks.json) and a throwaway admin key
    const cat: ShopState = { version: 1n, adminPk: xOnlyPublicKey(newSecretKey()), prices: fromHex(SHOP_BUILDS.tn10.genesisPrices), bundles: fromHex(SHOP_BUILDS.tn10.genesisBundles) };
    const program = shopProgram(cat, SHOP_BUILDS.tn10.suffix);
    const spk = p2shScript(program);
    const gin = { txid: toHex(xOnlyPublicKey(newSecretKey())), index: 0 };
    this.shopId = covenantIdKip20(gin.txid, 0, [{ index: 0, value: SHOP_KAS_DEFAULT, scriptVersion: 0, script: spk }]);
    this.shopAddress = addressOfScriptOn(spk, NET)!;
    this.genesisSpk = toHex(spk);
    this.catalogueHex = toHex(program.subarray(1, 133)); // the 132-byte state after the 0x6b prefix
    this.#genesis = { inputs: [{ outpoint: gin }], outputs: [{ value: SHOP_KAS_DEFAULT, spk, covenant: { authorizingInput: 0, covenantId: this.shopId } }] };
    const gtx = toHex(xOnlyPublicKey(newSecretKey()));
    this.#cells.set(`${gtx}:0`, { amount: SHOP_KAS_DEFAULT, spk, covenantId: this.shopId, address: this.shopAddress });
  }

  #blue(at: number = this.#clock()): number {
    return 1_000 + Math.floor((at - this.#t0) / 100);
  }

  /** The newest Shop cell (lineage S). */
  cell(): string | null {
    for (const [k, c] of [...this.#cells].reverse()) if (c.covenantId === this.shopId) return k;
    return null;
  }

  /** `POST /play/dev/shop-submit`: a signed purchase (the KIP-24 plain form, u64 as decimal strings). */
  submit(raw: unknown): { txid: string } {
    const tx = parsePlain(raw);
    const txid = txidV1(tx).txid;
    if (this.#txs.has(txid)) return { txid };
    const ins: { key: string; amount: bigint; covenantId: string | null; p2pk: boolean }[] = [];
    for (const [i, x] of tx.inputs.entries()) {
      const key = `${x.transactionId}:${x.index}`;
      const c = this.#cells.get(key);
      if (c) { ins.push({ key, amount: c.amount, covenantId: c.covenantId, p2pk: false }); continue; }
      const u = this.#node.utxoSet.get(key);
      if (u && isP2pk(u.spk)) { ins.push({ key, amount: u.amount, covenantId: null, p2pk: true }); continue; }
      // the Shop cell was spent by another purchase first: the tab re-points (a buy) or asks again (an open)
      if (i === 0) throw new DepositError(409, 'shop-moved', this.cell() ?? '');
      throw new DepositError(422, 'missing-input', `no coin at ${key}`);
    }
    const sumIn = ins.reduce((a, x) => a + x.amount, 0n);
    const sumOut = tx.outputs.reduce((a, o) => a + o.value, 0n);
    if (sumOut > sumIn) throw new DepositError(422, 'rejected', 'outputs above inputs');
    for (const x of ins) {
      if (x.p2pk) this.#node.utxoSet.delete(x.key);
      else this.#cells.delete(x.key);
    }
    tx.outputs.forEach((o, index) => {
      const spk = fromHex(o.script);
      const cov = o.covenant?.covenantId ?? null;
      if (cov === null && isP2pk(spk)) { this.#node.fund(spk, o.value, txid, index); return; }
      this.#cells.set(`${txid}:${index}`, { amount: o.value, spk, covenantId: cov, address: addressOfScriptOn(spk, NET) ?? '' });
      // a Locker's genesis: bound to a new lineage, authorised by the Shop input
      if (o.covenant && cov !== this.shopId && ins[o.covenant.authorizingInput]?.covenantId === this.shopId) this.#genesisOfK.set(cov!, { txid, auth: this.shopId });
    });
    const now = this.#clock();
    const cov: CovTx = {
      txid, accepted: false, acceptingBlueScore: null, inputs: ins.map((x) => ({ covenantId: x.covenantId })),
      outputs: tx.outputs.map((o) => ({ covenantId: o.covenant?.covenantId ?? null, spk: o.script, amount: o.value })), payload: tx.payload,
    };
    this.#txs.set(txid, { txid, tx: cov, at: now, acceptAt: now + 1_100 });
    return { txid };
  }

  async tx(txid: string): Promise<CovTx | null> {
    const r = this.#txs.get(txid);
    if (!r) return null;
    const accepted = this.#clock() >= r.acceptAt;
    return { ...r.tx, accepted, acceptingBlueScore: accepted ? this.#blue(r.acceptAt) : null };
  }

  async genesisTx(id: string): Promise<GenesisTxView | null> {
    return id === this.shopId ? this.#genesis : null;
  }

  async virtualBlueScore(): Promise<number> {
    return this.#blue();
  }

  async covenantGenesis(id: string): Promise<{ txid: string; authorizingCovenantId: string | null } | null> {
    const g = this.#genesisOfK.get(id);
    return g ? { txid: g.txid, authorizingCovenantId: g.auth } : null;
  }

  async utxos(address: string): Promise<{ outpoint: string; amount: bigint; covenantId: string | null }[]> {
    return [...this.#cells].filter(([, c]) => c.address === address).map(([outpoint, c]) => ({ outpoint, amount: c.amount, covenantId: c.covenantId }));
  }

  async history(): Promise<CovTx[]> {
    return Promise.all([...this.#txs.keys()].reverse().map((t) => this.tx(t))).then((v) => v.filter((x): x is CovTx => x !== null && x.accepted));
  }
}

function parsePlain(raw: unknown): PlainTx {
  const o = raw as Record<string, unknown> | null;
  if (!o || !Array.isArray(o['inputs']) || !Array.isArray(o['outputs'])) throw new DepositError(400, 'bad-tx', 'not a transaction');
  const big = (v: unknown): bigint => BigInt(String(v));
  return {
    version: Number(o['version'] ?? 1),
    inputs: (o['inputs'] as Record<string, unknown>[]).map((i) => ({
      transactionId: String(i['transactionId']), index: Number(i['index']), sequence: big(i['sequence'] ?? 0), signatureScript: String(i['signatureScript'] ?? ''), computeBudget: Number(i['computeBudget'] ?? 0),
    })),
    outputs: (o['outputs'] as Record<string, unknown>[]).map((x) => ({
      value: big(x['value']), scriptVersion: Number(x['scriptVersion'] ?? 0), script: String(x['script']),
      covenant: x['covenant'] ? { authorizingInput: Number((x['covenant'] as Record<string, unknown>)['authorizingInput']), covenantId: String((x['covenant'] as Record<string, unknown>)['covenantId']) } : null,
    })),
    lockTime: big(o['lockTime'] ?? 0), subnetworkId: String(o['subnetworkId'] ?? '0'.repeat(40)), gas: big(o['gas'] ?? 0), payload: String(o['payload'] ?? ''),
  };
}
