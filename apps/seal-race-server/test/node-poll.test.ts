/**
 * The node client polls watched addresses (rusty-kaspa 2.1.0's JSON wRPC closes the socket on every `subscribe*`,
 * testnet-10): it never sends a subscribe, reports what appeared and went, and a failed poll keeps the link up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { WrpcJsonNode } from '../src/identity/chain/node.ts';
import type { UtxoChange } from '../src/identity/chain/node.ts';

const ADDR = 'kaspatest:qqmwvmgmu5uhfqemc4njqg8rrlejcahmzhns52ndd2w99ejd6806z4t9xhwfk';
const SPK = '20' + 'ab'.repeat(32) + 'ac';
const entry = (txid: string, amount: number) => ({ address: ADDR, outpoint: { transactionId: txid, index: 0 }, utxoEntry: { amount, scriptPublicKey: { version: 0, script: SPK }, blockDaaScore: 1 } });

test('node: watched addresses are polled (no subscribe), changes reported, a failed poll keeps the link', async () => {
  const methods: string[] = [];
  let entries = [entry('aa'.repeat(32), 100)];
  let failNext = false;
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    const m = JSON.parse(String(raw)) as { id: number; method: string };
    methods.push(m.method);
    if (m.method.startsWith('subscribe')) { ws.terminate(); return; } // as kaspad 2.1.0 does
    if (m.method === 'getUtxosByAddresses') {
      if (failNext) { failNext = false; ws.send(JSON.stringify({ id: m.id, error: { message: 'busy' } })); return; }
      ws.send(JSON.stringify({ id: m.id, method: m.method, params: { entries } }));
    }
  }));
  const port = (wss.address() as AddressInfo).port;
  const node = new WrpcJsonNode(`ws://127.0.0.1:${port}`, 'testnet-10', 2_000);
  const changes: UtxoChange[] = [];
  let downs = 0;
  node.onChange = (c) => changes.push(c);
  node.onStatus = (up) => { if (!up) downs++; };
  const until = async (ok: () => boolean, ms = 5_000) => {
    const t0 = Date.now();
    while (!ok()) {
      if (Date.now() - t0 > ms) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  try {
    await until(() => node.up);
    node.watch([ADDR]);
    await until(() => changes.length === 1);
    assert.equal(changes[0]!.added.length, 1);
    assert.equal(changes[0]!.added[0]!.amount, 100n);
    // the coin is spent into a new one: one poll reports both
    entries = [entry('bb'.repeat(32), 90)];
    await until(() => changes.length === 2);
    assert.deepEqual(changes[1]!.removed.map((o) => o.txid), ['aa'.repeat(32)]);
    assert.deepEqual(changes[1]!.added.map((u) => u.outpoint.txid), ['bb'.repeat(32)]);
    // a failed poll is logged, the link stays up
    failNext = true;
    await until(() => !failNext);
    await new Promise((r) => setTimeout(r, 1_200));
    assert.equal(node.up, true);
    assert.equal(downs, 0, 'the link never went down');
    assert.ok(!methods.some((m) => m.startsWith('subscribe') || m.startsWith('unsubscribe')), 'no subscribe call is ever sent');
    node.unwatch([ADDR]);
  } finally {
    node.close();
    for (const c of wss.clients) c.terminate();
    await new Promise((r) => wss.close(() => r(undefined)));
  }
});
