/** The baked sound recipes and the music composer (src/audio): finite, in range, seamless loops, deterministic. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isStereo, peak } from '../src/audio/dsp.ts';
import { INSTRUMENT_IDS, SOUND_IDS, bakeRateFor, renderSound, soundDef } from '../src/audio/sounds.ts';
import { Composer, pickSample } from '../src/audio/music.ts';
import type { NoteEv } from '../src/audio/music.ts';

const SR = 16000; // low rate keeps the test fast; the recipes scale with sr

test('every sound renders finite samples under full scale', () => {
  for (const id of [...SOUND_IDS, ...INSTRUMENT_IDS]) {
    const def = soundDef(id)!;
    assert.ok(def.variants >= 1, id);
    for (let v = 0; v < def.variants; v++) {
      const x = renderSound(id, v, bakeRateFor(id, SR));
      const chans = isStereo(x) ? [x.L, x.R] : [x];
      for (const c of chans) {
        assert.ok(c.length > 0, `${id} empty`);
        for (let i = 0; i < c.length; i += 7) assert.ok(Number.isFinite(c[i]!), `${id} v${v} NaN at ${i}`);
      }
      const p = peak(x);
      assert.ok(p > 0.05 && p <= 1, `${id} v${v} peak ${p}`);
    }
  }
});

test('loops join without a click', () => {
  for (const id of SOUND_IDS) {
    const def = soundDef(id)!;
    if (!def.loop) continue;
    const x = renderSound(id, 0, bakeRateFor(id, SR));
    for (const c of isStereo(x) ? [x.L, x.R] : [x]) {
      // the step across the seam should look like any other step in the loop
      let maxStep = 0;
      for (let i = 1; i < c.length; i++) maxStep = Math.max(maxStep, Math.abs(c[i]! - c[i - 1]!));
      const jump = Math.abs(c[c.length - 1]! - c[0]!);
      assert.ok(jump <= maxStep * 1.05 + 1e-4, `${id} seam jump ${jump} > max step ${maxStep}`);
    }
  }
});

test('renders are deterministic', () => {
  const a = renderSound('fish', 1, SR), b = renderSound('fish', 1, SR);
  assert.deepEqual(isStereo(a) ? a.L.slice(0, 500) : a.slice(0, 500), isStereo(b) ? b.L.slice(0, 500) : b.slice(0, 500));
});

test('the composer writes playable notes for every song', () => {
  for (const song of ['lobby', 'race', 'podium'] as const) {
    const c = new Composer(song, 7);
    const evs: NoteEv[] = [];
    let notes = 0;
    for (let n = 0; n < 16 * 40; n++) {
      if (song === 'race') { c.intensity = n < 200 ? 1 : 2; c.lift = n > 500; }
      const k = c.step(n, evs);
      for (let i = 0; i < k; i++) {
        const e = evs[i]!;
        notes++;
        assert.ok(e.vel > 0 && e.vel <= 1.2, `${song} vel ${e.vel}`);
        assert.ok(e.pan >= -1 && e.pan <= 1, `${song} pan ${e.pan}`);
        const { id, rate } = pickSample(e.fam, e.midi);
        assert.ok(soundDef(id), `${song}: no instrument ${id}`);
        assert.ok(rate > 0.66 && rate < 1.5, `${song}: ${e.fam} ${e.midi} rate ${rate}`);
      }
    }
    assert.ok(notes > (song === 'podium' ? 10 : 300), `${song}: ${notes} notes`);
  }
});

test('the DAG ticks stay in the high register', () => {
  const c = new Composer('race', 1);
  for (let i = 0; i < 40; i++) {
    const m = c.dagPitch(i * 4, i, i % 2 === 0);
    assert.ok(m >= 81 && m <= 101, `dag ${m}`);
  }
});
