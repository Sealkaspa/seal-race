/**
 * The Race on Kaspa chain library (`@kasseal/seal-race-net/chain`): the RaceDeposit binding
 * against the committed artifact and the covenant VM's address vector, the payload registry and codecs, the five
 * transaction shapes against the frozen vectors and, byte for byte, against `@kasseal/txbuilder`'s builders (txid,
 * fee, masses, sigscripts; a signature made by the Kaspa SDK verifies on our signature hash), signing, the
 * pre-relay check on tampered transactions, the wire form and the budget helpers. No network, no keys of value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  ADDRESS_VECTOR, BUDGETS, CADENCES_MS, DEPOSIT_MIN, DepositRefused, MIN_KEEP, PAYLOAD_KINDS, PAYLOAD_REGISTRY, PAYLOAD_VECTORS, RACE_DEPOSIT_PROGRAM_LEN,
  RACE_DEPOSIT_SUFFIX_HEX, RACE_DEPOSIT_TAGS, RACE_DEPOSIT_TEMPLATE_HASH, RACE_GATE, RECORD_FEE_CAP, RECORD_PAYLOAD_VECTOR, REFUND_FEE_CAP, TEST_SECRETS, TX_VECTORS,
  WITHDRAW_FEE_CAP, WORLD, buildDepositFunding, buildReclaim, buildRecord, buildRefundExpired, buildWithdraw, canRace, chatFingerprint, chatPayloadFor,
  checkDepositSpend, decodeChat, decodeDepositProgram, decodeMoves, decodePayload, decodeShopReceipt, depositAddress, depositProgram, depositScript,
  depositStateProblem, encodeCatalogue, encodeChat, encodeMoves, encodeShopReceipt, encodeTip, fromHex, fromWire, isSigned, kasText, massesOf,
  p2pkAddress, p2pkScriptOf, racesLeft, roomTag, sigScriptEntry, signInput, stateOfSigScript, toHex, toRpcTransaction, toWire, txidOf, verifyInput,
  windowFor, worldCoin, worldState, xOnlyPublicKey, type Built, type ChainTx,
  COIN_MIN, DEPOSIT_COINS_MAX, EMOTES_PER_RECORD_MAX, RECORD_FEE_EMOTE, decodeEmotes, encodeEmotes, emotesPayloadFor, FUNDING_STORAGE_BUDGET, RACE_COST_ESTIMATE, RECORD_FEE_CHAT, RECORD_FEE_ESTIMATE, RECORD_FEE_ONE_MOVE, STANDARD_TX_MASS,
  WITHDRAW_FEE_MEASURED, canRaceCoins, coinsFor, floorsOf, fundingFeeEstimate, fundingStorageOf, raceGateFor, racesLeftOf, spendableOf, splitDeposit,
} from '@kasseal/seal-race-net/chain';

const ART = new URL('../../../packages/contracts/race/v1/artifacts/', import.meta.url);
const MANIFEST = JSON.parse(readFileSync(new URL('manifest.json', ART), 'utf8')) as {
  constants: Record<string, number>; raceDeposit: { templateHash: string; bytecodeBytes: number; suffix: { hex: string; sha256: string }; entries: Record<string, string> };
};
const ARTIFACT = JSON.parse(readFileSync(new URL('race_deposit.artifact.json', ART), 'utf8')) as { contracts: { RaceDeposit: { compiled: { bytecode: number[] } } } };

const pk = (s: Uint8Array) => xOnlyPublicKey(s);
const payload = fromHex(RECORD_PAYLOAD_VECTOR);
const playerSpk = () => p2pkScriptOf(pk(TEST_SECRETS.player));
const ownUtxo = (amount = 100_000_000n, seed = 'a5') => ({ outpoint: { txid: seed.repeat(32), index: 0 }, amount, spk: playerSpk() });

function refused(rule: string, f: () => unknown): void {
  assert.throws(f, (e: unknown) => e instanceof DepositRefused && e.rule === rule, `expected refusal ${rule}`);
}

// ---------------------------------------------------------------- binding

test('chain lib: program, tags and constants are the committed RaceDeposit build', () => {
  assert.equal(RACE_DEPOSIT_SUFFIX_HEX, MANIFEST.raceDeposit.suffix.hex);
  assert.equal(createHash('sha256').update(fromHex(RACE_DEPOSIT_SUFFIX_HEX)).digest('hex'), MANIFEST.raceDeposit.suffix.sha256);
  assert.equal(RACE_DEPOSIT_TEMPLATE_HASH, MANIFEST.raceDeposit.templateHash);
  assert.deepEqual({ ...RACE_DEPOSIT_TAGS }, MANIFEST.raceDeposit.entries);
  assert.equal(RACE_DEPOSIT_PROGRAM_LEN, MANIFEST.raceDeposit.bytecodeBytes);
  assert.equal(BigInt(MANIFEST.constants.MIN_KEEP!), MIN_KEEP);
  assert.equal(BigInt(MANIFEST.constants.RECORD_FEE_CAP!), RECORD_FEE_CAP);
  assert.equal(BigInt(MANIFEST.constants.WITHDRAW_FEE_CAP!), WITHDRAW_FEE_CAP);
  assert.equal(BigInt(MANIFEST.constants.REFUND_FEE_CAP!), REFUND_FEE_CAP);
  // the artifact's placeholder state (build.py) gives its bytecode exactly
  const st = Uint8Array.from([0x20, ...new Array(32).fill(0x11), 0x20, ...new Array(32).fill(0x22), 0x10, ...new Array(16).fill(0x33), 0x08, 0x00, 0xe1, 0xf5, 0x05, 0, 0, 0, 0]);
  assert.equal(toHex(Uint8Array.from([0x6b, ...st, ...fromHex(RACE_DEPOSIT_SUFFIX_HEX)])), toHex(Uint8Array.from(ARTIFACT.contracts.RaceDeposit.compiled.bytecode)));
});

test('chain lib: the VM address vector, the address form and the state codec', () => {
  assert.equal(toHex(depositScript(ADDRESS_VECTOR.state)), ADDRESS_VECTOR.spk);
  const a = depositAddress(ADDRESS_VECTOR.state, 'testnet-10');
  assert.match(a, /^kaspatest:p/);
  assert.match(depositAddress(ADDRESS_VECTOR.state, 'mainnet'), /^kaspa:p/);
  const s = worldState();
  const back = decodeDepositProgram(depositProgram(s));
  assert.ok(back);
  assert.equal(toHex(back.sessionKey), toHex(s.sessionKey));
  assert.equal(back.expiryDaa, s.expiryDaa);
  assert.equal(decodeDepositProgram(depositProgram(s).slice(0, -1)), undefined);
  assert.match(depositStateProblem({ ...s, sessionKey: s.ownerPk }) ?? '', /must not be the owner/);
  assert.match(depositStateProblem({ ...s, depositId: new Uint8Array(15) }) ?? '', /16 bytes/);
  assert.match(depositStateProblem({ ...s, expiryDaa: 500_000_000_000n }) ?? '', /DAA/);
  assert.match(depositStateProblem({ ...s, ownerPk: new Uint8Array(32).fill(0xff) }) ?? '', /ownerPk/);
  // a different id, expiry or key moves the address
  assert.notEqual(toHex(depositScript({ ...s, depositId: new Uint8Array(16).fill(1) })), toHex(depositScript(s)));
  assert.notEqual(toHex(depositScript({ ...s, expiryDaa: s.expiryDaa + 1n })), toHex(depositScript(s)));
});

// ---------------------------------------------------------------- payloads

test('chain lib: payload vectors encode and decode', () => {
  const V = PAYLOAD_VECTORS;
  const m = V.moves.fields;
  const moves = encodeMoves({ raceId: fromHex(m.raceId), seat: m.seat, k: m.k, moves: m.moves });
  assert.equal(toHex(moves), V.moves.hex);
  assert.deepEqual(decodeMoves(moves).moves, m.moves);
  assert.equal(toHex(chatPayloadFor(fromHex(V.chatPreset.roomSalt), V.chatPreset.address, V.chatPreset.seq, V.chatPreset.line)), V.chatPreset.hex);
  const typed = chatPayloadFor(fromHex(V.chatTyped.roomSalt), V.chatTyped.address, V.chatTyped.seq, V.chatTyped.line);
  assert.equal(toHex(typed), V.chatTyped.hex);
  const c = decodeChat(typed);
  assert.equal(c.kind, 'typed');
  assert.equal(c.seq, 8);
  assert.equal(toHex(c.roomTag), toHex(roomTag(fromHex(V.chatTyped.roomSalt))));
  // the fingerprint proves the text to whoever holds the salt, and nothing to anyone else
  assert.equal(toHex(c.body), toHex(chatFingerprint(fromHex(V.chatTyped.roomSalt), V.chatTyped.address, 8, 'gg wp')));
  assert.notEqual(toHex(c.body), toHex(chatFingerprint(fromHex('00'.repeat(16)), V.chatTyped.address, 8, 'gg wp')));
  assert.notEqual(toHex(c.body), toHex(chatFingerprint(fromHex(V.chatTyped.roomSalt), V.chatTyped.address, 9, 'gg wp')));
  assert.ok(!new TextDecoder().decode(typed).includes('gg wp'), 'typed text never on chain');
  const owned = new Uint8Array(32);
  for (const i of V.shopReceipt.fields.owned) owned[i] = 1;
  const r = encodeShopReceipt({ code: V.shopReceipt.fields.code, priceKas: V.shopReceipt.fields.priceKas, newOwned: owned });
  assert.equal(toHex(r), V.shopReceipt.hex);
  assert.equal(r.length, 40);
  assert.equal(decodeShopReceipt(r).priceKas, 150);
  assert.equal(toHex(encodeCatalogue(2)), V.catalogue.hex);
  assert.equal(toHex(encodeTip(fromHex(V.tip.raceId), V.tip.toSeat)), V.tip.hex);
  // emotes: one is 15 bytes (smaller than a chat preset's 16); a merged burst 12 + 3n
  const one = emotesPayloadFor(fromHex(V.emote.roomSalt), V.emote.emotes);
  assert.equal(toHex(one), V.emote.hex);
  assert.equal(one.length, 15);
  assert.ok(one.length < fromHex(V.chatPreset.hex).length);
  assert.deepEqual(decodeEmotes(one).emotes, V.emote.emotes);
  assert.equal(toHex(decodeEmotes(one).roomTag), toHex(roomTag(fromHex(V.emote.roomSalt))));
  const merged = emotesPayloadFor(fromHex(V.emotesMerged.roomSalt), V.emotesMerged.emotes);
  assert.equal(toHex(merged), V.emotesMerged.hex);
  assert.deepEqual(decodeEmotes(merged).emotes, V.emotesMerged.emotes);
});

test('chain lib: emote records are strict', () => {
  const tag = new Uint8Array(8).fill(7);
  const ok = encodeEmotes({ roomTag: tag, emotes: [{ seq: 65_535, emote: 2 }] });
  assert.deepEqual(decodeEmotes(ok).emotes, [{ seq: 65_535, emote: 2 }]);
  assert.equal(decodePayload(ok)?.kind, 'emotes');
  // encode refuses: no emote, too many, a seq twice, an unknown emote id, a bad seq or tag
  assert.throws(() => encodeEmotes({ roomTag: tag, emotes: [] }));
  assert.throws(() => encodeEmotes({ roomTag: tag, emotes: Array.from({ length: EMOTES_PER_RECORD_MAX + 1 }, (_, i) => ({ seq: i, emote: 0 })) }));
  assert.equal(encodeEmotes({ roomTag: tag, emotes: Array.from({ length: EMOTES_PER_RECORD_MAX }, (_, i) => ({ seq: i, emote: i % 3 })) }).length, 12 + 3 * EMOTES_PER_RECORD_MAX);
  assert.throws(() => encodeEmotes({ roomTag: tag, emotes: [{ seq: 3, emote: 0 }, { seq: 3, emote: 1 }] }));
  assert.throws(() => encodeEmotes({ roomTag: tag, emotes: [{ seq: 3, emote: 3 }] }));
  assert.throws(() => encodeEmotes({ roomTag: tag, emotes: [{ seq: 70_000, emote: 0 }] }));
  assert.throws(() => encodeEmotes({ roomTag: new Uint8Array(7), emotes: [{ seq: 1, emote: 0 }] }));
  // decode refuses: a ragged length, no emote, an unknown id, a seq twice, another kind's header
  assert.equal(decodePayload(ok.slice(0, -1)), undefined);
  assert.equal(decodePayload(Uint8Array.of(...ok, 0)), undefined);
  assert.equal(decodePayload(ok.slice(0, 12)), undefined);
  const badId = ok.slice();
  badId[14] = 3;
  assert.equal(decodePayload(badId), undefined);
  assert.equal(decodePayload(Uint8Array.of(...ok, 0xff, 0xff, 0)), undefined, 'seq 65535 twice');
  const asChat = ok.slice();
  asChat[3] = 0x0b;
  assert.throws(() => decodeEmotes(asChat));
  // a merged record: two emotes after the first (seq 1, seq 2)
  assert.deepEqual(decodeEmotes(Uint8Array.of(...ok, 0x00, 0x01, 0x00, 0x00, 0x02, 0x01)).emotes.map((e) => e.seq), [65_535, 1, 2]);
});

test('chain lib: the registry and malformed payloads', () => {
  const kinds = PAYLOAD_REGISTRY.map((r) => r.kind);
  assert.deepEqual(kinds, [1, 2, 3, 4, 5, 8, 9, 10, 11, 12, 13]);
  assert.equal(new Set(kinds).size, kinds.length);
  for (const r of PAYLOAD_REGISTRY) assert.equal(PAYLOAD_KINDS[r.name], r.kind);
  assert.equal(decodePayload(payload)?.kind, 'moves');
  assert.equal(decodePayload(fromHex(PAYLOAD_VECTORS.chatTyped.hex))?.kind, 'chat');
  assert.equal(decodePayload(fromHex(PAYLOAD_VECTORS.shopReceipt.hex))?.kind, 'shopReceipt');
  assert.equal(decodePayload(Uint8Array.of(0x4b, 0x47, 0x01, 0x08)), undefined, 'truncated');
  assert.equal(decodePayload(Uint8Array.of(0x4b, 0x53, 0x01, 0x08)), undefined, 'another prefix (KS)');
  assert.equal(decodePayload(payload.slice(0, -1)), undefined, 'a moves count that does not match');
  const r = fromHex(PAYLOAD_VECTORS.shopReceipt.hex);
  r[20] = 2;
  assert.equal(decodePayload(r), undefined, 'owned flags are 0/1');
  assert.throws(() => encodeMoves({ raceId: new Uint8Array(16), seat: 0, k: 0, moves: [] }));
  assert.throws(() => encodeMoves({ raceId: new Uint8Array(16), seat: 0, k: 0, moves: new Array(78).fill({ tick: 1, action: 0 }) }));
  assert.throws(() => encodeMoves({ raceId: new Uint8Array(16), seat: 0, k: 70_000, moves: [{ tick: 1, action: 0 }] }));
  assert.throws(() => encodeChat({ roomTag: new Uint8Array(8), seq: 1, kind: 'typed', body: new Uint8Array(31) }));
  assert.equal(encodeMoves({ raceId: new Uint8Array(16), seat: 9, k: 65_535, moves: new Array(77).fill({ tick: 10_980, action: 7 }) }).length, 255);
});

// ---------------------------------------------------------------- transactions

function vectors(): Record<keyof typeof TX_VECTORS, Built> {
  const coin = worldCoin();
  return {
    record: buildRecord({ coin, payload }),
    record200: buildRecord({ coin, payload, feerate: 200n }),
    withdraw: buildWithdraw({ coin }),
    refundExpired: buildRefundExpired({ coin, virtualDaa: WORLD.expiryDaa + 10n }),
    reclaim: buildReclaim({ coin, ownerFunding: [ownUtxo()] }),
    deposit: buildDepositFunding({ state: worldState(), value: DEPOSIT_MIN, funding: [ownUtxo(200_000_000n, 'a1')], changeSpk: playerSpk() }),
    depositExact: buildDepositFunding({ state: worldState(), value: DEPOSIT_MIN, funding: [ownUtxo(52_500_000n, 'a1')], changeSpk: playerSpk() }),
  };
}

test('chain lib: every shape rebuilds its frozen vector (txid, exact fee, binding mass)', () => {
  const b = vectors();
  for (const [name, v] of Object.entries(TX_VECTORS) as [keyof typeof TX_VECTORS, (typeof TX_VECTORS)[keyof typeof TX_VECTORS]][]) {
    assert.equal(b[name].txid, v.txid, `${name} txid`);
    assert.equal(b[name].fee, v.fee, `${name} fee`);
    assert.equal(massesOf(b[name].tx).max, v.mass, `${name} mass`);
  }
  assert.equal(b.record.next?.value, WORLD.coinValue - TX_VECTORS.record.fee);
  assert.equal(b.depositExact.tx.outputs.length, 1, 'change below 0.1 KAS goes to the fee');
  assert.deepEqual(b.reclaim.toSign, [{ index: 1, by: 'wallet' }]);
  assert.equal(b.refundExpired.tx.lockTime, WORLD.expiryDaa);
  assert.equal(sigScriptEntry(b.record.tx.inputs[0]!.sigScript), 'record');
  assert.equal(sigScriptEntry(b.withdraw.tx.inputs[0]!.sigScript), 'withdraw');
  assert.equal(sigScriptEntry(b.reclaim.tx.inputs[0]!.sigScript), 'reclaim');
  assert.equal(sigScriptEntry(b.refundExpired.tx.inputs[0]!.sigScript), 'refundExpired');
  for (const k of ['record', 'withdraw', 'reclaim', 'refundExpired'] as const) {
    assert.equal(toHex(depositScript(stateOfSigScript(b[k].tx.inputs[0]!.sigScript, k)!)), toHex(depositScript(worldState())), `${k} program`);
  }
  assert.equal(BUDGETS.record, b.record.tx.inputs[0]!.budget);
});

test('chain lib: signing splices a SIGHASH_ALL signature and never moves the txid', () => {
  const r = buildRecord({ coin: worldCoin(), payload });
  assert.ok(!isSigned(r.tx));
  const s = signInput(r.tx, 0, TEST_SECRETS.session, pk(TEST_SECRETS.session));
  assert.ok(isSigned(s));
  assert.equal(txidOf(s), r.txid);
  assert.equal(s.inputs[0]!.sigScript[65], 0x01);
  assert.equal(s.inputs[0]!.sigScript.length, r.tx.inputs[0]!.sigScript.length);
  assert.ok(verifyInput(s, 0, pk(TEST_SECRETS.session)));
  assert.ok(!verifyInput(s, 0, pk(TEST_SECRETS.player)), 'not the owner key');
  assert.throws(() => signInput(r.tx, 0, TEST_SECRETS.thief, pk(TEST_SECRETS.session)), /does not match/);
  // a signature does not survive a changed payload or output
  const moved = { ...s, payload: payload.slice(0, -3) };
  assert.ok(!verifyInput(moved, 0, pk(TEST_SECRETS.session)));
  // refund has no slot
  assert.throws(() => signInput(buildRefundExpired({ coin: worldCoin(), virtualDaa: WORLD.expiryDaa + 1n }).tx, 0, TEST_SECRETS.session), /no signature slot/);
});

test('chain lib: the pre-relay check refuses every tampered transaction', () => {
  const coin = worldCoin();
  const rec = buildRecord({ coin, payload }).tx;
  const thief = p2pkScriptOf(pk(TEST_SECRETS.thief));
  const setOut = (tx: ChainTx, outputs: ChainTx['outputs']): ChainTx => ({ ...tx, outputs });
  refused('payee', () => checkDepositSpend('record', setOut(rec, [{ value: rec.outputs[0]!.value, spk: thief }]), coin));
  refused('fee', () => checkDepositSpend('record', setOut(rec, [{ value: coin.value - RECORD_FEE_CAP - 1n, spk: rec.outputs[0]!.spk }]), coin));
  refused('shape', () => checkDepositSpend('record', setOut(rec, [rec.outputs[0]!, { value: 1n, spk: thief }]), coin));
  refused('fee', () => checkDepositSpend('record', setOut(rec, [{ value: coin.value, spk: rec.outputs[0]!.spk }]), coin));
  refused('shape', () => checkDepositSpend('record', { ...rec, lockTime: 1n }, coin));
  refused('coin', () => checkDepositSpend('record', rec, { ...coin, outpoint: { txid: 'ee'.repeat(32), index: 0 } }));
  refused('coin', () => checkDepositSpend('record', rec, { ...coin, value: coin.value + 1n }));
  refused('entry', () => checkDepositSpend('withdraw', { ...rec, payload: new Uint8Array(0), outputs: [{ value: rec.outputs[0]!.value, spk: p2pkScriptOf(coin.state.ownerPk) }] }, coin));
  refused('payload', () => checkDepositSpend('withdraw', { ...buildWithdraw({ coin }).tx, payload: Uint8Array.of(1) }, coin));
  refused('shape', () => checkDepositSpend('refundExpired', { ...buildRefundExpired({ coin, virtualDaa: WORLD.expiryDaa + 1n }).tx, lockTime: WORLD.expiryDaa - 1n }, coin));
  // the floor: a coin near MIN_KEEP cannot record below it
  refused('floor', () => buildRecord({ coin: { ...coin, value: MIN_KEEP + 100_000n }, payload }));
  refused('value', () => buildDepositFunding({ state: worldState(), value: DEPOSIT_MIN - 1n, funding: [ownUtxo()], changeSpk: playerSpk() }));
  refused('authority', () => buildReclaim({ coin, ownerFunding: [{ ...ownUtxo(), spk: thief }] }));
  refused('expiry', () => buildRefundExpired({ coin, virtualDaa: WORLD.expiryDaa }));
  // sponsored: every exit pays the sponsor
  const sp = worldCoin('sponsor');
  assert.equal(toHex(buildWithdraw({ coin: sp }).tx.outputs[0]!.spk), toHex(p2pkScriptOf(pk(TEST_SECRETS.sponsor))));
});

test('chain lib: the wire form round-trips and refuses malformed input', () => {
  const s = signInput(buildRecord({ coin: worldCoin(), payload }).tx, 0, TEST_SECRETS.session);
  const w = JSON.parse(JSON.stringify(toWire(s)));
  const back = fromWire(w);
  assert.equal(txidOf(back), txidOf(s));
  assert.equal(toHex(back.inputs[0]!.sigScript), toHex(s.inputs[0]!.sigScript));
  assert.ok(JSON.stringify(w).length < 4096 - 200, 'fits the 4 KB client frame with room for the envelope');
  for (const bad of [null, {}, { ...w, i: [] }, { ...w, lt: '-1' }, { ...w, p: 'zz' }, { ...w, o: [['1', 'zz']] }, { ...w, i: [[...w.i[0].slice(0, 6)]] }, { ...w, lt: '99999999999999999999999' }]) {
    assert.throws(() => fromWire(bad), `refused ${JSON.stringify(bad)?.slice(0, 40)}`);
  }
  const rpc = toRpcTransaction(s) as { inputs: { computeBudget: number }[]; outputs: { scriptPublicKey: { version: number } }[] };
  assert.equal(rpc.inputs[0]!.computeBudget, BUDGETS.record);
  assert.equal(rpc.outputs[0]!.scriptPublicKey.version, 0);
  assert.equal((rpc as { mass?: number }).mass, 0, 'kaspad 2.1.0 refuses a submit without mass ("request deserialization error")');
});

test('chain lib: the Seal Race lane is a parameter of records only (native by default)', () => {
  const LANE = '5e'.repeat(20);
  const native = buildRecord({ coin: worldCoin(), payload });
  const laned = buildRecord({ coin: worldCoin(), payload, lane: LANE });
  assert.equal(native.tx.subnetworkId, undefined);
  assert.equal(native.txid, TX_VECTORS.record.txid, 'the default is unchanged');
  assert.equal(laned.tx.subnetworkId, LANE);
  assert.notEqual(laned.txid, native.txid, 'the lane is in the txid');
  const s = signInput(laned.tx, 0, TEST_SECRETS.session);
  assert.ok(verifyInput(s, 0, pk(TEST_SECRETS.session)));
  const moved: ChainTx = { ...s, subnetworkId: '6f'.repeat(20) };
  assert.ok(!verifyInput(moved, 0, pk(TEST_SECRETS.session)), 'the signature covers the lane');
  const w = fromWire(JSON.parse(JSON.stringify(toWire(s))));
  assert.equal(w.subnetworkId, LANE);
  assert.equal(txidOf(w), laned.txid);
  assert.throws(() => fromWire({ ...toWire(s), sn: '00'.repeat(20) }), 'native is not a lane id');
  refused('lane', () => buildRecord({ coin: worldCoin(), payload, lane: 'xyz' }));
  refused('lane', () => checkDepositSpend('withdraw', { ...buildWithdraw({ coin: worldCoin() }).tx, subnetworkId: LANE }, worldCoin()));
  refused('lane', () => checkDepositSpend('record', { ...laned.tx, gas: 1n }, worldCoin()));
});

test('chain lib: budget, gate and cadence widening', () => {
  // the gate: the floor plus one every-move race (70 records at 0.0024 KAS = 0.168 KAS): 0.288 KAS for one coin
  assert.equal(RACE_COST_ESTIMATE, 16_800_000n);
  assert.equal(RACE_GATE, 28_800_000n);
  assert.ok(canRace(28_800_000n) && !canRace(28_799_999n));
  // every move (the default) ≈ 0.168 KAS a race; 3 s windows ≈ 0.074
  assert.equal(racesLeft(50_000_000n), 2);
  assert.equal(racesLeft(50_000_000n, 3_000), 5);
  assert.equal(racesLeft(20_000_000n), 0);
  assert.deepEqual([...CADENCES_MS], [0, 1_000, 3_000, 6_000, 12_000]);
  assert.equal(windowFor(50_000_000n, 90_000, 0), 0, 'every move while the coin covers it');
  assert.equal(windowFor(50_000_000n, 90_000, 3_000), 3_000, 'never above the server rung');
  assert.equal(windowFor(50_000_000n, 90_000, 6_000), 6_000);
  assert.equal(windowFor(25_000_000n, 90_000, 0), 3_000, '0.25 KAS = 52 records: not 68 moves, not 90 one-second windows; 30 three-second ones');
  // 0.17 KAS: 20 records left; 90 s at 3 s = 30 windows, at 6 s = 15
  assert.equal(windowFor(17_000_000n, 90_000, 3_000), 6_000);
  assert.equal(windowFor(13_000_000n, 180_000, 3_000), 12_000);
  assert.equal(windowFor(MIN_KEEP, 90_000, 3_000), null);
  assert.equal(kasText(29_000_000n), '0.29');
  assert.equal(kasText(150_000_000n, 1), '1.5');
});

test('chain lib: the measured cost constants are the mass model of built transactions', () => {
  const coin = worldCoin();
  const one = buildRecord({ coin, payload: encodeMoves({ raceId: new Uint8Array(16), seat: 3, k: 5, moves: [{ tick: 100, action: 2 }] }) });
  assert.equal(one.fee, RECORD_FEE_ONE_MOVE);
  assert.equal(buildRecord({ coin, payload: chatPayloadFor(new Uint8Array(16), p2pkAddress(pk(TEST_SECRETS.player), 'testnet-10'), 3, { text: 'gg' }) }).fee, RECORD_FEE_CHAT);
  assert.equal(buildRecord({ coin, payload: emotesPayloadFor(new Uint8Array(16), [{ seq: 3, emote: 1 }]) }).fee, RECORD_FEE_EMOTE);
  assert.ok(buildRecord({ coin, payload: emotesPayloadFor(new Uint8Array(16), Array.from({ length: EMOTES_PER_RECORD_MAX }, (_, i) => ({ seq: i, emote: i % 3 }))) }).fee <= RECORD_FEE_ESTIMATE, 'a merged burst is still one budgeted record');
  assert.equal(buildWithdraw({ coin }).fee, WITHDRAW_FEE_MEASURED);
  assert.ok(RECORD_FEE_ESTIMATE >= RECORD_FEE_ONE_MOVE && RECORD_FEE_ESTIMATE >= RECORD_FEE_CHAT && RECORD_FEE_ESTIMATE - RECORD_FEE_CHAT < 10_000n, 'the estimate rounds the measured records up');
  // a one-move record near the floor costs the same (compute binds)
  assert.equal(buildRecord({ coin: { ...coin, value: MIN_KEEP + RECORD_FEE_CAP }, payload: one.tx.payload }).fee, RECORD_FEE_ONE_MOVE);
});

test('chain lib: a deposit of up to 3 coins at one address; the split follows the KIP-9 storage budget', () => {
  // KIP-9: n coins of D/n cost n^2 * 1e12 / D grams; 3 coins from 0.5 KAS would be 180,000 g (non-standard)
  assert.ok(Math.abs(Number(fundingStorageOf(50_000_000n, 3)) - 180_000) < 10);
  assert.ok(fundingStorageOf(50_000_000n, 3) > STANDARD_TX_MASS);
  assert.equal(fundingStorageOf(50_000_000n, 2), 80_000n);
  assert.ok(Math.abs(Number(fundingStorageOf(100_000_000n, 3)) - 90_000) < 10);
  assert.equal(coinsFor(DEPOSIT_MIN), 2, '0.5 KAS: two coins (80,000 g)');
  assert.equal(coinsFor(99_000_000n), 2);
  assert.equal(coinsFor(100_010_000n), 3, 'from about 1 KAS: three coins (90,000 g)');
  assert.equal(coinsFor(500_000_000n), DEPOSIT_COINS_MAX);
  assert.equal(coinsFor(28_000_000n), 1);
  for (const d of [DEPOSIT_MIN, 100_010_000n, 5_000_000_000n]) assert.ok(fundingStorageOf(d, coinsFor(d)) <= FUNDING_STORAGE_BUDGET);
  assert.deepEqual(splitDeposit(100_000_001n, 3), [33_333_335n, 33_333_333n, 33_333_333n]);
  assert.equal(fundingFeeEstimate(DEPOSIT_MIN), 8_200_000n);
  // every coin clears its floor with room to record: 0.5 KAS in two coins = 2 x 0.25 (54 records each)
  for (const d of [DEPOSIT_MIN, 100_010_000n]) for (const v of splitDeposit(d, coinsFor(d))) assert.ok(v >= COIN_MIN && v - MIN_KEEP >= 20n * RECORD_FEE_ESTIMATE, `${d}: coin ${v}`);
  // the gate and races left sum the coins above their floors
  assert.equal(raceGateFor(3), 3n * MIN_KEEP + RACE_COST_ESTIMATE);
  assert.equal(floorsOf(3), 36_000_000n);
  assert.ok(canRaceCoins(splitDeposit(DEPOSIT_MIN, 2)), '0.5 KAS in two coins races (0.26 above the floors)');
  assert.ok(canRaceCoins(splitDeposit(100_010_000n, 3)));
  assert.ok(canRaceCoins([20_000_000n, 20_000_000n, 20_000_000n]), '0.24 above the floors');
  assert.ok(!canRaceCoins([15_000_000n, 15_000_000n, 15_000_000n]), 'only 0.09 above the floors: Top up to race');
  assert.ok(!canRaceCoins([]));
  assert.equal(spendableOf([MIN_KEEP - 1n, MIN_KEEP + 5n]), 5n);
  assert.equal(racesLeftOf(splitDeposit(100_010_000n, 3)), 3, '1 KAS: 0.64 above the floors, about 3 every-move races');
  assert.equal(racesLeftOf(splitDeposit(DEPOSIT_MIN, 2)), 1);

  const state = worldState();
  const funding = [ownUtxo(1_000_000_000n)];
  const b = buildDepositFunding({ state, value: 100_010_000n, coins: 3, funding, changeSpk: playerSpk() });
  assert.equal(b.coins?.length, 3);
  assert.equal(b.tx.outputs.length, 4, 'three coins and the change');
  for (let i = 0; i < 3; i++) assert.ok(bytesEq(b.tx.outputs[i]!.spk, depositScript(state)), 'every coin at the deposit address');
  assert.equal(b.coins!.reduce((a, c) => a + c.value, 0n), 100_010_000n);
  assert.deepEqual(b.coins!.map((c) => c.outpoint.index), [0, 1, 2]);
  assert.equal(massesOf(b.tx).binding, 'storage');
  assert.ok(massesOf(b.tx).storage <= Number(STANDARD_TX_MASS));
  assert.equal(checkDepositSpend('deposit', b.tx, undefined), b.fee);
  refused('mass', () => buildDepositFunding({ state, value: DEPOSIT_MIN, coins: 3, funding, changeSpk: playerSpk() }));
  refused('coins', () => buildDepositFunding({ state, value: DEPOSIT_MIN, coins: 4, funding, changeSpk: playerSpk() }));
  refused('value', () => buildDepositFunding({ state, value: 30_000_000n, coins: 2, funding, changeSpk: playerSpk() }));
  // a funding with a P2PK between coins, or a fourth coin, is not a deposit
  refused('shape', () => checkDepositSpend('deposit', { ...b.tx, outputs: [b.tx.outputs[0]!, b.tx.outputs[3]!, b.tx.outputs[1]!] }, undefined));
  refused('shape', () => checkDepositSpend('deposit', { ...b.tx, outputs: [...b.tx.outputs.slice(0, 3), b.tx.outputs[0]!] }, undefined));

  // each coin is its own chain: a record of coin 1 passes, signed by the session key; two coins in one record do not
  const c1 = b.coins![1]!;
  const r1 = buildRecord({ coin: c1, payload });
  assert.equal(checkDepositSpend('record', r1.tx, c1), r1.fee);
  assert.equal(r1.next!.outpoint.index, 0);
  const c2 = b.coins![2]!;
  const both: ChainTx = { ...r1.tx, inputs: [r1.tx.inputs[0]!, { ...buildRecord({ coin: c2, payload }).tx.inputs[0]! }], outputs: [{ value: c1.value + c2.value - 2n * r1.fee, spk: depositScript(state) }] };
  refused('shape', () => checkDepositSpend('record', both, c1));
  // a record signature of coin 1 does not fit coin 2 (the signature covers the outpoint)
  const s1 = signInput(r1.tx, 0, TEST_SECRETS.session);
  const on2: ChainTx = { ...s1, inputs: [{ ...s1.inputs[0]!, outpoint: c2.outpoint }] };
  assert.ok(!verifyInput(on2, 0, pk(TEST_SECRETS.session)));
  // withdraw and the keyless refund per coin
  for (const c of b.coins!) {
    assert.ok(buildWithdraw({ coin: c }).tx.outputs[0]!.value > c.value - WITHDRAW_FEE_CAP);
    assert.equal(buildRefundExpired({ coin: c, virtualDaa: state.expiryDaa + 1n }).tx.inputs.length, 1);
  }
});

function bytesEq(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}
