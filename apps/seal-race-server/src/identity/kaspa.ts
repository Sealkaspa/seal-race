/**
 * The Kasseal pieces the play sign-in reuses as they are, by path (pure TypeScript, no dependencies of their own,
 * so the game container needs no new packages):
 *
 * - `verifyKaspaMessage` (`packages/codec/src/verified.ts`): the Kaspa message signature check (BIP-340 Schnorr over
 *   rusty-kaspa's PersonalMessageSigningHash), checked against the SDK's own signMessage/verifyMessage in Kasseal's
 *   tests. The Kasseal app's sign-in checks the same signature.
 * - `decodeAddress` / `addressPrefixOf` (`packages/txbuilder/src/wallet/address.ts`): Kaspa address codec.
 */
export { verifyKaspaMessage } from '../../../../packages/codec/src/verified.ts';
export { ADDRESS_VERSION_PUBKEY, AddressError, addressPrefixOf, decodeAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
