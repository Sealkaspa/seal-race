/** Lobby chat UI state (net/chatState.ts): lines, unread badge, mutes, emotes, refusals and keys. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChatLine } from '@kasseal/seal-race-net';
import {
  addLine, addRefusal, CHAT_KEEP, chatKey, countsUnread, emoteOf, EMOTE_MS, initialChat, resetChat, setHistory, setOpen, toggleMute, visibleLines,
} from '../src/net/chatState.ts';

let n = 0;
const line = (from: string, text: string, extra: Partial<ChatLine> = {}): ChatLine => ({ id: ++n, from, name: from.toUpperCase(), text, ...extra });

test('lines are kept to the last 50; history replaces them and clears the badge', () => {
  let s = initialChat();
  for (let i = 0; i < CHAT_KEEP + 7; i++) s = addLine(s, line('b', `l${i}`), 'me', false, 0);
  assert.equal(s.lines.length, CHAT_KEEP);
  assert.equal(s.lines[0]!.text, 'l7');
  assert.equal(s.unread, CHAT_KEEP + 7);
  s = setHistory(s, [line('a', 'old')]);
  assert.deepEqual(s.lines.map((l) => l.text), ['old']);
  assert.equal(s.unread, 0);
});

test('unread: others\' lines while closed or racing; never your own, system lines or muted players', () => {
  let s = initialChat();
  s = addLine(s, line('b', 'hi'), 'me', false, 0);
  s = addLine(s, line('me', 'mine'), 'me', false, 0);
  s = addLine(s, line('', '', { sys: 'joined', name: 'Cee' }), 'me', false, 0);
  s = addLine(s, line('b', '', { q: 1 }), 'me', false, 0);
  assert.equal(s.unread, 2);
  s = addLine(s, line('b', 'seen'), 'me', true, 0);
  assert.equal(s.unread, 2, 'the panel is open on screen: seen');
  s = toggleMute(s, 'b');
  s = addLine(s, line('b', 'muted now'), 'me', false, 0);
  assert.equal(s.unread, 2);
  s = setOpen(s, true);
  assert.equal(s.unread, 0);
  assert.equal(s.open, true);
  assert.equal(countsUnread(line('', '', { sys: 'left' }), 'me', []), false);
});

test('mute hides a player\'s lines and emotes (system lines stay); unmute brings them back', () => {
  let s = initialChat();
  s = addLine(s, line('b', 'one'), 'me', true, 0);
  s = addLine(s, line('', '', { sys: 'joined', name: 'B' }), 'me', true, 0);
  s = addLine(s, line('c', 'two'), 'me', true, 0);
  s = addLine(s, line('b', '', { e: 2 }), 'me', true, 100);
  assert.equal(emoteOf(s, 'b', 200), 2);
  s = toggleMute(s, 'b');
  assert.deepEqual(visibleLines(s.lines, s.muted).map((l) => l.text || l.sys), ['joined', 'two']);
  assert.equal(emoteOf(s, 'b', 200), null);
  s = addLine(s, line('b', '', { e: 1 }), 'me', true, 300);
  assert.equal(emoteOf(s, 'b', 400), null, 'a muted player\'s emote never pops');
  s = toggleMute(s, 'b');
  assert.equal(visibleLines(s.lines, s.muted).length, 5);
});

test('emotes pop for a while, then go', () => {
  let s = initialChat();
  s = addLine(s, line('b', '', { e: 0 }), 'me', true, 1_000);
  assert.equal(emoteOf(s, 'b', 1_000 + EMOTE_MS - 1), 0);
  assert.equal(emoteOf(s, 'b', 1_000 + EMOTE_MS), null);
  assert.equal(emoteOf(s, 'c', 1_000), null);
});

test('refusals: one "not sent" note per reason; a line refused for speed comes back as the draft', () => {
  let s = initialChat();
  s = addRefusal(s, 'link', 'go to x.com');
  s = addRefusal(s, 'link', 'go to y.com');
  assert.equal(s.lines.filter((l) => l.refused === 'link').length, 1);
  assert.equal(s.draft, null, 'a link is not handed back');
  s = addRefusal(s, 'rate', 'hello again');
  assert.equal(s.draft?.text, 'hello again');
  assert.ok(s.lines.every((l) => l.id < 0 || !l.refused), 'local notes have negative ids (never clash with server ids)');
  assert.ok(s.lines.every((l) => !l.text), 'a refused line never shows its text (a seed phrase stays hidden)');
});

test('leaving the room drops the lines but keeps mutes and the open state', () => {
  let s = setOpen(toggleMute(initialChat(), 'x'), true);
  s = addLine(s, line('b', 'hi'), 'me', false, 0);
  s = { ...s, mode: 'typed', host: true, priv: true };
  s = resetChat(s);
  assert.deepEqual(s.lines, []);
  assert.deepEqual(s.muted, ['x']);
  assert.equal(s.open, true);
  assert.equal(s.mode, null);
  assert.equal(s.unread, 0);
});

test('keys: T and / open the chat when not typing; Enter sends and Esc leaves inside the box; nothing when chat is off', () => {
  assert.equal(chatKey('KeyT', false, false, 'typed'), 'focus');
  assert.equal(chatKey('Slash', false, false, 'quick'), 'focus');
  assert.equal(chatKey('KeyT', false, true, 'typed'), null, 'typing in another field (the name box)');
  assert.equal(chatKey('KeyA', false, false, 'typed'), null, 'A/D stay the lobby\'s');
  assert.equal(chatKey('Enter', false, false, 'typed'), null, 'Enter stays Quick Race / Ready / Start now');
  assert.equal(chatKey('Escape', false, false, 'typed'), null, 'Esc stays settings');
  assert.equal(chatKey('Enter', true, true, 'typed'), 'send');
  assert.equal(chatKey('NumpadEnter', true, true, 'typed'), 'send');
  assert.equal(chatKey('Escape', true, true, 'typed'), 'blur');
  assert.equal(chatKey('KeyT', true, true, 'typed'), null, 'T is just a letter in the box');
  assert.equal(chatKey('KeyT', false, false, 'off'), null);
  assert.equal(chatKey('KeyT', false, false, null), null);
});
