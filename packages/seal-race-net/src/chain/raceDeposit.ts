/**
 * The `RaceDeposit` template binding (`packages/contracts/race/v1`): the program, its
 * state codec, the P2SH script and address of a deposit, the entry tags and the contract's constants. Plain
 * TypeScript, no compiler, no SDK: the tab and the game server derive the same address byte for byte, and the test
 * suite checks every constant here against the committed artifact (`artifacts/manifest.json`, the placeholder
 * bytecode) and the address vector in `vectors.ts` (verified against the covenant VM during development).
 *
 * Program = `6b || state(92) || suffix(466)`, state (KCC-1) = `20 sessionKey(32) | 20 ownerPk(32) | 10 depositId(16) |
 * 08 expiryDaa(u64 LE)`. Nothing here holds or derives a key.
 */
import { bytesEqual, concat, fromHex, isXOnlyPubkey, p2shScript, toHex } from '@kasseal/codec';
import { ADDRESS_VERSION_SCRIPT_HASH, addressOfScript, addressPrefixOf, decodeAddress, encodeAddress } from './deps.ts';

/** The suffix of the committed RaceDeposit build (sha256 in `artifacts/manifest.json`, `raceDeposit.suffix`). */
export const RACE_DEPOSIT_SUFFIX_HEX =
  '6c7604d1cf60e08763755479825197009d75b3519c69b4519c695479827c75519601419c695479014051957651937f01007e519c6954795479ac6900c300bf876900d5200000000000000000000000000000000000000000000000000000000000000000876900c27604001bb700a2697600be0320a10794a26975757575757551677604e505c7008763755479825197009d75b3519c69b4519c695479827c75519601419c695479014051957651937f01007e519c6954795479ac6900c30300002054797e01ac7e876900d5200000000000000000000000000000000000000000000000000000000000000000876900c200be0320a10794a26975757575755167760406d2fae8876375547982599f6975b90300002054797e01ac7e567900a2695679b39f69567952799e695679bf78876978c378876978d5200000000000000000000000000000000000000000000000000000000000000000876978c25279bea26975757575757575516776048e4a7641876375767600050088526a74a569b0b3519c69b4519c6900c30300002054797e01ac7e876900d5200000000000000000000000000000000000000000000000000000000000000000876900c200be0320a10794a2697575757551676a68686868';
/** The template hash of the build (manifest `raceDeposit.templateHash`), for logs and the README. */
export const RACE_DEPOSIT_TEMPLATE_HASH = '5ee037653c21a8de1fc89fbdab050278e7e8fa1a2fb8923877c718c274673356';
/** Length of the KCC-1 state at offset 1. */
export const RACE_DEPOSIT_STATE_LEN = 92;
const SUFFIX = fromHex(RACE_DEPOSIT_SUFFIX_HEX);
/** Program length: 1 + 92 + 466 = 559 bytes (manifest `bytecodeBytes`). */
export const RACE_DEPOSIT_PROGRAM_LEN = 1 + RACE_DEPOSIT_STATE_LEN + SUFFIX.length;

/** Entry dispatch tags (manifest `raceDeposit.entries`). */
export const RACE_DEPOSIT_TAGS = Object.freeze({ record: 'd1cf60e0', withdraw: 'e505c700', reclaim: '06d2fae8', refundExpired: '8e4a7641' } as const);
export type RaceDepositEntry = keyof typeof RACE_DEPOSIT_TAGS;

/** Contract constants (manifest `constants`), sompi. */
export const MIN_KEEP = 12_000_000n; // 0.12 KAS
export const RECORD_FEE_CAP = 500_000n;
export const WITHDRAW_FEE_CAP = 500_000n;
export const REFUND_FEE_CAP = 500_000n;
/** The smallest deposit the game makes (any amount from 0.5 KAS up, no maximum). The contract itself accepts any value. */
export const DEPOSIT_MIN = 50_000_000n;
/** The deposit the card suggests. */
export const DEPOSIT_DEFAULT = 50_000_000n;
/** Expiry: deposit DAA + 864,000 (about 24 h at 10 blocks per second). */
export const EXPIRY_DAA_DEFAULT = 864_000n;
/** A sponsored coin's expiry: about 2 h. */
export const EXPIRY_DAA_SPONSORED = 72_000n;
/** The tab stops using a coin this many DAA before its expiry (about 1 h). */
export const EXPIRY_MARGIN_DAA = 36_000n;
/** Compute budgets per input, units of 100 g (measured in the covenant VM during development, plus 1). */
export const BUDGETS = Object.freeze({ record: 11, withdraw: 11, reclaim: 1, refundExpired: 1, p2pk: 11 });
/** Largest DAA score a lock time may carry (timestamps start at 500,000,000,000). */
const MAX_DAA = 499_999_999_999n;

/** A deposit's state, fixed at creation. */
export interface DepositState {
  /** x-only Schnorr key made in the player's tab for this deposit. */
  readonly sessionKey: Uint8Array;
  /** x-only Schnorr key of the refund address: the player's wallet, or the sponsor wallet. */
  readonly ownerPk: Uint8Array;
  /** 16 random bytes. */
  readonly depositId: Uint8Array;
  /** DAA score from which anyone may refund. */
  readonly expiryDaa: bigint;
}

/** Why a state cannot be a deposit (the program or the builder would refuse it), or undefined. */
export function depositStateProblem(s: DepositState): string | undefined {
  if (s.sessionKey.length !== 32 || !isXOnlyPubkey(s.sessionKey)) return 'sessionKey is not an x-only Schnorr key';
  if (s.ownerPk.length !== 32 || !isXOnlyPubkey(s.ownerPk)) return 'ownerPk is not an x-only Schnorr key';
  if (bytesEqual(s.sessionKey, s.ownerPk)) return 'the session key must not be the owner key';
  if (s.depositId.length !== 16) return 'depositId is not 16 bytes';
  if (typeof s.expiryDaa !== 'bigint' || s.expiryDaa <= 0n || s.expiryDaa > MAX_DAA) return 'expiryDaa is not a DAA score';
  return undefined;
}

function le8(v: bigint): Uint8Array {
  const out = new Uint8Array(8);
  let x = v;
  for (let i = 0; i < 8; i++) {
    out[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return out;
}

/** The 92 state bytes. Throws on a state that cannot be a deposit. */
export function encodeDepositState(s: DepositState): Uint8Array {
  const p = depositStateProblem(s);
  if (p !== undefined) throw new Error(`race deposit state: ${p}`);
  return concat(Uint8Array.of(0x20), s.sessionKey, Uint8Array.of(0x20), s.ownerPk, Uint8Array.of(0x10), s.depositId, Uint8Array.of(0x08), le8(s.expiryDaa));
}

/** The program `R` of a deposit (559 bytes). */
export function depositProgram(s: DepositState): Uint8Array {
  return concat(Uint8Array.of(0x6b), encodeDepositState(s), SUFFIX);
}

/** The state of a RaceDeposit program, or undefined when `program` is not one of this build. */
export function decodeDepositProgram(program: Uint8Array): DepositState | undefined {
  if (program.length !== RACE_DEPOSIT_PROGRAM_LEN || program[0] !== 0x6b) return undefined;
  if (!bytesEqual(program.subarray(1 + RACE_DEPOSIT_STATE_LEN), SUFFIX)) return undefined;
  const st = program.subarray(1, 1 + RACE_DEPOSIT_STATE_LEN);
  if (st[0] !== 0x20 || st[33] !== 0x20 || st[66] !== 0x10 || st[83] !== 0x08) return undefined;
  let expiry = 0n;
  for (let i = 7; i >= 0; i--) expiry = (expiry << 8n) | BigInt(st[84 + i]!);
  const s: DepositState = { sessionKey: st.slice(1, 33), ownerPk: st.slice(34, 66), depositId: st.slice(67, 83), expiryDaa: expiry };
  return depositStateProblem(s) === undefined ? s : undefined;
}

/** The deposit's script public key (P2SH, 35 bytes: `aa 20 blake2b(R) 87`). */
export function depositScript(s: DepositState): Uint8Array {
  return p2shScript(depositProgram(s));
}

/** The deposit's `kaspa:p…` / `kaspatest:p…` address on `network` ('mainnet' | 'testnet-10'). */
export function depositAddress(s: DepositState, network: string): string {
  return encodeAddress(addressPrefixOf(network), ADDRESS_VERSION_SCRIPT_HASH, depositScript(s).subarray(2, 34));
}

/** `20 <pk> ac`: a Schnorr P2PK script. */
export function p2pkScriptOf(xonly: Uint8Array): Uint8Array {
  if (xonly.length !== 32) throw new Error('x-only key is not 32 bytes');
  return concat(Uint8Array.of(0x20), xonly, Uint8Array.of(0xac));
}

/** The x-only key of a Schnorr P2PK script, or undefined. */
export function xOnlyOfP2pkScript(spk: Uint8Array): Uint8Array | undefined {
  if (spk.length !== 34 || spk[0] !== 0x20 || spk[33] !== 0xac) return undefined;
  return spk.slice(1, 33);
}

/** The script of an address (Schnorr P2PK or P2SH; ECDSA P2PK is refused: the deposit owner must be Schnorr). */
export function scriptOfAddress(address: string): Uint8Array {
  const a = decodeAddress(address);
  if (a.version === 0) return p2pkScriptOf(a.payload);
  if (a.version === 8) return concat(Uint8Array.of(0xaa, 0x20), a.payload, Uint8Array.of(0x87));
  throw new Error(`${address}: ECDSA addresses are not supported`);
}

/** The address of a script on `network`, or undefined when it has no address form. */
export function addressOfScriptOn(script: Uint8Array, network: string): string | undefined {
  return addressOfScript(script, addressPrefixOf(network));
}

/** Hex of a state, for logs and the deposits table. */
export function depositStateHex(s: DepositState): string {
  return toHex(encodeDepositState(s));
}

/** The expiry a new deposit gets from the current virtual DAA score (sponsored coins: 2 h). */
export function expiryFor(virtualDaa: bigint, sponsored = false): bigint {
  return virtualDaa + (sponsored ? EXPIRY_DAA_SPONSORED : EXPIRY_DAA_DEFAULT);
}

/** The Schnorr P2PK address of an x-only key on `network`. */
export function p2pkAddress(xonly: Uint8Array, network: string): string {
  return encodeAddress(addressPrefixOf(network), 0, xonly);
}
