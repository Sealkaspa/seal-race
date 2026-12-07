/** The emote picker: where it works, its keys, and back to back emotes (the newest wins). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EMOTE_COIN, EMOTE_FISH, EMOTE_HEART } from '@kasseal/seal-race-net';
import { HOTKEY_COUNT, PICKER_IDLE_MS, SLOTS, clampSlot, digitSlot, emotesAllowed, hotkeyIgnored, pickerKey, slotOf } from '../src/ui/emotes/rules.ts';
import type { EmotePlace, PickerState } from '../src/ui/emotes/rules.ts';

const place = (p: Partial<EmotePlace>): EmotePlace => ({ screen: 'lobby', lobbyPhase: 'lobby', covered: false, finished: false, ...p });

test('where: the lobby, its podium, the results, and a race only after your finish', () => {
  assert.equal(emotesAllowed(place({})), true, 'lobby');
  assert.equal(emotesAllowed(place({ lobbyPhase: 'post' })), true, 'podium');
  assert.equal(emotesAllowed(place({ lobbyPhase: 'countdown' })), false, 'the race countdown in the lobby');
  assert.equal(emotesAllowed(place({ lobbyPhase: 'race' })), false, 'the launch into the race');
  assert.equal(emotesAllowed(place({ screen: 'race', lobbyPhase: 'race' })), false, 'racing (and its countdown)');
  assert.equal(emotesAllowed(place({ screen: 'race', lobbyPhase: 'race', finished: true })), true, 'after the finish line');
  assert.equal(emotesAllowed(place({ screen: 'results', lobbyPhase: 'race' })), true, 'results');
  assert.equal(emotesAllowed(place({ covered: true })), false, 'the Shop / menu over it');
  assert.equal(emotesAllowed(place({ screen: 'start' })), false, 'title screen');
});

test('in a race (not finished): ↓, H and the emote keys all pass through untouched (↓ stays Dive)', () => {
  const closed: PickerState = { open: false, sel: 1 };
  for (const code of ['ArrowDown', 'KeyH', 'Digit1', 'Digit2', 'Digit3', 'Enter', 'Space', 'ArrowLeft', 'ArrowRight', 'Escape']) {
    const r = pickerKey(closed, code, false, 1);
    assert.equal(r.used, false, code);
    assert.equal(r.play, null, code);
    assert.equal(r.state.open, false, code);
  }
  // an open picker closes at GO, and the key still is not taken
  const r = pickerKey({ open: true, sel: 2 }, 'ArrowDown', false, 1);
  assert.deepEqual([r.used, r.play, r.state.open], [false, null, false]);
});

test('picker keys: ↓ opens on the last emote, ←/→ wrap, ↓ / Enter / Space play, 1-3 shortcuts, Esc closes', () => {
  assert.deepEqual(SLOTS, [EMOTE_HEART, EMOTE_FISH, EMOTE_COIN]);
  let s: PickerState = { open: false, sel: 0 };
  // other keys while closed: not taken (A / D still turn the lobby seal)
  assert.equal(pickerKey(s, 'ArrowLeft', true, 1).used, false);
  // first open: the middle slot
  let r = pickerKey(s, 'ArrowDown', true, clampSlot(undefined));
  assert.deepEqual(r.state, { open: true, sel: 1 });
  assert.equal(r.used, true);
  assert.equal(r.play, null);
  s = r.state;
  s = pickerKey(s, 'ArrowRight', true, 1).state;
  assert.equal(s.sel, 2);
  s = pickerKey(s, 'ArrowRight', true, 1).state;
  assert.equal(s.sel, 0, 'wraps right');
  s = pickerKey(s, 'ArrowLeft', true, 1).state;
  assert.equal(s.sel, 2, 'wraps left');
  r = pickerKey(s, 'ArrowDown', true, 1);
  assert.deepEqual([r.play, r.state.open, r.used], [EMOTE_COIN, false, true]);
  for (const k of ['Enter', 'Space']) {
    const x = pickerKey({ open: true, sel: 1 }, k, true, 1);
    assert.deepEqual([x.play, x.state.open], [EMOTE_FISH, false], k);
  }
  assert.equal(pickerKey({ open: true, sel: 1 }, 'Digit1', true, 1).play, EMOTE_HEART);
  assert.equal(pickerKey({ open: true, sel: 0 }, 'Digit2', true, 1).play, EMOTE_FISH);
  assert.equal(pickerKey({ open: true, sel: 0 }, 'Numpad3', true, 1).play, EMOTE_COIN);
  r = pickerKey({ open: true, sel: 2 }, 'Escape', true, 1);
  assert.deepEqual([r.play, r.state.open, r.used], [null, false, true], 'Esc: closed, nothing played, the race menu not toggled');
  // reopen on the last one used
  assert.equal(pickerKey({ open: false, sel: 0 }, 'ArrowDown', true, slotOf(EMOTE_COIN)).state.sel, 2);
  // H: the Heart at once, open or not; with a modifier nothing (browser shortcuts)
  assert.equal(pickerKey({ open: false, sel: 1 }, 'KeyH', true, 1).play, EMOTE_HEART);
  assert.equal(pickerKey({ open: true, sel: 2 }, 'KeyH', true, 1).play, EMOTE_HEART);
  assert.equal(pickerKey({ open: false, sel: 1 }, 'KeyH', true, 1, { meta: true }).used, false);
  assert.equal(PICKER_IDLE_MS, 3000);
  assert.equal(clampSlot(7), 1);
  assert.equal(clampSlot(0), 0);
});

test('back to back: the picker plays again at once (no lock-out after a play)', () => {
  let s: PickerState = { open: false, sel: 1 };
  const played: number[] = [];
  for (const k of ['ArrowDown', 'Digit2', 'ArrowDown', 'Digit3', 'KeyH']) {
    const r = pickerKey(s, k, true, s.sel);
    s = r.state;
    if (r.play !== null) played.push(r.play);
  }
  assert.deepEqual(played, [EMOTE_FISH, EMOTE_COIN, EMOTE_HEART]);
});

test('number keys: 1-3 send that emote at once, picker closed or open, in the picker order', () => {
  assert.equal(HOTKEY_COUNT, 3);
  assert.deepEqual(['Digit1', 'Digit2', 'Digit3', 'Numpad1', 'Numpad3'].map(digitSlot), [0, 1, 2, 0, 2]);
  for (const c of ['Digit0', 'Digit4', 'Digit9', 'Numpad4', 'KeyA', 'Key1', 'F1', 'Digit10']) assert.equal(digitSlot(c), -1, c);
  for (const sel of [0, 1, 2]) {
    for (const open of [false, true]) {
      SLOTS.forEach((e, i) => {
        const r = pickerKey({ open, sel }, `Digit${i + 1}`, true, sel);
        assert.deepEqual([r.play, r.used, r.state.open], [e, true, false], `Digit${i + 1} open=${open}`);
      });
    }
  }
  // a key past the slots passes through (no emote, nothing taken)
  const r = pickerKey({ open: false, sel: 1 }, 'Digit4', true, 1);
  assert.deepEqual([r.play, r.used], [null, false]);
  // ↓ is unchanged: it opens the picker, it does not play
  const d = pickerKey({ open: false, sel: 1 }, 'ArrowDown', true, 1);
  assert.deepEqual([d.play, d.state.open], [null, true]);
});

test('number keys: never in a race before the finish, never with Cmd / Ctrl / Alt', () => {
  for (const code of ['Digit1', 'Digit2', 'Digit3', 'Numpad2']) {
    const race = pickerKey({ open: false, sel: 1 }, code, false, 1);
    assert.deepEqual([race.play, race.used], [null, false], `${code} racing`);
    for (const m of [{ ctrl: true }, { meta: true }, { alt: true }]) {
      const x = pickerKey({ open: false, sel: 1 }, code, true, 1, m);
      assert.deepEqual([x.play, x.used], [null, false], `${code} ${JSON.stringify(m)}`);
    }
  }
});

test('number keys: held (auto-repeat), typing or a dialog open: ignored; back-to-back presses allowed', () => {
  const base = { repeat: false, typing: false, dialog: false };
  assert.equal(hotkeyIgnored(base), false);
  assert.equal(hotkeyIgnored({ ...base, repeat: true }), true, 'held key: one send, not a burst');
  assert.equal(hotkeyIgnored({ ...base, typing: true }), true, 'chat / text field');
  assert.equal(hotkeyIgnored({ ...base, dialog: true }), true, 'a dialog / the wallet-switch overlay');
  // fresh presses one after another all play (no cooldown)
  let s: PickerState = { open: false, sel: 1 };
  const played: number[] = [];
  for (const k of ['Digit1', 'Digit1', 'Digit2', 'Digit3', 'Digit2']) {
    const r = pickerKey(s, k, true, s.sel);
    s = r.state;
    if (r.play !== null) played.push(r.play);
  }
  assert.deepEqual(played, [EMOTE_HEART, EMOTE_HEART, EMOTE_FISH, EMOTE_COIN, EMOTE_FISH]);
});
