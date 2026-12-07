/**
 * The local-development runtime: one in-page fake chain per network (saved in localStorage) and the fake wallet's approval
 * prompt. Every "wallet window" of Race on Kaspa and the Shop contract is this prompt while the chain is fake: a real
 * wallet is never asked to sign or pay anything here, and no coin leaves the fake.
 *
 * Dev knobs (console or the test scripts): `__fakeChain.mode = 'slow' | 'down' | 'normal'`, `__fakeChain.dropNext = 2`,
 * `__fakeChain.contention = 1`, `__fakeChain.advanceDaa(864000)`, `__fakeWallet.auto = true` (approve every prompt).
 */
import { create } from 'zustand';
import { addressPrefixOf } from '../../../../packages/txbuilder/src/wallet/address.ts';
import type { ChainTx, Outpoint } from './codec.ts';
import { FakeChain } from './fakeChain.ts';
import { devFakeNode } from './flags.ts';
import { SOMPI_PER_KAS } from './money.ts';

const chains = new Map<string, FakeChain>();

export function fakeChain(network: string): FakeChain {
  let c = chains.get(network);
  if (c) return c;
  const key = `sealrace.fakechain.${network}`;
  c = new FakeChain({
    prefix: addressPrefixOf(network),
    load: () => { try { return localStorage.getItem(key); } catch { return null; } },
    save: (json) => { try { localStorage.setItem(key, json); } catch { /* full or private: this tab only */ } },
  });
  const knob = devFakeNode();
  if (knob === 'slow' || knob === 'down') c.mode = knob;
  chains.set(network, c);
  if (typeof window !== 'undefined') (window as unknown as { __fakeChain?: FakeChain }).__fakeChain = c;
  return c;
}

/** Test coins the fake gives a signed-in address the first time (fake chain only). */
export const FAKE_WALLET_START = 1_000n * SOMPI_PER_KAS;

/** The fake wallet's coins at an address, topped up once from the fake faucet. */
export function fakeWalletCoins(chain: FakeChain, address: string): { outpoint: Outpoint; value: bigint; accepted: boolean }[] {
  if (chain.balance(address) === 0n) chain.faucet(address, FAKE_WALLET_START);
  return chain.utxosOf(address).sort((a, b) => (a.value > b.value ? -1 : 1));
}

// ------------------------------------------------------------------ the wallet prompt

export interface WalletPrompt {
  id: number;
  title: string;
  rows: [string, string][];
  note?: string;
  approve: string;
}

interface PromptState {
  prompt: WalletPrompt | null;
  /** Approve every prompt at once (tests). */
  auto: boolean;
}

export const useWalletPrompt = create<PromptState>(() => ({ prompt: null, auto: false }));
let pid = 0;
let answer: ((ok: boolean) => void) | null = null;

if (typeof window !== 'undefined') {
  (window as unknown as { __fakeWallet?: unknown }).__fakeWallet = {
    set auto(v: boolean) { useWalletPrompt.setState({ auto: v }); },
    get auto() { return useWalletPrompt.getState().auto; },
  };
}

/** Open the fake wallet's window; resolves true on Approve. */
export function askWallet(p: Omit<WalletPrompt, 'id'>): Promise<boolean> {
  answer?.(false);
  if (useWalletPrompt.getState().auto) return new Promise((r) => setTimeout(() => r(true), 400));
  return new Promise((resolve) => {
    answer = resolve;
    useWalletPrompt.setState({ prompt: { ...p, id: ++pid } });
  });
}

export function answerWallet(ok: boolean): void {
  const a = answer;
  answer = null;
  useWalletPrompt.setState({ prompt: null });
  a?.(ok);
}

/** The fake wallet pays `sompi` to `to` from `from` (its own coin selection and change), fee on top. */
export function fakeWalletPay(chain: FakeChain, from: string, to: string, sompi: bigint, fee: bigint, kind: ChainTx['kind'] = 'pay'): ChainTx {
  const coins = fakeWalletCoins(chain, from);
  const picked: typeof coins = [];
  let sum = 0n;
  for (const c of coins) {
    if (sum >= sompi + fee) break;
    picked.push(c);
    sum += c.value;
  }
  if (sum < sompi + fee) throw new Error('Not enough KAS in the wallet.');
  const outputs = [{ address: to, value: sompi }];
  if (sum - sompi - fee > 0n) outputs.push({ address: from, value: sum - sompi - fee });
  return { kind, inputs: picked.map((c) => ({ outpoint: c.outpoint, sig: `${'00'.repeat(64)}01` })), outputs, payload: '' };
}
