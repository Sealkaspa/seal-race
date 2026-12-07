/**
 * The KIP-24 plain transaction form of an SDK transaction. `PlainTx` is the SDK-independent form the txid (`txidV1`)
 * is computed over; `plainTxFromSdk` extracts it from an SDK transaction after `finalize()`.
 */

import type { PlainTx } from '@kasseal/codec';
import type { SdkTransaction } from './sdk.ts';

export { NATIVE_SUBNETWORK_ID, plainTxFromJson, plainTxToJson, txidV1, type PlainTx } from '@kasseal/codec';

/** Extract the plain form of an SDK transaction (after `finalize()`). */
export function plainTxFromSdk(tx: SdkTransaction): PlainTx {
  return {
    version: tx.version,
    inputs: tx.inputs.map((i) => ({
      transactionId: i.previousOutpoint.transactionId,
      index: i.previousOutpoint.index,
      sequence: i.sequence,
      signatureScript: i.signatureScript ?? '',
      computeBudget: i.computeBudget,
    })),
    outputs: tx.outputs.map((o) => ({
      value: o.value,
      scriptVersion: o.scriptPublicKey.version,
      script: o.scriptPublicKey.script,
      covenant: o.covenant ? { authorizingInput: o.covenant.authorizingInput, covenantId: o.covenant.covenantId.toString() } : null,
    })),
    lockTime: tx.lockTime,
    subnetworkId: tx.subnetworkId,
    gas: tx.gas,
    payload: tx.payload,
  };
}
