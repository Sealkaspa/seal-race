/**
 * Kasseal's transaction pieces the chain library reuses as they are, by path (pure TypeScript, no SDK, no WASM), as
 * the game already reuses the address codec (`apps/seal-race/src/identity/kaspa.ts`):
 *
 * - `packages/txbuilder/src/wallet/sighash.ts`: the rusty-kaspa v1 signature hash, checked against the node;
 * - `packages/txbuilder/src/wallet/address.ts`: the Kaspa address codec;
 * - `packages/txbuilder/src/mass.ts`: the consensus mass and fee model (compute, transient, KIP-9 storage).
 *
 * `@kasseal/codec` (a workspace dependency) gives BLAKE2b, the P2SH script, the KIP-24 txid and the push encodings.
 * The multi-megabyte Kaspa web SDK is never loaded by the game.
 */
export { SIGHASH_ALL, SIGHASH_ANYONECANPAY, sighash, type SighashTx } from '../../../txbuilder/src/wallet/sighash.ts';
export {
  ADDRESS_VERSION_PUBKEY, ADDRESS_VERSION_SCRIPT_HASH, AddressError, addressOfScript, addressPrefixOf, decodeAddress, encodeAddress, xOnlyKeyOfAddress,
} from '../../../txbuilder/src/wallet/address.ts';
export {
  FEERATE_SOMPI_PER_GRAM, FEERATE_MAX_SOMPI_PER_GRAM, P2PK_OUTPUT_FLOOR, STORAGE_MASS_PARAMETER, masses, type Masses, type TxShape,
} from '../../../txbuilder/src/mass.ts';
