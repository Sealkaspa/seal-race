/**
 * The audio engine: one AudioContext (made on the first key press or click),
 * baked buffers, a fixed voice pool, buses, ducking, the world filter
 * (underwater) and the tunnel room, positional one-shots and the music
 * sequencer.
 *
 * Graph:
 *   voices -> [sfx | amb] -> world (low-pass, underwater) ---\
 *                       \-> room send -> convolver (delay on LOW) -+-> master -> limiter -> out
 *   voices -> ui ------------------------------------------------/
 *   notes  -> song gain -> music -> duck -> music low-pass ------/
 *
 * Cost rules: nothing allocates per frame. One-shots reuse a pool of
 * gain + stereo-panner chains (only the one-use source node is new, as the
 * spec requires). Loops start their source when they become audible and stop
 * it after 3 s of silence. Param changes are only sent when a value moves.
 * LOW tier: lower bake rate, fewer voices, a delay instead of the convolver,
 * lighter music.
 */
import { profile } from '../render/look/quality';
import { INSTRUMENT_IDS, SOUND_IDS, soundDef } from './sounds.ts';
import type { Bus, SoundDef } from './sounds.ts';
import { BAKE_RATE, BAKE_RATE_LOW, BUS_LEVEL, DUCK, FAMILY_GAIN, MUSIC_VOICES, SONG_GAIN, SPATIAL, VOICES } from './mix.ts';
import { Composer, pickSample } from './music.ts';
import type { NoteEv, SongId } from './music.ts';
import type { BakeJob, BakeReply } from './bakeWorker.ts';
import { bakeRateFor, renderSound } from './sounds.ts';
import { caveImpulse } from './impulse.ts';
import { isStereo } from './dsp.ts';
import { useAudioPrefs } from './settings';
import { useUi } from '../store';

interface Chain {
  gain: GainNode;
  pan: StereoPannerNode;
  src: AudioBufferSourceNode | null;
  endAt: number;
  startAt: number;
  id: string;
  prio: number;
}

export interface PlayOpts {
  /** Linear gain on top of the sound's own. */
  gain?: number;
  /** Playback rate on top of the variation. */
  rate?: number;
  /** -1..1 */
  pan?: number;
  /** Context time to start (default now). */
  at?: number;
  /** Force a variant. */
  variant?: number;
  /** Skip the random pitch/gain variation. */
  exact?: boolean;
}

/** World position + closing speed for positional sounds. */
export interface Where { x: number; y: number; z: number; closing?: number }

/** Sounds the lobby needs first; then the race; then the rest. */
const FIRST: readonly string[] = [
  'ui-hover', 'ui-click', 'ui-toggle', 'ui-ready', 'ui-unready', 'ui-start', 'ui-join',
  'm-pluck-60', 'm-pluck-72', 'm-bell-72', 'm-bell-84', 'm-bass-36', 'm-bass-48', 'm-pad-60', 'm-shaker',
];
const SECOND: readonly string[] = [
  'beep', 'go', 'slide', 'swish', 'boost-start', 'boost-loop', 'boost-end', 'thud', 'squeak', 'fish', 'teal-fish', 'coin', 'storm-start', 'storm-charge', 'dag',
  'm-kick', 'm-clap', 'm-hat', 'm-brass-60', 'm-brass-72', 'm-bell-96', 'wind-light', 'wind-deep', 'crowd',
];

class Engine {
  ctx: AudioContext | null = null;
  low = false;
  private master!: GainNode;
  private limiter!: DynamicsCompressorNode;
  private bus = {} as Record<Bus, GainNode>;
  private world!: BiquadFilterNode;
  private musicDuck!: GainNode;
  private musicLp!: BiquadFilterNode;
  private roomSend!: GainNode;
  private roomIn!: AudioNode;
  private conv: ConvolverNode | null = null;
  private roomOn = false;
  private roomZeroSince = 0;
  private buffers = new Map<string, AudioBuffer[]>();
  private pool: Chain[] = [];
  private lastPlay = new Map<string, number>();
  private remoteLast = new Map<string, number>();
  private rr = new Map<string, number>();
  private worker: Worker | null = null;
  private pending = new Set<string>();
  bakeMs = 0;
  bakeWall = 0;
  private bakeT0 = 0;
  private listener = new Float64Array(9);
  private worldCut = 20000;
  private roomAmt = 0;
  private prefsUnsub: (() => void) | null = null;
  music: MusicPlayer | null = null;
  private oldMusic: MusicPlayer[] = [];
  private dagComposer = new Composer('race', 3);

  /** Create (first gesture) or resume the context. */
  unlock(): void {
    if (!this.ctx) {
      const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) return;
      // 'interactive' keeps latency low for feedback sounds
      this.ctx = new AC({ latencyHint: 'interactive' });
      this.low = profile().tier === 'low';
      this.build();
      this.bake();
    }
    if (this.ctx.state === 'suspended' && !useAudioPrefs.getState().muted) void this.ctx.resume();
  }

  running(): boolean {
    return !!this.ctx && this.ctx.state === 'running' && !useAudioPrefs.getState().muted;
  }

  now(): number { return this.ctx?.currentTime ?? 0; }

  private build(): void {
    const c = this.ctx!;
    this.master = c.createGain();
    // one light limiter: catches stacked peaks, leaves normal play alone
    this.limiter = c.createDynamicsCompressor();
    this.limiter.threshold.value = -4;
    this.limiter.knee.value = 4;
    this.limiter.ratio.value = 14;
    this.limiter.attack.value = 0.003;
    this.limiter.release.value = 0.18;
    this.master.connect(this.limiter).connect(c.destination);

    for (const b of ['sfx', 'amb', 'ui', 'music'] as Bus[]) this.bus[b] = c.createGain();
    this.world = c.createBiquadFilter();
    this.world.type = 'lowpass';
    this.world.frequency.value = 20000;
    this.world.Q.value = 0.5;
    this.bus.sfx.connect(this.world);
    this.bus.amb.connect(this.world);
    this.world.connect(this.master);
    this.bus.ui.connect(this.master);
    this.musicDuck = c.createGain();
    this.musicLp = c.createBiquadFilter();
    this.musicLp.type = 'lowpass';
    this.musicLp.frequency.value = 20000;
    this.bus.music.connect(this.musicDuck).connect(this.musicLp).connect(this.master);

    // the tunnel / cavern room, fed by a send that is connected only while used
    this.roomSend = c.createGain();
    this.roomSend.gain.value = 0;
    if (this.low) {
      const d = c.createDelay(1);
      d.delayTime.value = 0.21;
      const fb = c.createGain(); fb.gain.value = 0.32;
      const dark = c.createBiquadFilter(); dark.type = 'lowpass'; dark.frequency.value = 1500;
      d.connect(dark).connect(fb).connect(d);
      dark.connect(this.world);
      this.roomIn = d;
    } else {
      // the impulse response is built in the bake worker (at the context rate) and set when it arrives
      const conv = c.createConvolver();
      conv.normalize = true;
      this.conv = conv;
      const wet = c.createGain(); wet.gain.value = 0.55;
      conv.connect(wet).connect(this.world);
      this.roomIn = conv;
    }
    this.roomSend.connect(this.roomIn);

    // voice pool
    const n = this.low ? VOICES.low : VOICES.normal;
    for (let i = 0; i < n; i++) {
      const gain = c.createGain();
      const pan = c.createStereoPanner();
      gain.connect(pan);
      this.pool.push({ gain, pan, src: null, endAt: 0, startAt: 0, id: '', prio: 0 });
    }

    this.applyPrefs();
    this.prefsUnsub = useAudioPrefs.subscribe(() => this.applyPrefs());
  }

  private applyPrefs(): void {
    const c = this.ctx;
    if (!c) return;
    const p = useAudioPrefs.getState();
    const t = c.currentTime;
    const m = p.muted ? 0 : p.master * p.master; // squared: the slider feels even
    this.master.gain.setTargetAtTime(m * 0.9, t, 0.03);
    const sfx = p.sfx * p.sfx, mus = p.music * p.music;
    this.bus.sfx.gain.setTargetAtTime(BUS_LEVEL.sfx * sfx, t, 0.03);
    this.bus.amb.gain.setTargetAtTime(BUS_LEVEL.amb * sfx, t, 0.03);
    this.bus.ui.gain.setTargetAtTime(BUS_LEVEL.ui * Math.max(sfx, 0.25 * (sfx > 0 ? 1 : 0)), t, 0.03);
    this.bus.music.gain.setTargetAtTime(BUS_LEVEL.music * mus, t, 0.03);
    // muted: fade, then suspend the context (no audio thread work at all)
    if (p.muted) setTimeout(() => { if (useAudioPrefs.getState().muted && c.state === 'running') void c.suspend(); }, 200);
    else if (c.state === 'suspended' && navigator.userActivation?.hasBeenActive !== false) void c.resume();
  }

  /* ---------------- baking ---------------- */

  private bake(): void {
    const sr = this.low ? BAKE_RATE_LOW : BAKE_RATE;
    const all = [...SOUND_IDS, ...INSTRUMENT_IDS] as string[];
    const order = [...FIRST, ...SECOND, ...all.filter((id) => !FIRST.includes(id) && !SECOND.includes(id))]
      .filter((id) => this.low ? (soundDef(id)?.low ?? true) : true);
    for (const id of order) this.pending.add(id);
    this.bakeT0 = performance.now();
    try {
      this.worker = new Worker(new URL('./bakeWorker.ts', import.meta.url), { type: 'module', name: 'audio-bake' });
      this.worker.onmessage = (e: MessageEvent<BakeReply>) => this.onBaked(e.data);
      this.worker.onerror = () => { this.worker?.terminate(); this.worker = null; this.bakeOnMain([...this.pending].filter((id) => id !== 'ir-cave'), sr); };
      // small batches so the lobby sounds arrive first
      const job = (ids: string[]): BakeJob => ({ ids, sr });
      this.worker.postMessage(job(order.slice(0, FIRST.length)));
      if (this.conv) { this.pending.add('ir-cave'); this.worker.postMessage({ ids: ['ir-cave'], sr: this.ctx!.sampleRate } satisfies BakeJob); }
      this.worker.postMessage(job(order.slice(FIRST.length)));
    } catch {
      this.worker = null;
      this.bakeOnMain(order, sr);
    }
    if (!this.worker && this.conv) {
      // no worker: build the room on the main thread, once, a little later
      setTimeout(() => { const ir = caveImpulse(this.ctx!.sampleRate); this.onBaked({ id: 'ir-cave', sr: this.ctx!.sampleRate, chans: [[ir.L, ir.R]], ms: 0 }); }, 500);
    }
  }

  /** Fallback when workers are unavailable: one sound per idle slice. */
  private bakeOnMain(ids: string[], sr: number): void {
    const next = () => {
      const id = ids.shift();
      if (!id) return;
      if (this.pending.has(id)) {
        const t0 = performance.now();
        const def = soundDef(id)!;
        const rate = bakeRateFor(id, sr);
        const chans: Float32Array[][] = [];
        for (let v = 0; v < def.variants; v++) { const x = renderSound(id, v, rate); chans.push(isStereo(x) ? [x.L, x.R] : [x]); }
        this.onBaked({ id, sr: rate, chans, ms: performance.now() - t0 });
      }
      setTimeout(next, useUi.getState().screen === 'race' ? 120 : 16);
    };
    next();
  }

  private onBaked(r: BakeReply): void {
    const c = this.ctx;
    this.pending.delete(r.id);
    if (!c || r.error || r.chans.length === 0) return;
    this.bakeMs += r.ms;
    const list: AudioBuffer[] = [];
    for (const chans of r.chans) {
      const b = c.createBuffer(chans.length, chans[0]!.length, r.sr);
      chans.forEach((a, i) => b.copyToChannel(a as Float32Array<ArrayBuffer>, i));
      list.push(b);
    }
    if (r.id === 'ir-cave') { if (this.conv) this.conv.buffer = list[0]!; }
    else this.buffers.set(r.id, list);
    if (this.pending.size === 0) { this.bakeWall = performance.now() - this.bakeT0; this.worker?.terminate(); this.worker = null; }
  }

  has(id: string): boolean { return this.buffers.has(id); }
  buffersOf(id: string): AudioBuffer[] | undefined { return this.buffers.get(id); }
  bakedCount(): number { return this.buffers.size; }
  bakedBytes(): number {
    let n = 0;
    for (const l of this.buffers.values()) for (const b of l) n += b.length * b.numberOfChannels * 4;
    return n;
  }

  /* ---------------- one-shots ---------------- */

  private pickChain(prio: number, now: number): Chain | null {
    let free: Chain | null = null, victim: Chain | null = null;
    for (const ch of this.pool) {
      if (ch.endAt <= now) { free = ch; break; }
      if (ch.prio <= prio && (!victim || ch.prio < victim.prio || (ch.prio === victim.prio && ch.startAt < victim.startAt))) victim = ch;
    }
    const ch = free ?? victim;
    if (!ch) return null;
    if (ch.src) { try { ch.src.stop(); } catch { /* not started */ } ch.src.disconnect(); ch.src = null; }
    return ch;
  }

  /**
   * Play a sound. Returns false when it was skipped (not baked yet, muted,
   * too soon after the last one, or no voice free for its priority).
   */
  play(id: string, o: PlayOpts = {}, bus?: Bus): boolean {
    const c = this.ctx;
    if (!c || !this.running()) return false;
    const list = this.buffers.get(id);
    const def = soundDef(id) as SoundDef | undefined;
    if (!list || !def) return false;
    const now = c.currentTime;
    const at = o.at ?? now;
    if (def.minGap && at - (this.lastPlay.get(id) ?? -9) < def.minGap) return false;
    if (def.maxInst) {
      let live = 0;
      for (const ch of this.pool) if (ch.id === id && ch.endAt > now) live++;
      if (live >= def.maxInst) {
        // steal the oldest instance of the same sound
        let old: Chain | null = null;
        for (const ch of this.pool) if (ch.id === id && ch.endAt > now && (!old || ch.startAt < old.startAt)) old = ch;
        if (old) old.endAt = 0;
      }
    }
    const ch = this.pickChain(def.priority ?? 1, now);
    if (!ch) return false;
    this.lastPlay.set(id, at);
    // round-robin through the variants, skipping the last one played
    let v = o.variant ?? 0;
    if (o.variant === undefined && list.length > 1) {
      const last = this.rr.get(id) ?? -1;
      v = Math.floor(Math.random() * (list.length - 1));
      if (v >= last) v++;
      this.rr.set(id, v);
    }
    const buf = list[Math.min(v, list.length - 1)]!;
    const src = c.createBufferSource();
    src.buffer = buf;
    let rate = o.rate ?? 1;
    let g = def.gain * (o.gain ?? 1);
    if (!o.exact) {
      if (def.pitchVar) rate *= 1 + (Math.random() * 2 - 1) * def.pitchVar;
      if (def.gainVar) g *= Math.pow(10, ((Math.random() * 2 - 1) * def.gainVar) / 20);
    }
    src.playbackRate.value = rate;
    ch.gain.gain.cancelScheduledValues(0);
    ch.gain.gain.setValueAtTime(g, at);
    ch.pan.pan.value = Math.max(-1, Math.min(1, o.pan ?? 0));
    ch.pan.disconnect();
    ch.pan.connect(this.bus[bus ?? def.bus]);
    src.connect(ch.gain);
    src.start(at);
    ch.src = src;
    ch.id = id;
    ch.prio = def.priority ?? 1;
    ch.startAt = at;
    ch.endAt = at + buf.duration / rate + 0.02;
    return true;
  }

  /** Set the listener: position, right and forward unit vectors (world). */
  setListener(px: number, py: number, pz: number, rx: number, ry: number, rz: number, fx: number, fy: number, fz: number): void {
    const l = this.listener;
    l[0] = px; l[1] = py; l[2] = pz; l[3] = rx; l[4] = ry; l[5] = rz; l[6] = fx; l[7] = fy; l[8] = fz;
  }

  /**
   * Positional one-shot (other seals): inverse-distance gain, equal-power
   * pan from the listener's right axis, a cartoon Doppler from the closing
   * speed. Equal-power stereo panning instead of HRTF: HRTF runs convolvers
   * per source, far too costly for 10 seals.
   */
  playAt(id: string, w: Where, o: PlayOpts = {}): boolean {
    // other seals' copies of one sound are spaced out (9 rivals boosting must not machine-gun)
    const now = this.now();
    if (now - (this.remoteLast.get(id) ?? -9) < 0.15) return false;
    const l = this.listener;
    const dx = w.x - l[0]!, dy = w.y - l[1]!, dz = w.z - l[2]!;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > SPATIAL.max) return false;
    const att = SPATIAL.ref / (SPATIAL.ref + SPATIAL.rolloff * Math.max(0, d - SPATIAL.ref));
    const fade = d > SPATIAL.max * 0.7 ? (SPATIAL.max - d) / (SPATIAL.max * 0.3) : 1;
    const side = (dx * l[3]! + dy * l[4]! + dz * l[5]!) / Math.max(1, d);
    const dop = w.closing ? Math.max(-SPATIAL.dopplerMax, Math.min(SPATIAL.dopplerMax, (w.closing * SPATIAL.dopplerScale) / 343)) : 0;
    const ok = this.play(id, { ...o, gain: (o.gain ?? 1) * att * fade, pan: side * 0.85, rate: (o.rate ?? 1) * (1 + dop) });
    if (ok) this.remoteLast.set(id, now);
    return ok;
  }

  /* ---------------- mix moves ---------------- */

  /** Dip the music (finish, the GO horn...). */
  duck(kind: 'big' | 'small', hold = 0.4): void {
    const c = this.ctx;
    if (!c) return;
    const p = this.musicDuck.gain, t = c.currentTime;
    const level = DUCK[kind];
    if (typeof p.cancelAndHoldAtTime === 'function') p.cancelAndHoldAtTime(t);
    else { p.cancelScheduledValues(t); p.setValueAtTime(p.value, t); }
    p.setTargetAtTime(level, t, DUCK.attack / 3);
    p.setTargetAtTime(1, t + hold, DUCK.release / 3);
  }

  /**
   * The world around the listener: `underwater` 0..1 low-passes the world
   * (and the music a little); `room` 0..1 is the tunnel / cavern send.
   */
  setWorld(underwater: number, room: number): void {
    const c = this.ctx;
    if (!c) return;
    const t = c.currentTime;
    const cut = 20000 * Math.pow(550 / 20000, Math.max(0, Math.min(1, underwater)));
    if (Math.abs(cut - this.worldCut) / this.worldCut > 0.03) {
      this.worldCut = cut;
      this.world.frequency.setTargetAtTime(cut, t, 0.08);
      this.musicLp.frequency.setTargetAtTime(Math.max(1800, cut * 1.5), t, 0.1);
    }
    const r = Math.max(0, Math.min(1, room));
    if (Math.abs(r - this.roomAmt) > 0.02) {
      this.roomAmt = r;
      this.roomSend.gain.setTargetAtTime(r * 0.9, t, 0.25);
    }
    // connect the sends only while the room is in use; the convolver idles otherwise
    if (r > 0.01) {
      this.roomZeroSince = 0;
      if (!this.roomOn) { this.bus.sfx.connect(this.roomSend); this.bus.amb.connect(this.roomSend); this.roomOn = true; }
    } else if (this.roomOn) {
      if (!this.roomZeroSince) this.roomZeroSince = t;
      else if (t - this.roomZeroSince > 3) {
        this.bus.sfx.disconnect(this.roomSend); this.bus.amb.disconnect(this.roomSend);
        this.roomOn = false; this.roomZeroSince = 0;
      }
    }
  }

  /* ---------------- loops ---------------- */

  loop(id: string, opts: { filter?: BiquadFilterType; bus?: Bus } = {}): Loop {
    return new Loop(this, id, opts.bus, opts.filter);
  }

  /** Internal: hand a loop its bus and buffer. */
  loopParts(id: string, bus?: Bus): { buf: AudioBuffer; dest: AudioNode } | null {
    const list = this.buffers.get(id);
    const def = soundDef(id);
    if (!this.ctx || !list || !def) return null;
    return { buf: list[0]!, dest: this.bus[bus ?? def.bus] };
  }

  /* ---------------- music ---------------- */

  playSong(song: SongId, fadeIn = 0.6): void {
    if (!this.ctx) return;
    if (this.music?.song === song && !this.music.stopping) return;
    this.stopSong(0.8);
    this.music = new MusicPlayer(this, song, this.bus.music, this.low, fadeIn);
  }

  stopSong(fade = 0.8): void {
    if (!this.music) return;
    const m = this.music;
    this.music = null;
    m.stop(fade);
    this.oldMusic.push(m);
    setTimeout(() => { this.oldMusic = this.oldMusic.filter((x) => x !== m); }, fade * 1000 + 3000);
  }

  /** One glassy block-confirmed tick for the DAG trail: the i-th block of the current boost. */
  dagTick(i: number, gold: boolean, gain = 1, pan = 0, at?: number): void {
    const comp = this.music?.composer.song === 'race' ? this.music.composer : this.dagComposer;
    const n = this.music ? this.music.stepNow() : 0;
    const m = comp.dagPitch(n, i, gold);
    const root = soundDef('dag')?.root ?? 84;
    const o: PlayOpts = { rate: Math.pow(2, (m - root) / 12), gain: gain * (0.75 + Math.random() * 0.35), pan, exact: true };
    if (at !== undefined) o.at = at;
    this.play('dag', o);
  }

  /** Live numbers for tests and tuning. */
  stats(): Record<string, number | string | boolean> {
    const now = this.now();
    let voices = 0;
    for (const ch of this.pool) if (ch.endAt > now) voices++;
    return {
      state: this.ctx?.state ?? 'none', low: this.low, sampleRate: this.ctx?.sampleRate ?? 0,
      voices, pool: this.pool.length, musicVoices: this.music?.liveVoices() ?? 0,
      baked: this.buffers.size, pending: this.pending.size, bakeMs: Math.round(this.bakeMs), bakeWallMs: Math.round(this.bakeWall),
      bufferMB: +(this.bakedBytes() / 1048576).toFixed(2), reductionDb: +(this.limiter?.reduction ?? 0).toFixed(2),
      song: this.music?.song ?? '', room: this.roomOn, worldCut: Math.round(this.worldCut),
      baseLatency: this.ctx?.baseLatency ?? 0,
    };
  }

  dispose(): void { this.prefsUnsub?.(); }
}

/**
 * A looping bed (slide hiss, boost sustain, wind, crowd...). Its source is
 * created when it becomes audible and stopped after 3 s of silence.
 */
export class Loop {
  private src: AudioBufferSourceNode | null = null;
  private g: GainNode | null = null;
  private f: BiquadFilterNode | null = null;
  private level = 0;
  private rate = 1;
  private cut = 0;
  private zeroSince = 0;
  private readonly eng: Engine;
  readonly id: string;
  private readonly bus: Bus | undefined;
  private readonly ftype: BiquadFilterType | undefined;

  constructor(eng: Engine, id: string, bus?: Bus, ftype?: BiquadFilterType) {
    this.eng = eng; this.id = id; this.bus = bus; this.ftype = ftype;
  }

  /** level 0..1 (x the sound's gain), playback rate, filter cutoff (Hz, if the loop has a filter). */
  set(level: number, rate = 1, cutoff = 0, tc = 0.08): void {
    const c = this.eng.ctx;
    if (!c) return;
    const t = c.currentTime;
    if (level > 0.002 && !this.src) {
      if (!this.eng.running()) return;
      const parts = this.eng.loopParts(this.id, this.bus);
      if (!parts) return;
      if (!this.g) {
        this.g = c.createGain();
        this.g.gain.value = 0;
        if (this.ftype) { this.f = c.createBiquadFilter(); this.f.type = this.ftype; this.f.frequency.value = cutoff || 20000; this.g.connect(this.f).connect(parts.dest); }
        else this.g.connect(parts.dest);
      }
      const src = c.createBufferSource();
      src.buffer = parts.buf;
      src.loop = true;
      src.playbackRate.value = rate;
      src.connect(this.g);
      src.start(t, Math.random() * parts.buf.duration);
      this.src = src;
      this.level = 0;
      this.rate = rate;
    }
    if (!this.src || !this.g) return;
    const def = soundDef(this.id);
    const target = level * (def?.gain ?? 1);
    if (Math.abs(target - this.level) > 0.003 || (target === 0 && this.level !== 0)) {
      this.level = target;
      this.g.gain.setTargetAtTime(target, t, tc);
    }
    if (Math.abs(rate - this.rate) > 0.004) { this.rate = rate; this.src.playbackRate.setTargetAtTime(rate, t, 0.1); }
    if (this.f && cutoff > 0 && Math.abs(cutoff - this.cut) / Math.max(1, this.cut) > 0.03) { this.cut = cutoff; this.f.frequency.setTargetAtTime(cutoff, t, 0.08); }
    if (target <= 0.0005) {
      if (!this.zeroSince) this.zeroSince = t;
      else if (t - this.zeroSince > 3) this.release();
    } else this.zeroSince = 0;
  }

  /** Stop the source now (it is silent or the screen is closing). */
  release(): void {
    if (this.src) { try { this.src.stop(); } catch { /* fine */ } this.src.disconnect(); this.src = null; }
    this.zeroSince = 0;
    this.level = 0;
  }

  /** Fade out and stop. */
  fadeOut(sec = 0.4): void {
    const c = this.eng.ctx;
    if (!c || !this.src || !this.g) return;
    const src = this.src;
    this.g.gain.setTargetAtTime(0, c.currentTime, sec / 3);
    try { src.stop(c.currentTime + sec * 1.5); } catch { /* fine */ }
    this.src = null;
    this.level = 0;
  }
}

/**
 * The music sequencer: a Composer stepped against the audio clock with a
 * 25 ms timer and ~120 ms lookahead ("A Tale of Two Clocks"), so a slow
 * frame never makes the music stutter.
 */
class MusicPlayer {
  readonly composer: Composer;
  stopping = false;
  private readonly eng: Engine;
  private readonly out: GainNode;
  private readonly pool: Chain[] = [];
  private evs: NoteEv[] = [];
  private n = 0;
  private nextT = 0;
  private t0 = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  readonly song: SongId;

  constructor(eng: Engine, song: SongId, dest: AudioNode, low: boolean, fadeIn: number) {
    this.eng = eng;
    this.song = song;
    const c = eng.ctx!;
    this.composer = new Composer(song, (Date.now() / 1000) & 0xffff);
    this.composer.lite = low;
    this.out = c.createGain();
    this.out.gain.value = 0;
    this.out.gain.setTargetAtTime(SONG_GAIN[song], c.currentTime, Math.max(0.01, fadeIn / 3));
    this.out.connect(dest);
    const n = low ? MUSIC_VOICES.low : MUSIC_VOICES.normal;
    for (let i = 0; i < n; i++) {
      const gain = c.createGain();
      const pan = c.createStereoPanner();
      gain.connect(pan).connect(this.out);
      this.pool.push({ gain, pan, src: null, endAt: 0, startAt: 0, id: '', prio: 0 });
    }
    this.nextT = c.currentTime + 0.05;
    this.t0 = this.nextT;
    this.timer = setInterval(() => this.tick(), 25);
    this.tick();
  }

  /** Global step being heard now (for the DAG ticks). */
  stepNow(): number {
    const c = this.eng.ctx!;
    return Math.max(0, this.n - Math.ceil((this.nextT - c.currentTime) / this.composer.stepSeconds()));
  }

  liveVoices(): number {
    const now = this.eng.now();
    let k = 0;
    for (const ch of this.pool) if (ch.endAt > now) k++;
    return k;
  }

  private tick(): void {
    const c = this.eng.ctx;
    if (!c || this.stopping) return;
    if (c.state !== 'running') { this.nextT = c.currentTime + 0.05; return; }
    // after a long stall (tab in background), skip ahead instead of bursting
    if (this.nextT < c.currentTime - 0.2) this.nextT = c.currentTime + 0.02;
    const horizon = c.currentTime + 0.12;
    while (this.nextT < horizon) {
      if (this.n >= this.composer.length()) { this.stop(1.5); return; }
      const k = this.composer.step(this.n, this.evs);
      const dt = this.composer.stepSeconds();
      for (let i = 0; i < k; i++) this.note(this.evs[i]!, this.nextT + this.evs[i]!.delay * dt);
      this.nextT += dt;
      this.n++;
    }
  }

  private note(e: NoteEv, at: number): void {
    const { id, rate } = pickSample(e.fam, e.midi, this.n & 1);
    const list = this.eng.buffersOf(id);
    if (!list) return;
    const buf = list[(this.n + e.midi) % list.length]!;
    let ch: Chain | null = null;
    for (const x of this.pool) if (x.endAt <= at) { ch = x; break; }
    if (!ch) {
      // steal the note that started longest ago (its tail is quietest)
      for (const x of this.pool) if (!ch || x.startAt < ch.startAt) ch = x;
      if (!ch) return;
      if (ch.src) { try { ch.src.stop(at); } catch { /* fine */ } }
    }
    const c = this.eng.ctx!;
    const src = c.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = rate;
    ch.gain.gain.cancelScheduledValues(0);
    ch.gain.gain.setValueAtTime(e.vel * FAMILY_GAIN[e.fam], at);
    ch.pan.pan.setValueAtTime(e.pan, at);
    src.connect(ch.gain);
    const len = Math.min(buf.duration / rate, e.fam === 'pad' ? 3 : e.fam === 'bell' ? 1.8 : 1.2);
    src.start(at);
    src.stop(at + len);
    ch.src = src;
    ch.startAt = at;
    ch.endAt = at + len;
  }

  stop(fade: number): void {
    if (this.stopping) return;
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const c = this.eng.ctx;
    if (!c) return;
    this.out.gain.setTargetAtTime(0, c.currentTime, Math.max(0.01, fade / 3));
    setTimeout(() => { this.out.disconnect(); for (const ch of this.pool) ch.src?.disconnect(); }, fade * 1000 + 2500);
  }

  /** Seconds since this song started. */
  elapsed(): number { return this.eng.now() - this.t0; }
}

export const engine = new Engine();
