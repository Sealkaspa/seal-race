/**
 * The rusty-kaspa WASM SDK, as the public `@kassealhq/sdk` package ships and verifies it. The Shop builders use it for
 * transaction objects, genesis binding population (`populateGenesisCovenants`), `finalize()`, Schnorr input signatures
 * and P2PK scripts. Everything consensus-critical the SDK does not expose is implemented in this repository instead:
 * the mass and fee model (`mass.ts`), the P2SH hash, the KIP-20 covenant id and the KIP-24 txid (`@kasseal/codec`).
 *
 * Install the SDK once before building: in a browser `await installWebSdk()` (WASM loaded by `@kassealhq/sdk/web`);
 * in Node `installSdk(loadKaspaSdk())` from `@kassealhq/sdk/node`.
 */

import type { KaspaSdk } from '@kassealhq/sdk';

export type { KaspaSdk };
/** The SDK's `Transaction`. */
export type SdkTransaction = InstanceType<KaspaSdk['Transaction']>;
/** The SDK's `PrivateKey`. */
export type SdkPrivateKey = InstanceType<KaspaSdk['PrivateKey']>;
/** The SDK's `UtxoEntryReference`. */
export type SdkUtxoEntryReference = KaspaSdk['UtxoEntryReference']['prototype'];
type InputsOf<T> = T extends { inputs: infer I } ? I : never;
type ElementOf<T> = T extends readonly (infer E)[] ? E : never;
/** The plain input object (`ITransactionInput`) the SDK's `Transaction` constructor accepts. */
export type SdkTransactionInputInit = Exclude<ElementOf<InputsOf<ConstructorParameters<KaspaSdk['Transaction']>[0]>>, InstanceType<KaspaSdk['TransactionInput']>>;

/** The upstream version the SDK must report. */
export const SDK_VERSION = '2.1.0';

let installed: KaspaSdk | undefined;

/** Install an SDK namespace. Refuses one that does not report `SDK_VERSION`. */
export function installSdk(k: KaspaSdk): void {
  const v = typeof k.version === 'function' ? k.version() : undefined;
  if (v !== SDK_VERSION) throw new Error(`SDK reports version ${JSON.stringify(v)}, expected ${SDK_VERSION}`);
  installed = k;
}

/** True once an SDK is installed. */
export function sdkAvailable(): boolean {
  return installed !== undefined;
}

/** Browser: load the WASM SDK through `@kassealhq/sdk/web` (checksum-verified there) and install it. */
export async function installWebSdk(network: 'testnet-10' | 'mainnet' = 'testnet-10'): Promise<void> {
  if (installed) return;
  const web = await import('@kassealhq/sdk/web');
  if (!web.sdkAvailable()) await web.initWeb({ network });
  installSdk(web.sdk());
}

/** The installed SDK namespace. */
export function sdk(): KaspaSdk {
  if (installed === undefined) throw new Error('the Kaspa SDK is not installed: call installWebSdk() (browser) or installSdk(loadKaspaSdk()) (Node) first');
  return installed;
}
