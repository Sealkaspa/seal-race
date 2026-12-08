/**
 * Wallet sign requests: `prepareSignRequest(txJson, inputs, { networkId })` turns a built SafeJSON transaction into the
 * string a wallet signs (inputs to sign emptied, UTXO addresses filled, SIGHASH_ALL only) and returns its txid. Taken
 * from `@kassealhq/sdk`, which ships it with its wallet adapters; Kastle payments use it (apps/seal-race kastlePay.ts).
 */
export { prepareSignRequest, SignRequestError } from '@kassealhq/sdk';
export type { InputToSign, PreparedSignRequest, SignInput } from '@kassealhq/sdk';
