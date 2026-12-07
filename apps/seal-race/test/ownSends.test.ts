/** Your own emote and chat records on Kaspa: the notes under the lobby's hint (words, stacking, fading). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addSend, liveSends, MAX_SENDS, patchSend, SENDING_MAX_MS, SETTLED_MS, sendText } from '../src/chain/ownSends.ts';
import type { OwnSend } from '../src/chain/ownSends.ts';

const FEE = 233_100n; // what a record paid in the moments test: 0.0023 KAS

const note = (id: number, over: Partial<OwnSend> = {}): OwnSend => ({ id, kind: 'emote', n: 1, state: 'sending', at: 0, ...over });

test('a note says Sending… until Kaspa accepted the record, then the fee it paid and the landing time', () => {
  assert.deepEqual(sendText(note(1)), { text: 'Emote on Kaspa', sub: 'Sending…' });
  assert.deepEqual(sendText(note(1, { state: 'landed', fee: FEE, ms: 820 })), { text: 'Emote on Kaspa', sub: '0.0023 KAS to miners · 0.8 s' });
  assert.deepEqual(sendText(note(2, { kind: 'chat', state: 'landed', fee: FEE, ms: 1_260 })), { text: 'Message on Kaspa', sub: '0.0023 KAS to miners · 1.3 s' });
  assert.deepEqual(sendText(note(3, { n: 3, state: 'landed', fee: FEE, ms: 900 })).text, '3 emotes on Kaspa');
});

test('a refused or unbuilt record says nothing went to miners', () => {
  assert.deepEqual(sendText(note(1, { state: 'failed' })), { text: 'Emote not recorded on Kaspa', sub: 'no fee charged' });
  assert.deepEqual(sendText(note(2, { kind: 'chat', state: 'failed' })), { text: 'Message not recorded on Kaspa', sub: 'no fee charged' });
});

test('back to back: newest on top, at most MAX_SENDS', () => {
  let list: OwnSend[] = [];
  for (let i = 1; i <= MAX_SENDS + 2; i++) list = addSend(list, note(i));
  assert.equal(list.length, MAX_SENDS);
  assert.deepEqual(list.map((s) => s.id), [5, 4, 3]);
  list = patchSend(list, 4, { state: 'landed', fee: FEE, ms: 700, at: 10 });
  assert.equal(list.find((s) => s.id === 4)!.state, 'landed');
  assert.equal(patchSend(list, 99, { state: 'failed' }), list); // already gone: unchanged
});

test('a settled note leaves after SETTLED_MS; a sending one stays up to SENDING_MAX_MS', () => {
  const list = [note(1, { state: 'landed', fee: FEE, ms: 800, at: 1_000 }), note(2, { at: 1_000 })];
  assert.equal(liveSends(list, 1_000 + SETTLED_MS - 1).length, 2);
  assert.deepEqual(liveSends(list, 1_000 + SETTLED_MS).map((s) => s.id), [2]);
  assert.deepEqual(liveSends(list, 1_000 + SENDING_MAX_MS).map((s) => s.id), []);
});
