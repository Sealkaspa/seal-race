/** Plan pieces the Shop builders use: a P2PK funding input and a change output. */

import { fundingInput, type FundingUtxo, type InputPlan, type ResidualOutput } from './assemble.ts';
import { BUDGETS } from './mass.ts';
import { P2PK_PLACEHOLDER_SIGSCRIPT } from './sigscript.ts';

/** A P2PK funding input (signed by the wallet). */
export function kasInput(utxo: FundingUtxo, label = 'funding (P2PK)'): InputPlan {
  return fundingInput(utxo, label, BUDGETS.p2pk, P2PK_PLACEHOLDER_SIGSCRIPT);
}

/** Change back to a P2PK script; dropped into the fee below `dropBelow` (default 0.1 KAS). */
export function changeTo(spk: Uint8Array, label = 'change', dropBelow: bigint = 10_000_000n): ResidualOutput {
  return { label, spk, binding: undefined, cell: undefined, minimum: 0n, dropBelow };
}
