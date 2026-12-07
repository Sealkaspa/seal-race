/**
 * Build Race on Kaspa for the game server from the environment (`config.ts`), or null when every chain switch is
 * off (the default: the game runs exactly as before).
 */
import type { Registry } from '../../metrics.ts';
import type { IdentityConfig } from '../config.ts';
import type { IdentityStore } from '../store.ts';
import { anyChain, loadChainConfig } from './config.ts';
import { ChainGame } from './game.ts';
import { NoNode, WrpcJsonNode } from './node.ts';
import { FakeNode } from './fakeNode.ts';
import { DevShopLedger } from './devShop.ts';
import { newSecretKey, p2pkScriptOf, xOnlyPublicKey } from '@kasseal/seal-race-net/chain';
import type { ChainNode } from './node.ts';
import { KaspaRestShopSource, LockerTemplate } from './shop.ts';
import { readSponsorKey } from './sponsor.ts';
import type { FundingLookup } from './deposits.ts';
import { KaspaRestSource, outputAddresses } from '../l1.ts';
import type { TxSource } from '../l1.ts';

export function createChainGame(
  idCfg: IdentityConfig, store: IdentityStore, log: (line: string) => void, metrics?: Registry, env: NodeJS.ProcessEnv = process.env, node?: ChainNode,
): ChainGame | null {
  const cfg = loadChainConfig(env, idCfg.enabled);
  if (!anyChain(cfg)) return null;
  // local development: an in-memory fake node (accepts ~1.1 s after submit, a child after its parent), stepped by a timer
  const dev = !node && cfg.devFakeNode ? new FakeNode({ network: idCfg.network }) : null;
  if (dev) {
    const t = setInterval(() => dev.step(), 100);
    t.unref?.();
    log('chain: SEAL_RACE_DEV_FAKE_NODE=1: an in-memory fake node (local development only; nothing touches a network)');
  }
  const n = node ?? dev ?? (cfg.onChain && cfg.nodeUrl ? new WrpcJsonNode(cfg.nodeUrl, idCfg.network, cfg.nodeTimeoutMs, log) : new NoNode());
  if (cfg.onChain && !cfg.nodeUrl && !node && !dev) log('chain: SEAL_RACE_ON_CHAIN=1 without SEAL_RACE_NODE_WRPC: nothing is relayed, races run unrecorded');
  // the dev sponsor: a throwaway key made at start, funded once with 100 tKAS on the fake node
  const devSponsor = dev ? newSecretKey() : null;
  if (dev && devSponsor) dev.fund(p2pkScriptOf(xOnlyPublicKey(devSponsor)), 100n * 100_000_000n);
  // the dev Shop: a Shop genesis on the fake node, so the tab's real purchases are claimed by the server's chain read
  const devShop = dev && cfg.shop.enabled ? new DevShopLedger(dev) : null;
  const gcfg = devShop ? { ...cfg, shop: { ...cfg.shop, shopId: devShop.shopId, shopAddress: devShop.shopAddress, fundAddress: devShop.fundAddress, genesisSpk: devShop.genesisSpk, catalogueHex: devShop.catalogueHex, lockerCacheMs: 0, cellCacheMs: 0 } } : cfg;
  const game = new ChainGame(gcfg, {
    db: store.db, store, node: n, network: idCfg.network, log, devNode: dev,
    ...(metrics ? { metrics } : {}),
    ...(devSponsor ? { sponsorKey: devSponsor } : cfg.sponsor.keyFile ? { sponsorKey: readSponsorKey(cfg.sponsor.keyFile) } : {}),
    ...(cfg.shop.enabled ? { shopSource: devShop ?? new KaspaRestShopSource(idCfg.kaspaRest), lockerTemplate: LockerTemplate.fromManifest(env.SEAL_RACE_SHOP_MANIFEST || undefined) } : {}),
    ...(devShop ? { devShop } : {}),
    // a deposit registration's txid is checked against its whole transaction before anything is written
    fundingLookup: dev ? (txid: string) => dev.txOutputs(txid) : node ? null : restLookup(new KaspaRestSource(idCfg.kaspaRest)),
  });
  return game;
}

/** The Kaspa REST API as a deposit registration's whole-transaction lookup (each output's address by index). */
export function restLookup(src: TxSource): FundingLookup {
  return async (txid) => outputAddresses(await src.tx(txid));
}

export { ChainGame } from './game.ts';
export { loadChainConfig } from './config.ts';
