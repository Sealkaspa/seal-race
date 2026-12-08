/**
 * Kasseal's wallet pieces reused as they are, by path (pure TypeScript with no imports of their own):
 * the Kaspa address codec (`packages/txbuilder/src/wallet/address.ts`) and the message-signature normaliser the app's
 * KasWare and Kaspire adapters use (`packages/txbuilder/src/wallet/message.ts`).
 *
 * The app's wallet adapters themselves are not included: they bring the transaction builder and its
 * SDK types with them, which the game does not need for a sign-in. `wallets.ts` makes the same provider calls with
 * the same checks (network asserted, the account's key checked against its address, Schnorr signatures only).
 */
export { addressPrefixOf, decodeAddress, xOnlyKeyOfAddress } from '../../../../packages/txbuilder/src/wallet/address.ts';
export { kaspaMessageSignature, MessageSignatureError } from '../../../../packages/txbuilder/src/wallet/message.ts';

/** Wallet install pages. */
export const KASWARE_INSTALL_URL = 'https://chromewebstore.google.com/detail/kasware-wallet/hklhheigdmpoolooomdihmhlpjjdbklf';
export const KASWARE_HOME_URL = 'https://kasware.xyz/';
export const KASPIRE_INSTALL_URL = 'https://chromewebstore.google.com/detail/kaspire-wallet/ldjonnkfjmcingabncepnibledcanmoe';
export const KASPIRE_HOME_URL = 'https://kaspire.kaslab.space/';
/** Kastle on the Chrome Web Store (extension id oambclflhjfppdmkghokjmpppmaebego, the one kastle.cc links). */
export const KASTLE_INSTALL_URL = 'https://chromewebstore.google.com/detail/kastle/oambclflhjfppdmkghokjmpppmaebego';
/** Kastle's own site (the `rdns` its provider announces). */
export const KASTLE_HOME_URL = 'https://kastle.cc/';
