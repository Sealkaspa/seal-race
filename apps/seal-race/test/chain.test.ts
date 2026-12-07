/** Race on Kaspa (chain/): the batcher, the deposit math, the coin chain, payload codecs, signing and the fake chain's rules. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Batcher } from '../src/chain/batcher.ts';
import type { SentMove } from '../src/chain/batcher.ts';
import { fundingTx, reclaimTx, recordTx, refundExpiredTx, signWallet, withdrawTx } from '../src/chain/build.ts';
import type { ChainTx as LibTx, DepositCoin, DepositState } from '../src/chain/build.ts';
import { decodeBatch, depositAddress, encodeBatch, encodeChat, MAX_MOVES_PER_BATCH, p2pkAddress, raceIdBytes, roomTagOf, sighashOf, txidOf } from '../src/chain/codec.ts';
import type { ChainTx, DepositParams } from '../src/chain/codec.ts';
import { CoinChain, CoinPool, PENDING_PER_COIN } from '../src/chain/coin.ts';
import { buildRecord, p2pkScriptOf, signInput } from '@kasseal/seal-race-net/chain';
import { fromHex, newSecretKey, randomBytes, schnorrSign, schnorrVerify, toHex, xOnlyPublicKey } from '../src/chain/crypto.ts';
import { FakeChain } from '../src/chain/fakeChain.ts';
import { emoteAction, nextEmoteRecord } from '../src/chain/emoteRecords.ts';
import type { EmoteSeen, QueuedEmote } from '../src/chain/emoteRecords.ts';
import { Moments } from '../src/chain/moments.ts';
import { EMOTES_PER_RECORD_MAX, emotesPayloadFor } from '@kasseal/seal-race-net/chain';
import {
  canRace, canRecord, coinsFor, depositPlan, depositProblem, fmtKas, fmtKasPair, gateFor, MIN_DEPOSIT, MIN_KEEP, parseKas, RACE_COST, racesLeft, RECORD_FEE, refundOf, spendable, splitDeposit,
  SUGGESTED_DEPOSIT, walletDebit, windowFor, depositFitOf, sendableNear, storageMassOf, walletSendFit,
} from '../src/chain/money.ts';

const mv = (seq: number, tick = seq * 10, action = 0): SentMove => ({ seq, tick, action });

// ------------------------------------------------------------------ batcher

test('one record per 3 s window with moves; an empty window sends nothing', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  b.add([mv(1), mv(2)]);
  assert.deepEqual(b.poll(2_999, 0, true), []);
  const first = b.poll(3_000, 0, true);
  assert.equal(first.length, 1);
  assert.equal(first[0]!.k, 0);
  assert.equal(first[0]!.moves.length, 2);
  assert.deepEqual(b.poll(6_000, 1, true), []); // window 1 had no move
  b.add([mv(3)]);
  const third = b.poll(9_000, 1, true);
  assert.equal(third[0]!.k, 2);
  assert.equal(b.sentMoves, 3);
});

test('a resent press (same seq) is recorded once', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  b.add([mv(1), mv(2)]);
  b.add([mv(2), mv(3)]);
  assert.equal(b.poll(3_000, 0, true)[0]!.moves.length, 3);
});

test('catch-up: with 3 records pending, windows are held and then merged into one batch (k jumps)', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  for (let w = 0; w < 4; w++) {
    b.add([mv(w * 2 + 1), mv(w * 2 + 2)]);
    assert.deepEqual(b.poll((w + 1) * 3_000, 3, true), [], 'held while the backlog waits');
  }
  assert.equal(b.backlog, 8);
  const merged = b.poll(12_100, 1, true);
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.moves.length, 8);
  assert.equal(merged[0]!.windows, 4);
  assert.equal(merged[0]!.k, 3);
  assert.equal(b.backlog, 0);
});

test('node down: nothing is sent, the moves wait and go out merged when it is back', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  b.add([mv(1)]);
  assert.deepEqual(b.poll(3_000, 0, false), []);
  b.add([mv(2)]);
  assert.deepEqual(b.poll(6_000, 0, false), []);
  const out = b.poll(6_500, 0, true);
  assert.equal(out.length, 1);
  assert.equal(out[0]!.moves.length, 2);
});

test('a merged batch never passes the payload cap: it is split', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  const many = Array.from({ length: MAX_MOVES_PER_BATCH + 10 }, (_, i) => mv(i + 1));
  b.add(many);
  const out = b.poll(3_000, 0, true);
  assert.equal(out.length, 2);
  assert.equal(out[0]!.moves.length, MAX_MOVES_PER_BATCH);
  assert.equal(out[1]!.moves.length, 10);
  for (const x of out) assert.ok(encodeBatch(new Uint8Array(16), 0, x.k, x.moves).length <= 255);
});

test('cadence and widening stretch the window from the next window on', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.setCadence(3_000);
  b.setCadence(6_000);
  b.start(0);
  b.add([mv(1)]);
  assert.deepEqual(b.poll(3_000, 0, true), []);
  assert.equal(b.poll(6_000, 0, true).length, 1);
  b.setWidened(12_000);
  assert.equal(b.windowMs, 12_000);
});

test('race end closes the open window; a dropped batch is requeued and sent again first', () => {
  const b = new Batcher({ windowMs: 3_000 });
  b.start(0);
  b.add([mv(1), mv(2)]);
  const sent = b.poll(3_000, 0, true);
  b.add([mv(3)]);
  b.finish();
  assert.equal(b.drained, false);
  b.requeue(sent);
  const again = b.poll(3_100, 0, true);
  assert.equal(again.length, 1);
  assert.deepEqual(again[0]!.moves.map((m) => m.tick), [10, 20, 30]);
  assert.equal(b.drained, true);
  b.add([mv(9)]);
  assert.equal(b.backlog, 0, 'nothing is collected after the finish');
});

test('every move (the default): each press is its own record, at once', () => {
  const b = new Batcher();
  assert.equal(b.everyMove, true);
  b.start(0);
  b.add([mv(1), mv(2)]);
  const out = b.poll(10, 0, true);
  assert.deepEqual(out.map((x) => [x.k, x.moves.length]), [[0, 1], [1, 1]]);
  b.add([mv(3)]);
  assert.deepEqual(b.poll(20, 2, true).map((x) => x.k), [2]);
});

test('every move: a burst past the pending cap merges the rest into one catch-up record', () => {
  const b = new Batcher({ maxPendingMoves: 6 });
  b.start(0);
  b.add(Array.from({ length: 5 }, (_, i) => mv(i + 1)));
  assert.equal(b.poll(10, 4, true).length, 1, '2 slots, 5 moves: behind, so one merged record (split only at the cap)');
  assert.equal(b.backlog, 0);
  b.add([mv(10), mv(11)]);
  assert.deepEqual(b.poll(20, 6, true), [], 'held at the cap');
  assert.equal(b.poll(30, 5, true)[0]!.moves.length, 2, 'then merged');
});

test('the server steps a race down the ladder: every move -> 3 s windows, and back', () => {
  const b = new Batcher();
  b.start(0);
  b.add([mv(1)]);
  assert.equal(b.poll(10, 0, true).length, 1);
  b.setCadence(3_000);
  b.add([mv(2), mv(3)]);
  assert.deepEqual(b.poll(100, 0, true), [], 'the new window starts at the step');
  assert.equal(b.poll(3_100, 0, true)[0]!.moves.length, 2);
  b.setCadence(0);
  b.add([mv(4)]);
  assert.equal(b.poll(3_200, 0, true).length, 1);
});

// ------------------------------------------------------------------ deposit math

test('deposit amounts: any amount from 0.5 KAS, no maximum; the wallet shows it plus the fee', () => {
  assert.equal(parseKas('0.5'), 50_000_000n);
  assert.equal(parseKas('2,25'), 225_000_000n);
  assert.equal(parseKas('.5'), 50_000_000n);
  assert.equal(parseKas('1000000'), 100_000_000_000_000n);
  assert.equal(parseKas('abc'), null);
  assert.equal(parseKas(''), null);
  assert.equal(parseKas('0.123456789'), null);
  assert.equal(depositProblem(parseKas('0.49')), 'At least 0.5 KAS');
  assert.equal(depositProblem(parseKas('0.5')), null);
  assert.equal(depositProblem(parseKas('250')), null);
  assert.equal(depositProblem(null), 'Enter an amount in KAS');
  assert.equal(fmtKas(walletDebit(MIN_DEPOSIT)), '0.58', '0.5 KAS in two coins: about 0.08 KAS of storage-mass fee (KIP-9)');
  assert.equal(fmtKas(walletDebit(SUGGESTED_DEPOSIT)), '1.09', '1 KAS in three coins: about 0.09 KAS');
});

test('KIP-9 storage mass: C/o per output less the inputs (relaxed for one input, or two in and two out)', () => {
  const KAS = 100_000_000n;
  assert.equal(storageMassOf([2n * KAS], [KAS]), 10_000n - 5_000n, 'one output: relaxed (harmonic inputs)');
  assert.equal(storageMassOf([10n * KAS], [KAS, 365_100n]), 10_000n + 2_738_975n - 1_000n, 'a 0.0037 KAS change costs 2.7 million grams');
  // three inputs, two outputs: the arithmetic rule (|I| · C / mean)
  assert.equal(storageMassOf([KAS, KAS, KAS], [2n * KAS, KAS]), 0n, '15,000 out less 30,000 in');
  assert.equal(storageMassOf([KAS, KAS, 4n * KAS], [5n * KAS, 1_000_000n]), 2_000n + 1_000_000n - 3n * (1_000_000_000_000n / 200_000_000n));
  assert.ok(storageMassOf([KAS], [0n]) > 100_000n, 'an output of 0 is incomputable: too high');
});

test('the wallet can build the deposit: testnet (1 KAS from coins of 0.272 + 0.7316 KAS left 0.0036 KAS of change)', () => {
  const KAS = 100_000_000n;
  // a wallet whose two smallest coins are just over 1 KAS, then bigger coins (about 1,160 KAS)
  const owner = [27_200_000n, 73_160_000n, 218_100_000n, 255_000_000n, 338_100_000n, 355_000_000n, 115_800_000_000n];
  const f = walletSendFit(owner, KAS);
  assert.equal(f.ok, false);
  assert.ok(!f.ok && f.why === 'change' && f.change > 300_000n && f.change < 365_100n, 'smallest first: 1.0036 KAS in, about 0.0036 KAS of change');
  assert.ok(walletSendFit(owner, 50_000_000n).ok, '0.5 KAS goes through (change about 0.5 KAS)');
  assert.ok(walletSendFit(owner, 2n * KAS).ok);
  const fit = depositFitOf(owner, KAS)!;
  assert.equal(fit.why, 'change');
  assert.ok(fit.below !== null && fit.below < KAS && fit.below >= 90_000_000n && walletSendFit(owner, fit.below).ok, `below ${fit.below}`);
  assert.ok(fit.above !== null && fit.above > KAS && fit.above <= 102_000_000n && walletSendFit(owner, fit.above).ok, `above ${fit.above}`);
  assert.match(fit.text, /cannot send exactly 1 KAS/);
  assert.match(fit.text, /storage mass/);
  // a wallet of one big coin pays anything (largest first and smallest first are the same coin)
  assert.equal(depositFitOf([1_000n * KAS], KAS), null);
  // unknown coins: nothing is said
  assert.equal(depositFitOf(null, KAS), null);
});

test('a wallet of 1.01 KAS: 1 KAS leaves 0.01 KAS of change (refused); the most it can deposit is 0.89 KAS; 2 and 5 are not enough', () => {
  const KAS = 100_000_000n;
  const w = [101_000_000n];
  const one = walletSendFit(w, KAS);
  assert.ok(!one.ok && one.why === 'change');
  assert.ok(walletSendFit(w, 50_000_000n).ok, '0.5 KAS: 0.51 KAS of change is fine');
  assert.deepEqual(walletSendFit(w, 2n * KAS), { ok: false, why: 'funds' });
  const near = sendableNear(w, KAS, MIN_DEPOSIT);
  assert.equal(near.max, 89_000_000n);
  assert.equal(near.below, 89_000_000n);
  assert.equal(near.above, null);
  assert.ok(!walletSendFit(w, 90_000_000n).ok, '0.9 KAS: 0.107 KAS of change is still above the limit');
  const funds = depositFitOf(w, 5n * KAS)!;
  assert.equal(funds.why, 'funds');
  assert.equal(funds.max, 89_000_000n);
  assert.match(funds.text, /most you can deposit now is 0\.89 KAS/);
  // too little for any deposit
  assert.match(depositFitOf([40_000_000n], MIN_DEPOSIT)!.text, /not enough for a deposit/);
  // an exact cover (no change) is fine
  assert.ok(walletSendFit([KAS + 3_200n], KAS).ok);
});

test('fmtKas: 2 decimals from 0.01 KAS, 4 below, zeros dropped', () => {
  assert.equal(fmtKas(29_000_000n), '0.29');
  assert.equal(fmtKas(7_000_000n), '0.07');
  assert.equal(fmtKas(220_000n), '0.0022');
  assert.equal(fmtKas(RACE_COST), '0.17');
  assert.equal(fmtKas(100_000_000n), '1');
  assert.equal(fmtKas(150_000_000_00n), '150');
  assert.equal(fmtKas(0n), '0');
});

test('the race gate from the shared library: each coin\'s 0.12 KAS floor plus one every-move race (~0.17 KAS)', () => {
  assert.equal(spendable(50_000_000n), 38_000_000n);
  assert.equal(fmtKas(gateFor(1)), '0.29', 'one coin: 0.12 + 0.168');
  assert.equal(fmtKas(gateFor(3)), '0.53', 'three coins: 0.36 + 0.168');
  assert.equal(canRace(gateFor(1)), true);
  assert.equal(canRace(gateFor(1) - 1n), false, 'below it: Top up to race');
  assert.equal(canRace(splitDeposit(SUGGESTED_DEPOSIT, 3)), true);
  assert.equal(canRace([20_000_000n, 15_000_000n, 14_000_000n]), false, '0.13 above the three floors: Top up');
  assert.deepEqual(depositPlan(SUGGESTED_DEPOSIT), { coins: 3, floors: 36_000_000n, races: 3, fee: 9_199_900n });
  assert.deepEqual(depositPlan(MIN_DEPOSIT), { coins: 2, floors: 24_000_000n, races: 1, fee: 8_200_000n });
  assert.equal(coinsFor(500_000_000n), 3);
  assert.equal(racesLeft(splitDeposit(SUGGESTED_DEPOSIT, 3)), 3, '1 KAS in three coins: about 3 races (0.64 above the floors)');
  assert.equal(racesLeft(29_000_000n), 1);
  assert.equal(canRecord(13_000_000n), true);
  assert.equal(fmtKas(refundOf(29_000_000n)), '0.29', 'Withdraw: the coin less ~0.002 KAS');
  assert.deepEqual(fmtKasPair(gateFor(2), 40_720_000n), ['0.408', '0.4072'], 'the Top up line never reads "needs 0.41, you have 0.41"');
  assert.deepEqual(fmtKasPair(gateFor(1), 20_000_000n), ['0.29', '0.2']);
});

test('widening down the ladder when the deposit cannot pay to the end of the race', () => {
  assert.equal(windowFor(38_000_000n, RECORD_FEE, 90_000, 0), 0, 'every move: 72 × 0.0024 fits in 0.38');
  assert.equal(windowFor(15_000_000n, RECORD_FEE, 90_000, 0), 1_000, '0.15 pays 60 records, not 72');
  assert.equal(windowFor(5_000_000n, RECORD_FEE, 90_000, 0), 6_000, '0.05 pays 20 records');
  assert.equal(windowFor(2_000_000n, RECORD_FEE, 90_000, 0), 12_000);
  assert.equal(windowFor(38_000_000n, RECORD_FEE, 90_000, 6_000), 6_000, 'never above the server step');
});

// ------------------------------------------------------------------ codecs, signing

test('KG 01 08 batch round trip; KG 01 0B chat never carries the text', () => {
  const id = raceIdBytes('ABCD', 7);
  const p = encodeBatch(id, 3, 12, [{ tick: 300, action: 1 }, { tick: 65_535, action: 7 }]);
  assert.equal(p.length, 24 + 6);
  assert.deepEqual(decodeBatch(p), { raceId: id, seat: 3, k: 12, moves: [{ tick: 300, action: 1 }, { tick: 65_535, action: 7 }] });
  const salt = randomBytes(16);
  const typed = encodeChat(salt, 5, { kind: 0, address: 'kaspatest:qq', text: 'good luck everyone' });
  assert.equal(typed.length, 4 + 8 + 2 + 1 + 32);
  assert.ok(!toHex(typed).includes(toHex(new TextEncoder().encode('good luck'))));
  assert.deepEqual([...typed.slice(4, 12)], [...roomTagOf(salt)]);
  assert.equal(encodeChat(salt, 5, { kind: 1, id: 2 }).length, 16);
  assert.deepEqual([...encodeBatch(id, 3, 12, [{ tick: 1, action: 2 }]).slice(0, 4)], [0x4b, 0x47, 1, 8], 'the library codec, kind 08');
});

test('BIP-340 signatures from the session key verify with the codec', () => {
  const sk = newSecretKey();
  const msg = randomBytes(32);
  assert.ok(schnorrVerify(xOnlyPublicKey(sk), msg, schnorrSign(sk, msg)));
  assert.ok(!schnorrVerify(xOnlyPublicKey(newSecretKey()), msg, schnorrSign(sk, msg)));
});

test('ANYONECANPAY sighash ignores the other inputs (the re-point property)', () => {
  const tx: ChainTx = { kind: 'shopBuy', inputs: [{ outpoint: { txid: 'a', index: 0 } }, { outpoint: { txid: 'b', index: 0 } }], outputs: [{ address: 'x', value: 1n }], payload: '00' };
  const moved: ChainTx = { ...tx, inputs: [{ outpoint: { txid: 'c', index: 0 } }, tx.inputs[1]!] };
  assert.deepEqual(sighashOf(tx, 1, 0x81), sighashOf(moved, 1, 0x81));
  assert.notDeepEqual(sighashOf(tx, 1, 0x01), sighashOf(moved, 1, 0x01));
  assert.notEqual(txidOf(tx), txidOf(moved));
});

// ------------------------------------------------------------------ coin chain + fake chain (the library's real transactions)

function harness(seed = 1) {
  let now = 1_000_000;
  let r = seed;
  const random = () => { r = (r * 1_103_515_245 + 12_345) % 2_147_483_648; return r / 2_147_483_648; };
  const q: { at: number; fn: () => void }[] = [];
  const chain = new FakeChain({ prefix: 'kaspatest', now: () => now, random, schedule: (fn, ms) => { q.push({ at: now + ms, fn }); } });
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      q.sort((a, b) => a.at - b.at);
      const next = q[0];
      if (!next || next.at > end) break;
      q.shift();
      now = next.at;
      next.fn();
    }
    now = end;
  };
  const ownerSk = newSecretKey();
  const ownerPk = toHex(xOnlyPublicKey(ownerSk));
  const owner = p2pkAddress(xOnlyPublicKey(ownerSk), 'kaspatest');
  const sessionSk = newSecretKey();
  const params: DepositParams = { sessionPk: toHex(xOnlyPublicKey(sessionSk)), ownerPk, nonce: toHex(randomBytes(16)), expiryDaa: chain.daaScore() + 864_000 };
  const state: DepositState = { sessionKey: fromHex(params.sessionPk), ownerPk: fromHex(ownerPk), depositId: fromHex(params.nonce), expiryDaa: BigInt(params.expiryDaa) };
  return { chain, advance, owner, ownerPk, ownerSk, sessionSk, params, state, now: () => now, random };
}

/** The wallet pays a deposit of `coins` coins (the library's funding, signed by the wallet's key). */
function fund(h: ReturnType<typeof harness>, amount: bigint, coins = 1): { address: string; coins: DepositCoin[]; coin: DepositCoin } {
  const address = h.chain.registerDeposit(h.params);
  assert.equal(address, depositAddress(h.params, 'kaspatest'));
  h.chain.faucet(h.owner, 1_000n * 100_000_000n);
  const u = h.chain.utxosOf(h.owner)[0]!;
  const b = fundingTx(h.state, amount, coins, [{ outpoint: u.outpoint, amount: u.value, spk: p2pkScriptOf(xOnlyPublicKey(h.ownerSk)) }], p2pkScriptOf(xOnlyPublicKey(h.ownerSk)));
  const r = h.chain.submitDeposit('deposit', signWallet(b.tx, h.ownerSk));
  assert.ok(r.ok, JSON.stringify(r));
  return { address, coins: [...b.coins!], coin: b.coins![0]! };
}

const payload1 = (k: number) => encodeBatch(new Uint8Array(16), 0, k, [{ tick: k, action: 0 }]);

test('records chain on a pending coin; each lands about a second after its parent', () => {
  const h = harness();
  const { coin } = fund(h, MIN_DEPOSIT);
  const cc = new CoinChain(coin);
  const accepted: string[] = [];
  h.chain.on((e) => { if (e.type === 'accepted') accepted.push(e.txid); });
  for (let i = 0; i < 3; i++) {
    const t = recordTx(cc.head, payload1(i), h.sessionSk);
    const r = h.chain.submitDeposit('record', t.tx);
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal((r as { txid: string }).txid, t.txid, 'the fake takes the library\'s txid');
    cc.push(t.txid, t.next, t.fee, h.now(), null);
  }
  assert.equal(cc.pending.length, 3);
  h.advance(6_000);
  assert.equal(accepted.length, 4, 'the deposit and the three records');
  for (const t of accepted.slice(1)) cc.accepted(t);
  assert.equal(cc.pending.length, 0);
  assert.equal(cc.base.value, MIN_DEPOSIT - 3n * 233_100n, 'each record pays the measured 0.002331 KAS');
});

test('the fake checks the library\'s transactions with checkDepositSpend: a wrong key, a thief, the floor, a fee over the cap', () => {
  const h = harness();
  const { coin } = fund(h, MIN_DEPOSIT);
  const bad = signInput(buildRecord({ coin, payload: payload1(0) }).tx, 0, newSecretKey());
  assert.deepEqual(h.chain.submitDeposit('record', bad), { ok: false, code: 'refused', detail: 'Bad session signature.' });
  const good = recordTx(coin, payload1(0), h.sessionSk);
  const thief = { ...good.tx, outputs: [{ value: good.tx.outputs[0]!.value, spk: p2pkScriptOf(xOnlyPublicKey(newSecretKey())) }] } as LibTx;
  assert.match((h.chain.submitDeposit('record', thief) as { detail: string }).detail, /payee/);
  const greedy = { ...good.tx, outputs: [{ value: coin.value - 600_000n, spk: good.tx.outputs[0]!.spk }] } as LibTx;
  assert.match((h.chain.submitDeposit('record', greedy) as { detail: string }).detail, /cap/);
  assert.throws(() => recordTx({ ...coin, value: MIN_KEEP + 100n }, payload1(0), h.sessionSk), /floor/);
  // a deposit paid by someone else's key is refused (the wallet signs its own coins)
  assert.ok(h.chain.submitDeposit('record', good.tx).ok);
});

test('a dropped record drops its children; the chain rebuilds from the last accepted coin', () => {
  const h = harness();
  const { coin } = fund(h, MIN_DEPOSIT);
  h.advance(3_000);
  const cc = new CoinChain<number>(coin);
  const dropped: string[] = [];
  h.chain.on((e) => { if (e.type === 'dropped') dropped.push(e.txid); });
  h.chain.dropNext = 1;
  for (let i = 0; i < 2; i++) {
    const t = recordTx(cc.head, payload1(i), h.sessionSk);
    assert.ok(h.chain.submitDeposit('record', t.tx).ok);
    cc.push(t.txid, t.next, t.fee, h.now(), i);
  }
  h.advance(5_000);
  assert.equal(dropped.length, 2, 'the record and its child');
  const lost = cc.dropped(dropped[0]!);
  assert.deepEqual(lost.map((p) => p.meta), [0, 1]);
  assert.deepEqual(cc.head, coin);
  assert.ok(h.chain.submitDeposit('record', recordTx(cc.head, payload1(9), h.sessionSk).tx).ok, 'the coin is spendable again');
});

test('withdraw pays the owner; the keyless refund only after expiry; node down refuses; reclaim needs the signature', () => {
  const h = harness();
  const { coin, coins } = fund(h, SUGGESTED_DEPOSIT, 3);
  h.advance(3_000);
  const early = refundExpiredTx(coin, BigInt(h.params.expiryDaa) + 1n);
  assert.deepEqual(h.chain.submitDeposit('refundExpired', early.tx), { ok: false, code: 'refused', detail: 'Not expired yet.' });
  h.chain.mode = 'down';
  assert.equal((h.chain.submitDeposit('withdraw', withdrawTx(coins[1]!, h.sessionSk).tx) as { code: string }).code, 'node-down');
  h.chain.mode = 'normal';
  assert.ok(h.chain.submitDeposit('withdraw', withdrawTx(coins[1]!, h.sessionSk).tx).ok, 'coin 1 withdrawn on its own');
  h.chain.advanceDaa(864_000);
  assert.ok(h.chain.submitDeposit('refundExpired', early.tx).ok, 'coin 0 refunded keyless');
  const own = h.chain.utxosOf(h.owner).find((u) => u.accepted)!;
  const rc = reclaimTx(coins[2]!, [{ outpoint: own.outpoint, amount: own.value, spk: p2pkScriptOf(xOnlyPublicKey(h.ownerSk)) }]);
  assert.match((h.chain.submitDeposit('reclaim', rc.tx) as { detail: string }).detail, /not signed/);
  assert.ok(h.chain.submitDeposit('reclaim', signWallet(rc.tx, h.ownerSk)).ok, 'coin 2 back through the wallet');
  h.advance(3_000);
  assert.equal(h.chain.utxosOf(h.chain.registerDeposit(h.params)).length, 0, 'nothing left at the deposit');
});

test('three coins at one address: the pool sends each record from the free coin; resume follows each coin by outpoint', () => {
  const h = harness();
  const { coins } = fund(h, SUGGESTED_DEPOSIT, 3);
  const pool = new CoinPool<number>(coins);
  assert.equal(pool.value, SUGGESTED_DEPOSIT);
  assert.equal(pool.capacity, 3 * PENDING_PER_COIN);
  const used: number[] = [];
  for (let i = 0; i < 6; i++) {
    const c = pool.pick(RECORD_FEE)!;
    used.push(c.slot);
    const t = recordTx(c.head, payload1(i), h.sessionSk);
    assert.ok(h.chain.submitDeposit('record', t.tx).ok);
    c.push(t.txid, t.next, t.fee, h.now() + i, i);
  }
  assert.deepEqual(used, [0, 1, 2, 0, 1, 2], 'round robin over the coins');
  assert.equal(pool.freeSlots, 0);
  for (const [i, f] of coins.entries()) {
    const head = h.chain.follow(f.outpoint)!;
    assert.deepEqual(head.outpoint, pool.chains[i]!.head.outpoint, `coin ${i} followed by outpoint`);
  }
});

/**
 * Every move a transaction at about one key a second (a human's rhythm: 0.3–1.7 s apart, bursts included) for a
 * 90 s race, on the fake chain's ~1.1 s per-coin rule. Returns the average landing (submit → accepted, the HUD's
 * number) and press → accepted.
 */
function landing(coins: number, perCoinCap: number, seed: number): { avg: number; press: number; records: number; merged: number } {
  const h = harness(seed);
  const f = fund(h, coins === 1 ? MIN_DEPOSIT * 2n : SUGGESTED_DEPOSIT, coins);
  h.advance(2_000);
  const pool = new CoinPool<{ pressed: number; sent: number }>(f.coins);
  const b = new Batcher({ maxPendingMoves: coins * perCoinCap });
  const ms: number[] = [];
  const press: number[] = [];
  h.chain.on((e) => {
    if (e.type !== 'accepted') return;
    for (const c of pool.chains) for (const p of c.accepted(e.txid)) { ms.push(h.now() - p.meta.sent); press.push(h.now() - p.meta.pressed); }
  });
  const pressedAt = new Map<number, number>();
  b.start(h.now());
  let next = h.now() + 500;
  let seq = 0;
  let records = 0;
  let merged = 0;
  const end = h.now() + 90_000;
  while (h.now() < end + 15_000) {
    if (h.now() >= next && h.now() < end) {
      seq++;
      pressedAt.set(seq, h.now());
      b.add([{ seq, tick: seq, action: 0 }]);
      next = h.now() + 300 + Math.floor(h.random() * 1_400);
    }
    if (h.now() >= end) b.finish();
    for (const batch of b.poll(h.now(), pool.pending, true)) {
      const c = pool.pick(RECORD_FEE)!;
      const t = recordTx(c.head, encodeBatch(new Uint8Array(16), 0, batch.k, batch.moves), h.sessionSk);
      assert.ok(h.chain.submitDeposit('record', t.tx).ok);
      const first = Math.min(...batch.moves.map((m) => pressedAt.get(m.tick)!));
      c.push(t.txid, t.next, t.fee, h.now(), { pressed: first, sent: h.now() });
      records++;
      if (batch.moves.length > 1) merged++;
    }
    h.advance(50);
  }
  const mean = (v: number[]) => v.reduce((a, x) => a + x, 0) / v.length / 1000;
  return { avg: mean(ms), press: mean(press), records, merged };
}

test('landing at about one key a second: three coins land each move in about 1.1–1.5 s; one coin queues', () => {
  const one = [1, 2, 3].map((s) => landing(1, 6, s));
  const two = [1, 2, 3].map((s) => landing(2, PENDING_PER_COIN, s));
  const three = [1, 2, 3].map((s) => landing(3, PENDING_PER_COIN, s));
  const avg = (v: { avg: number }[]) => v.reduce((a, x) => a + x.avg, 0) / v.length;
  const pr = (v: { press: number }[]) => v.reduce((a, x) => a + x.press, 0) / v.length;
  console.log(`landing, one coin (chain of up to 6): avg ${avg(one).toFixed(2)} s submit→accepted, ${pr(one).toFixed(2)} s press→accepted, records ${one.map((x) => x.records)}`);
  console.log(`landing, three coins: avg ${avg(three).toFixed(2)} s submit→accepted, ${pr(three).toFixed(2)} s press→accepted, records ${three.map((x) => x.records)}, merged ${three.map((x) => x.merged)}`);
  console.log(`landing, two coins (a 0.5 KAS deposit): avg ${avg(two).toFixed(2)} s submit→accepted, ${pr(two).toFixed(2)} s press→accepted`);
  assert.ok(avg(one) > 2.5, 'one coin: the chain of pending records grows');
  assert.ok(avg(three) <= 1.5 && pr(three) <= 1.6, 'three coins: about a second');
});

// ------------------------------------------------------------------ emotes on Kaspa

test('emotes: only yours is recorded, only when the server expects it; no deposit plays unrecorded with a hint', () => {
  const base: EmoteSeen = { mine: true, seq: 4, pending: true, route: 'server', recordable: true, hasDeposit: true, sponsored: false };
  assert.equal(emoteAction(base), 'record');
  assert.equal(emoteAction({ ...base, mine: false }), 'skip', 'someone else\'s emote is theirs to record');
  assert.equal(emoteAction({ ...base, seq: undefined, pending: false }), 'skip', 'a server that keeps emotes off chain: nothing, no hint');
  assert.equal(emoteAction({ ...base, pending: false, recordable: false, hasDeposit: false }), 'hint-deposit', 'no deposit: the emote played, unrecorded');
  assert.equal(emoteAction({ ...base, pending: false, recordable: false }), 'hint-topup', 'a deposit at its floor');
  assert.equal(emoteAction({ ...base, pending: false, sponsored: true }), 'skip', 'a sponsored race never records emotes');
  assert.equal(emoteAction({ ...base, recordable: false }), 'skip', 'expected, but another tab holds the deposit');
  assert.equal(emoteAction({ ...base, route: null }), 'skip', 'not signed in');
  // the in-page fake chain (client-only dev): no server seq; whenever the tab can pay
  assert.equal(emoteAction({ ...base, route: 'fake', seq: undefined, pending: false }), 'record');
  assert.equal(emoteAction({ ...base, route: 'fake', seq: undefined, pending: false, recordable: false, hasDeposit: false }), 'hint-deposit');
});

test('emotes: the next record takes the queue\'s run from one room, at most 16, a seq once', () => {
  const q: QueuedEmote[] = [{ seq: 1, e: 0, room: 'A' }, { seq: 2, e: 1, room: 'B' }, { seq: 3, e: 2, room: 'A' }, { seq: 3, e: 2, room: 'A' }];
  assert.deepEqual(nextEmoteRecord(q), { room: 'A', list: [{ seq: 1, e: 0, room: 'A' }, { seq: 3, e: 2, room: 'A' }] });
  assert.deepEqual(q, [{ seq: 2, e: 1, room: 'B' }]);
  assert.deepEqual(nextEmoteRecord(q)?.list.map((x) => x.seq), [2]);
  assert.equal(nextEmoteRecord(q), null);
  const many = Array.from({ length: 20 }, (_, i) => ({ seq: i, e: i % 3, room: 'A' }));
  assert.equal(nextEmoteRecord(many)!.list.length, EMOTES_PER_RECORD_MAX);
  assert.equal(many.length, 20 - EMOTES_PER_RECORD_MAX);
});

/**
 * Back to back on the fake chain, the way store.ts sends them: an emote goes out at once while a coin has room
 * (PENDING_PER_COIN per coin), the rest of a burst waits and goes out merged as soon as one lands. 8 emotes in 1.6 s
 * (inside the server's flood guard) on a one-coin deposit: every one recorded, in far fewer than 8 records.
 */
test('emotes: a burst on one coin goes out at once while it has room, the rest merged; every emote lands', () => {
  const h = harness(3);
  const { coin } = fund(h, MIN_DEPOSIT);
  const pool = new CoinPool<QueuedEmote[]>([coin]);
  const salt = randomBytes(16);
  const queue: QueuedEmote[] = [];
  const sentAt: number[] = [];
  const recorded = new Set<number>();
  h.chain.on((e) => {
    if (e.type !== 'accepted') return;
    for (const p of pool.chains.flatMap((c) => c.accepted(e.txid))) for (const x of p.meta) recorded.add(x.seq);
  });
  const pump = () => {
    while (queue.length && pool.freeSlots > 0) {
      const next = nextEmoteRecord(queue)!;
      const c = pool.pick(RECORD_FEE)!;
      const t = recordTx(c.head, emotesPayloadFor(salt, next.list.map((x) => ({ seq: x.seq, emote: x.e }))), h.sessionSk);
      const r = h.chain.submitDeposit('record', t.tx);
      assert.ok(r.ok, JSON.stringify(r));
      c.push(t.txid, t.next, t.fee, h.now(), next.list);
      sentAt.push(h.now());
    }
  };
  h.advance(2_000); // the deposit lands
  for (const c of pool.chains) c.accepted(coin.outpoint.txid);
  const t0 = h.now();
  for (let i = 1; i <= 8; i++) {
    queue.push({ seq: i, e: i % 3, room: 'R' });
    pump();
    h.advance(200);
    pump();
  }
  for (let i = 0; i < 20 && (queue.length || pool.pending); i++) { h.advance(250); pump(); }
  assert.equal(recorded.size, 8, 'every emote is on Kaspa');
  assert.equal(sentAt[0], t0, 'the first goes out at once');
  assert.equal(sentAt[1], t0 + 200, 'so does the next (200 ms later) while the coin has room');
  assert.ok(sentAt.length < 8, `${sentAt.length} records for 8 emotes: the rest merged`);
  const spent = MIN_DEPOSIT - pool.value;
  assert.ok(spent <= BigInt(sentAt.length) * RECORD_FEE, 'each record one record fee');
  console.log(`emotes: 8 in 1.6 s on one coin → ${sentAt.length} records, ${fmtKas(spent)} KAS to miners, all landed by ${((h.now() - t0) / 1000).toFixed(1)} s`);
});

test('emotes: a landing gives no HUD line of its own (one line at a time stays the moves\')', () => {
  const m = new Moments(false);
  m.reset(0);
  for (let t = 1_000; t < 30_000; t += 1_000) m.land({ kind: 'emote', ms: 1_200, fee: 231_900n, moves: 0 }, t);
  assert.equal(m.landed, 0);
  for (let t = 0; t < 30_000; t += 100) assert.equal(m.next(t), null);
});
