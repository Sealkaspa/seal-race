/** Test helpers: the Kaspa SDK installed from `@kassealhq/sdk/node`, deterministic test keys and fake funding. */
import { loadKaspaSdk } from '@kassealhq/sdk/node';
import { fromHex } from '@kasseal/codec';
import { installSdk, p2pkScript, sdk, sdkAvailable, type FundingUtxo } from '../src/index.ts';

if (!sdkAvailable()) installSdk(loadKaspaSdk());

export const NETWORK_ID = 'testnet-10';

/** A deterministic test key (never funded, test-only). */
export function testKey(seed: number): { priv: InstanceType<ReturnType<typeof sdk>['PrivateKey']>; address: string; xonly: Uint8Array } {
  const k = sdk();
  const priv = new k.PrivateKey(seed.toString(16).padStart(64, '0'));
  return { priv, address: priv.toAddress(NETWORK_ID).toString(), xonly: fromHex(priv.toPublicKey().toXOnlyPublicKey().toString()) };
}

export function fakeOutpoint(seed: number, index = 0): { txid: string; index: number } {
  return { txid: seed.toString(16).padStart(2, '0').repeat(32), index };
}

export function fakeFunding(address: string, amount: bigint, seed: number): FundingUtxo {
  return { outpoint: fakeOutpoint(seed), amount, spk: p2pkScript(address), daaScore: 1n, address };
}
