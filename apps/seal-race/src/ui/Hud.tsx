/**
 * In-race HUD (DOM overlay). The race loop pushes a small summary into the
 * store ten times a second; each widget below subscribes only to the fields it
 * shows, so a tick re-renders a handful of nodes. Things that need to move
 * every frame (the timer) write the DOM directly from requestAnimationFrame,
 * and one-off moments (bump, fish) come straight from the runner's events.
 * HUD panels never use backdrop-filter (the canvas under them moves).
 */
import { InteractPops, interactPop } from './InteractPops';
import { StormHud } from './StormHud';
import { useStorm } from './stormStore';
import { useEffect, useRef, useState } from 'react';
import { useUi } from '../store';
import { FishIcon } from './FishIcon';
import { COUNTDOWN_TICKS, RULES, TICK_HZ, sealMainS, trainMeter } from '../game/sim';
import type { RaceEvent, TrainState } from '../game/sim';
import { AUTOPILOT, PLAYER_SEAT, getRunner } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import { RaceAudio } from '../audio';
import { MiniDag } from './MiniDag';
import { profile } from '../render/look/quality';
import { trackBrand } from './brand';
import { frameShared } from '../render/shared';
import { HudChainChip } from '../chain/bits'; // (switch off: nothing)

export function ordinalSuffix(n: number): string {
  const v = n % 100;
  if (v >= 11 && v <= 13) return 'th';
  return ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
}

export function ordinal(n: number): string {
  return `${n}${ordinalSuffix(n)}`;
}

export function fmtTime(t: number): string {
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s.toFixed(2).padStart(5, '0')}`;
}

/**
 * Calls fn with every event batch of the current race. The runner is rebuilt
 * by the scene on restart, so this follows whichever runner is current.
 */
function useRaceEvents(fn: (events: readonly RaceEvent[], runner: RaceRunner) => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let sub: RaceRunner | null = null;
    let off = () => {};
    const follow = () => {
      const r = getRunner();
      if (!r || r === sub) return;
      off();
      sub = r;
      off = r.onEvents((evs) => ref.current(evs, r));
    };
    follow();
    const id = setInterval(follow, 200);
    return () => { clearInterval(id); off(); };
  }, []);
}

/* ---------------- top bar ---------------- */

function Place() {
  const place = useUi((s) => s.hud.place);
  const total = useUi((s) => s.hud.total);
  const prev = useRef(place);
  const [dir, setDir] = useState<'up' | 'down' | ''>('');
  useEffect(() => {
    if (place !== prev.current) {
      setDir(place < prev.current ? 'up' : 'down');
      prev.current = place;
    }
  }, [place]);
  return (
    <div className="hud-panel place">
      <span key={`${place}-${dir}`} className={`place-num ${dir}`}>{place}<sup>{ordinalSuffix(place)}</sup></span>
      <span className="of">/ {total}</span>
    </div>
  );
}

function sectionName(s: string): string {
  return s.replace(/[-_]/g, ' ');
}

function Progress() {
  const progress = useUi((s) => s.hud.progress);
  const section = useUi((s) => s.hud.section);
  const trackId = useUi((s) => s.track);
  const runner = getRunner();
  const track = runner?.state.config.track;
  const len = track?.length ?? 1;
  // main-track distance (a seal on a dive or waterfall branch counts where it rejoins)
  const rivals = runner && track ? runner.state.seals.filter((s) => s.seat !== PLAYER_SEAT).map((s) => ({ seat: s.seat, at: sealMainS(track, s) / len })) : [];
  return (
    <div className="hud-panel progress">
      <div className="row">
        <span className="eyebrow track-name"><img src={trackBrand(trackId).logo} alt="" />{track?.name ?? trackBrand(trackId).name}</span>
        <span className="sec">{sectionName(section)} · {Math.round(progress * 100)}%</span>
      </div>
      <div className="rail">
        <div className="fill" style={{ transform: `scaleX(${progress})` }} />
        <div className="finish" />
        {/* each dot rides a full-width lane moved by transform (its transition runs on the compositor; a
            transition on `left` re-ran style and layout every frame) */}
        {rivals.map((s) => (
          <div key={s.seat} className="lane" style={{ transform: `translateX(${Math.min(100, s.at * 100)}%)` }}><div className="dot" /></div>
        ))}
        <div className="lane me" style={{ transform: `translateX(${progress * 100}%)` }}><div className="dot me" /></div>
      </div>
    </div>
  );
}

function Timer() {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    // two fixed text nodes (minutes:seconds, then the hundredths in <small>): each frame changes only
    // the text that changed, never the element tree (no HTML parsing, no new nodes)
    const el = ref.current;
    const whole = el?.firstChild as Text | null | undefined;
    const hund = el?.querySelector('small')?.firstChild as Text | null | undefined;
    if (!whole || !hund) return;
    let raf = 0;
    let lastW = whole.nodeValue ?? '';
    let lastH = hund.nodeValue ?? '';
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const r = getRunner();
      if (!r) return;
      const me = r.state.seals[PLAYER_SEAT];
      if (!me) return;
      // ticks plus the interpolation fraction, so hundredths run smoothly
      // finished: the sim's race-time formula (tick + 1), the same as results and splits
      const tick = me.finishTick >= 0 ? me.finishTick + 1 : r.state.tick + (r.running ? r.alphaHint : 0);
      const t = Math.max(0, (tick - COUNTDOWN_TICKS) / TICK_HZ);
      const m = Math.floor(t / 60);
      const s = t - m * 60;
      const w = `${m}:${Math.floor(s).toString().padStart(2, '0')}`;
      const h = `.${Math.floor((s % 1) * 100).toString().padStart(2, '0')}`;
      if (w !== lastW) { whole.nodeValue = w; lastW = w; }
      if (h !== lastH) { hund.nodeValue = h; lastH = h; }
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div className="hud-panel timer">
      <span className="t" ref={ref}>{'0:00'}<small>{'.00'}</small></span>
    </div>
  );
}

function Fish() {
  const fish = useUi((s) => s.hud.fish);
  const first = useRef(true);
  useEffect(() => { first.current = false; }, []);
  const pop = !first.current && fish > 0 ? 'bounce' : '';
  return (
    <div className="hud-panel fishbox">
      <span key={`i${fish}`} className={`icon-wrap ${pop}`}><FishIcon size={34} /></span>
      <span key={`n${fish}`} className={`n ${pop}`}>{fish}</span>
    </div>
  );
}

/* ---------------- bottom bar ---------------- */

/**
 * Boost gauge (C4b): a frosted ring whose teal arc drains while a boost runs,
 * the seconds left in the middle, and the boost charges as dots beside it
 * (RULES.CHARGES_MAX, gold-rimmed when full; the next one fills in
 * chargeProgress / CHARGE_PARTS as a teal arc round its edge).
 *
 * Every length comes from the sim: the running boost drains over
 * boostTicksLeft / boostTicksTotal. Idle, the ring is full and shows the
 * charge boost's length (RULES.BOOST_TICKS). The arc and number are written
 * from requestAnimationFrame, so they cost no React render.
 */
const RING_ARC = 75; // the ring spans 270 of 360 degrees (pathLength 100)

/** Seconds as shown in the ring: whole seconds for long boosts, tenths for short ones. */
function fmtBoost(ticks: number, totalTicks: number): string {
  const s = Math.max(0, ticks) / TICK_HZ;
  return totalTicks / TICK_HZ >= 3 ? String(Math.ceil(s - 1e-6)) : s.toFixed(1);
}

/** Charge dot centres on an arc left of the ring (viewBox units, ring centre 92,70); dot 0 lowest. */
const DOTS = Array.from({ length: RULES.CHARGES_MAX }, (_, i) => {
  const n = RULES.CHARGES_MAX;
  const a = ((222 - (i * 72) / Math.max(1, n - 1)) * Math.PI) / 180;
  return { x: 92 + Math.cos(a) * 70, y: 70 - Math.sin(a) * 70 };
});

function BoostGauge() {
  const charges = useUi((s) => s.hud.charges);
  const progress = useUi((s) => s.hud.chargeProgress);
  const finished = useUi((s) => s.hud.finishedPlace > 0);
  const arc = useRef<SVGCircleElement>(null);
  const num = useRef<SVGTextElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const prev = useRef(charges);
  const [change, setChange] = useState<{ from: number; to: number; id: number } | null>(null);
  // the DAG storm's free charge landed: a gold flash on the ring (styles.css .storm-gain)
  const stormGain = useStorm((s) => s.gainAt);
  const [gold, setGold] = useState(false);
  useEffect(() => {
    if (!stormGain) return;
    setGold(true);
    const id = window.setTimeout(() => setGold(false), 1700);
    return () => window.clearTimeout(id);
  }, [stormGain]);
  useEffect(() => {
    if (charges !== prev.current) {
      setChange({ from: prev.current, to: charges, id: Date.now() });
      prev.current = charges;
    }
  }, [charges]);

  useEffect(() => {
    let raf = 0;
    let lastTxt = '';
    let lastMode = '';
    let lastDash = '';
    let dashT = 0;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      const r = getRunner();
      const me = r?.state.seals[PLAYER_SEAT];
      if (!r || !me || !arc.current || !num.current || !root.current) return;
      const ticks = me.boostTicksLeft;
      const total = Math.max(1, me.boostTicksTotal, me.boostTicksLeft);
      const running = ticks > 0;
      const left = running ? Math.max(0, ticks - (r.running ? r.alphaHint : 0)) : 0;
      const f = running ? Math.min(1, left / total) : 1;
      // written only when it moves (idle, the ring stays full and nothing is written); the quality profile
      // may throttle it (hudHz, LOW: 10 a second; 0 = every frame), but a boost starting or ending shows at once
      const dash = `${(RING_ARC * f).toFixed(2)} 100`;
      const hz = profile().hudHz;
      const now = performance.now();
      if (dash !== lastDash && (hz <= 0 || now - dashT >= 1000 / hz || f === 1 || lastDash === '' || lastDash.startsWith(`${RING_ARC.toFixed(2)} `))) {
        arc.current.style.strokeDasharray = dash;
        lastDash = dash;
        dashT = now;
      }
      const txt = running ? fmtBoost(left, total) : fmtBoost(RULES.BOOST_TICKS, RULES.BOOST_TICKS);
      if (txt !== lastTxt) { num.current.textContent = txt; lastTxt = txt; }
      const mode = running ? 'on' : 'idle';
      if (mode !== lastMode) { root.current.dataset.mode = mode; lastMode = mode; }
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, []);

  const empty = charges <= 0 && !finished;
  const part = charges < RULES.CHARGES_MAX ? progress / RULES.CHARGE_PARTS : 0;
  return (
    <div ref={root} className={`boost-gauge ${empty ? 'empty' : ''}${gold ? ' storm-gain' : ''}`} data-mode="idle" role="img"
      aria-label={`Boost: ${charges} of ${RULES.CHARGES_MAX} charges`}>
      <svg viewBox="0 0 160 140" aria-hidden>
        <defs>
          <linearGradient id="bgTeal" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0" stopColor="#4fae9f" /><stop offset="0.55" stopColor="#8fe9dc" /><stop offset="1" stopColor="#c9fff6" />
          </linearGradient>
          <linearGradient id="bgGold" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0" stopColor="#e8a64a" /><stop offset="0.55" stopColor="#ffc56b" /><stop offset="1" stopColor="#fff1cf" />
          </linearGradient>
          <radialGradient id="bgCore" cx="0.5" cy="0.38" r="0.62">
            <stop offset="0" stopColor="#1f4a64" stopOpacity="0.82" /><stop offset="1" stopColor="#0b1f2e" stopOpacity="0.88" />
          </radialGradient>
          <radialGradient id="bgDot" cx="0.38" cy="0.32" r="0.75">
            <stop offset="0" stopColor="#d6fff8" /><stop offset="0.45" stopColor="#70c7ba" /><stop offset="1" stopColor="#2f8f84" />
          </radialGradient>
        </defs>
        {/* frosted core and ring track */}
        <circle className="bg-core" cx="92" cy="70" r="37" />
        <circle className="bg-track" cx="92" cy="70" r="49" pathLength={100} strokeDasharray={`${RING_ARC} 100`} transform="rotate(135 92 70)" />
        <circle className="bg-track-hi" cx="92" cy="70" r="54.5" pathLength={100} strokeDasharray={`${RING_ARC} 100`} transform="rotate(135 92 70)" />
        <circle ref={arc} className="bg-arc" cx="92" cy="70" r="49" pathLength={100} strokeDasharray={`${RING_ARC} 100`} transform="rotate(135 92 70)" />
        <text ref={num} className="bg-num" x="92" y="71" textAnchor="middle" dominantBaseline="central">{fmtBoost(RULES.BOOST_TICKS, RULES.BOOST_TICKS)}</text>
        <text className="bg-label" x="92" y="124" textAnchor="middle">{empty ? 'Empty' : 'Boost'}</text>
        {/* charge dots */}
        {DOTS.map((d, i) => {
          let fx = '';
          if (change && change.to < change.from && i >= change.to && i < change.from) fx = 'spent';
          if (change && change.to > change.from && i >= change.from && i < change.to) fx = 'gained';
          const filling = i === charges && part > 0;
          return (
            <g key={fx ? `${i}-${change!.id}` : i} className={`bg-dot ${i < charges ? 'full' : ''} ${fx}`} style={{ transformOrigin: `${d.x}px ${d.y}px` }}>
              <circle className="body" cx={d.x} cy={d.y} r="8" />
              {filling && (
                <circle className="part" cx={d.x} cy={d.y} r="8" pathLength={100}
                  strokeDasharray={`${(part * 100).toFixed(1)} 100`} transform={`rotate(-90 ${d.x} ${d.y})`} />
              )}
            </g>
          );
        })}
      </svg>
      {empty && <div className="hint">Grab gold fish to charge</div>}
      <MiniDag />
    </div>
  );
}

type KeyId = 'boost' | 'bump' | 'dive' | 'hop' | 'train';
const KEY_OF_CODE: Record<string, KeyId> = {
  ArrowUp: 'boost', KeyW: 'boost',
  ArrowLeft: 'bump', ArrowRight: 'bump', KeyA: 'bump', KeyD: 'bump',
  ArrowDown: 'dive', KeyS: 'dive',
  Space: 'hop',
  ShiftLeft: 'train', ShiftRight: 'train',
};

/**
 * The player's Seal Train state and link meter (0..1), polled from the runner
 * every frame; React re-renders only when the state changes or the meter
 * moves by a tenth.
 */
interface TrainHud { state: TrainState; meter: number; left: number; last: boolean; cool: number; repeat: number }
/**
 * The player's Seal Train state for the HUD: link meter, the link timer draining (`trainMaxLeft`, the last
 * second flagged), the re-link cooldown refill (`trainCooldown`) and the repeat-link share. Values are
 * quantised and set only on change (A2); polled at `profile().hudHz` (every frame when 0).
 */
function usePlayerTrain(): TrainHud {
  const [v, setV] = useState<TrainHud>({ state: 'none', meter: 0, left: 0, last: false, cool: 0, repeat: 0 });
  useEffect(() => {
    let raf = 0;
    let last = '';
    let at = 0;
    let wasLinked = false;
    const loop = (now: number) => {
      raf = requestAnimationFrame(loop);
      const hz = profile().hudHz;
      if (hz > 0 && now - at < 1000 / hz) return;
      at = now;
      // dev only: window.__trainFake = { state, left, last, cool } shows the train HUD without a real link (headless checks)
      const fk = import.meta.env.DEV ? (window as unknown as { __trainFake?: TrainHud }).__trainFake : undefined;
      if (fk) { const key = JSON.stringify(fk); if (key !== last) { last = key; setV({ ...fk }); } return; }
      const me = getRunner()?.state.seals[PLAYER_SEAT];
      if (!me) return;
      const meter = Math.round(trainMeter(me) / 100) / 10;
      const linked = me.trainState === 'linking' || me.trainState === 'linked';
      const maxLeft = me.trainMaxLeft ?? 0;
      const left = linked ? Math.round((maxLeft / RULES.TRAIN_MAX_LINK) * 40) / 40 : 0;
      const lastSec = linked && maxLeft > 0 && maxLeft <= TICK_HZ;
      const coolT = me.trainCooldown ?? 0;
      const cool = !linked && coolT > 0 ? Math.round((1 - coolT / RULES.TRAIN_RELINK_COOLDOWN) * 20) / 20 : 0;
      const repeat = me.trainRepeat ?? 0;
      // a repeat link behind the same leader shares less: say so once as it starts
      if (linked && !wasLinked && repeat > 0) interactPop(`Train ×${RULES.TRAIN_REPEAT_PCT[repeat] ?? 30} %`, 'mint-small');
      wasLinked = linked;
      const state: TrainState = !linked && coolT > 0 && me.trainState !== 'slingshot' ? 'cooling' : me.trainState;
      const key = `${state}:${meter}:${left}:${lastSec}:${cool}:${repeat}`;
      if (key !== last) { last = key; setV({ state, meter, left, last: lastSec, cool, repeat }); }
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, []);
  return v;
}

function Keys() {
  const charges = useUi((s) => s.hud.charges);
  const finished = useUi((s) => s.hud.finishedPlace > 0);
  const racing = useUi((s) => s.hud.phase === 'racing');
  const boosting = useUi((s) => s.hud.boosting);
  const laneChanging = useUi((s) => s.hud.laneChanging);
  const diveAvailable = useUi((s) => s.hud.diveAvailable);
  const hopReady = useUi((s) => s.hud.hopReady);
  const airborne = useUi((s) => s.hud.airborne);
  const landWindow = useUi((s) => s.hud.landWindow);
  const train = usePlayerTrain();
  const trainAvailable = train.state === 'ready';
  const training = train.state === 'linking' || train.state === 'linked' || train.state === 'slingshot';
  const els = useRef<Partial<Record<KeyId, HTMLDivElement | null>>>({});

  const off: Record<KeyId, boolean> = {
    boost: (charges <= 0 && !airborne) || finished,
    bump: (laneChanging && !airborne) || finished,
    dive: !diveAvailable && !airborne && !landWindow,
    hop: (!hopReady && !airborne) || finished,
    train: (!trainAvailable && !training) || finished,
  };
  const offRef = useRef(off);
  offRef.current = off;

  // a press pulses its badge (or shakes it when the action is unavailable);
  // done on the element directly so it costs no React render
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      const id = KEY_OF_CODE[e.code];
      const el = id && els.current[id];
      if (!el) return;
      const cls = offRef.current[id] ? 'deny' : 'press';
      el.classList.remove('press', 'deny');
      void el.offsetWidth; // restart the animation
      el.classList.add(cls);
    };
    window.addEventListener('keydown', onDown);
    return () => window.removeEventListener('keydown', onDown);
  }, []);

  const k = (id: KeyId, caps: string[], name: string, on = false, ready = false) => (
    <div ref={(el) => { els.current[id] = el; }} className={`hud-panel key ${off[id] ? 'off' : ''} ${on ? 'on' : ''} ${ready && !on ? 'ready' : ''}`}
      onAnimationEnd={(e) => e.currentTarget.classList.remove('press', 'deny')}>
      <span style={{ display: 'flex', gap: '0.25rem' }}>{caps.map((c) => <span key={c} className={`cap ${c.length > 2 ? 'wide' : ''}`}>{c}</span>)}</span>
      <span className="name">{name}</span>
    </div>
  );

  return (
    <div className="keys">
      {k('boost', ['↑'], airborne ? 'Front flip' : 'Boost', boosting, airborne)}
      {/* in the air off a ramp: the arrows are the tricks, ↓ at the last moment sticks the landing */}
      {k('bump', ['←', '→'], airborne ? 'Corkscrew' : 'Bump', false, airborne)}
      {k('dive', ['↓'], landWindow ? 'Land!' : airborne ? 'Backflip' : 'Dive', landWindow, airborne || landWindow)}
      {k('hop', ['Space'], airborne ? 'Roll' : 'Hop', false, racing && hopReady)}
      {k('train', ['Shift'], train.state === 'slingshot' ? 'Slingshot!' : train.state === 'cooling' ? 'Cooling' : train.state === 'linked' ? 'Linked' : train.state === 'linking' ? 'Linking' : 'Train', training, trainAvailable)}
      {train.state === 'cooling' && (
        <svg className="train-cool" viewBox="0 0 20 20" aria-hidden><circle cx="10" cy="10" r="8" /><circle className="fill" cx="10" cy="10" r="8" style={{ strokeDasharray: `${(train.cool * 50.3).toFixed(1)} 50.3` }} /></svg>
      )}
      {(train.state === 'linking' || train.state === 'linked') && train.left > 0 && (
        <div className={`train-timer ${train.last ? 'last' : ''}`} title="Link time left">
          <i style={{ width: `${Math.round(train.left * 100)}%` }} />
          {train.last && <span>slingshot!</span>}
        </div>
      )}
      {(train.state === 'linking' || train.state === 'linked') && (
        <div className={`train-meter ${train.meter >= 1 ? 'full' : ''}`} title="Link: release Shift when full for a slingshot">
          <i style={{ width: `${Math.round(train.meter * 100)}%` }} />
        </div>
      )}
      {trainAvailable && !finished && <div className="train-prompt">TRAIN <span className="cap wide">Shift</span></div>}
    </div>
  );
}

/* ---------------- centre: countdown, banners, pops ---------------- */

function Countdown() {
  const phase = useUi((s) => s.hud.phase);
  const n = useUi((s) => s.hud.countdown);
  const showGo = useUi((s) => s.hud.phase !== 'countdown' && s.hud.timeS < 1.1);
  if (phase === 'countdown' && n > 0) {
    return (
      <div className="countdown" key={n}>
        <svg className="cd-ring" viewBox="0 0 100 100">
          <circle className="bg" cx="50" cy="50" r="44" pathLength={100} />
          <circle className="fg" cx="50" cy="50" r="44" pathLength={100} />
        </svg>
        <div className="cd-num">{n}</div>
        <div className="cd-cap">GET READY</div>
      </div>
    );
  }
  if (showGo) {
    return (
      <div className="countdown" key="go">
        <div className="go-shock" />
        <div className="cd-go">GO!</div>
      </div>
    );
  }
  return null;
}

function Banner() {
  const flash = useUi((s) => s.flash);
  const finishedPlace = useUi((s) => s.hud.finishedPlace);
  const finishTimeS = useUi((s) => s.hud.finishTimeS);
  // the big finish banner shows for a few seconds, then the spectate bar takes over (NET)
  const [bigFinish, setBigFinish] = useState(true);
  useEffect(() => {
    if (finishedPlace <= 0) { setBigFinish(true); return; }
    const id = setTimeout(() => setBigFinish(false), 4000);
    return () => clearTimeout(id);
  }, [finishedPlace]);
  if (flash && flash.kind !== 'info') {
    const body = <div className={`banner generic ${flash.kind === 'bad' ? 'faceplant' : ''}`}><div className="t1">{flash.text}</div></div>;
    return <div className="banner-anchor" key={flash.id}>{body}</div>;
  }
  if (finishedPlace > 0 && bigFinish) {
    return (
      <div className="banner-anchor">
        <div className={`banner finish ${finishedPlace <= 3 ? 'win' : ''}`}>
          <div className="t1">{finishedPlace === 1 ? 'YOU WIN!' : `${ordinal(finishedPlace).toUpperCase()} PLACE`}</div>
          <div className="t2">Finished {ordinal(finishedPlace)} · {fmtTime(finishTimeS)}</div>
        </div>
      </div>
    );
  }
  return null;
}

function Toast() {
  const flash = useUi((s) => s.flash);
  if (!flash || flash.kind !== 'info') return null;
  const used = /already used/i.test(flash.text);
  return (
    <div className="toast-anchor" key={flash.id}>
      <div className="hud-panel toast">
        {used && <span className="cap wide">Space</span>}
        {flash.text}
      </div>
    </div>
  );
}

type PopKind = 'bump' | 'bumped' | 'fish' | 'rare';
interface PopItem { id: number; kind: PopKind; count: number }
let popSeq = 0;
/** How long a pop stays mergeable (its rise animation is about 1 s). */
const POP_MERGE_MS = 900;

/**
 * Small pops near the player's seal. One pop per kind at a time: a second
 * fish (or bump) while one is still showing merges into it ("+2 fish")
 * instead of stacking a duplicate. Each sim event is counted once, even if
 * it is delivered twice.
 */
function Pops() {
  const [pops, setPops] = useState<PopItem[]>([]);
  const seen = useRef(new Set<string>());
  const born = useRef(new Map<PopKind, number>());
  useRaceEvents((events) => {
    const add = new Map<PopKind, number>();
    for (const ev of events) {
      let kind: PopKind | null = null;
      let sig = '';
      if (ev.type === 'bump' && ev.by === PLAYER_SEAT) { kind = 'bump'; sig = `b${ev.tick}:${ev.target}`; }
      else if (ev.type === 'bump' && ev.target === PLAYER_SEAT) { kind = 'bumped'; sig = `B${ev.tick}:${ev.by}`; }
      else if (ev.type === 'fish' && ev.seat === PLAYER_SEAT) { kind = ev.teal ? 'rare' : 'fish'; sig = `f${ev.item}`; }
      if (!kind || seen.current.has(sig)) continue;
      seen.current.add(sig);
      if (seen.current.size > 256) seen.current = new Set([...seen.current].slice(-128));
      add.set(kind, (add.get(kind) ?? 0) + 1);
    }
    if (!add.size) return;
    const now = performance.now();
    setPops((cur) => {
      const next = cur.slice();
      for (const [kind, n] of add) {
        const i = next.findIndex((p) => p.kind === kind);
        const alive = i >= 0 && now - (born.current.get(kind) ?? 0) < POP_MERGE_MS;
        const count = (alive ? next[i]!.count : 0) + n;
        if (i >= 0) next.splice(i, 1);
        next.push({ id: ++popSeq, kind, count }); // new id restarts the animation
        born.current.set(kind, now);
      }
      return next.slice(-3);
    });
  });
  return (
    <div className="pops">
      {pops.map((p, i) => (
        <div key={p.id} className={`pop ${p.kind}`} style={{ left: `${(i - (pops.length - 1) / 2) * 11}rem` }}
          onAnimationEnd={() => setPops((cur) => cur.filter((x) => x.id !== p.id))}>
          {p.kind === 'bump' && (p.count > 1 ? `BUMP! ×${p.count}` : 'BUMP!')}
          {p.kind === 'bumped' && 'Bumped!'}
          {p.kind === 'fish' && <><FishIcon size={20} /> +{p.count}/{RULES.CHARGE_PARTS} <small>charge</small></>}
          {p.kind === 'rare' && <><FishIcon teal size={24} /> RARE FISH! <small>+{p.count} charge</small></>}
        </div>
      ))}
    </div>
  );
}

/**
 * Boost feel at the screen edges: a soft teal edge glow. The streaks themselves are the 3-D speed lines in
 * render/fx/speedLines.ts, so there are no CSS streaks here (they doubled up).
 */
function BoostEdge() {
  const cls = useUi((s) => (s.hud.boosting ? 'on' : ''));
  return <div className={`boost-edge ${cls}`} aria-hidden />;
}

function Hints() {
  const muted = useUi((s) => s.muted);
  return (
    <div className="hud-right">
      {AUTOPILOT && <div className="pill autopilot">AUTOPILOT · TEST MODE</div>}
      <div className="hud-panel pill"><span className="cap">Esc</span> menu <span className="cap">M</span> {muted ? 'unmute' : 'mute'}</div>
    </div>
  );
}

export function Hud() {
  const screen = useUi((s) => s.screen);
  if (screen !== 'race') return null;
  return (
    <div className="hud">
      <RaceAudio />
      <BoostEdge />
      <div className="hud-top">
        <Place />
        <Progress />
        <Timer />
        <Fish />
      </div>
      <Countdown />
      <Banner />
      <Pops />
      <InteractPops />
      {/* final sprint DAG storm */}
      <StormHud />
      <Toast />
      <SpectateBar />
      <Standings />
      <RaceEndsIn />
      <AfkBanner />
      <SplitFlash />
      <HudChainChip />
      <div className="hud-bottom">
        <BoostGauge />
        <Keys />
        <Hints />
      </div>
    </div>
  );
}

/* ---------------- race ending: spectating, standings, AFK, splits (NET) ---------------- */

/** Finished and the race goes on: who you watch, and your own result. */
function SpectateBar() {
  const spectating = useUi((s) => s.hud.spectating);
  const watching = useUi((s) => s.hud.watching);
  const place = useUi((s) => s.hud.finishedPlace);
  const time = useUi((s) => s.hud.finishTimeS);
  if (!spectating) return null;
  return (
    <div className="spectate-bar hud-panel">
      <span className="me">Finished {ordinal(place)} · {fmtTime(time)}</span>
      {watching && (
        <span className="watch">
          <span className="k">←</span> Watching <b>{watching}</b> <span className="k">→</span>
        </span>
      )}
    </div>
  );
}

/** Live standings once someone is home: finishers by time, then the rest by metres to go. */
function Standings() {
  const rows = useUi((s) => s.standings);
  const spectating = useUi((s) => s.hud.spectating);
  if (!spectating || rows.length === 0) return null;
  return (
    <div className="standings hud-panel">
      <div className="title">Standings</div>
      {rows.map((r) => (
        <div key={r.seat} className={`row ${r.isPlayer ? 'me' : ''} ${r.timeS === null ? 'racing' : ''}`}>
          <span className="p">{r.place}</span>
          <span className="n">{r.name}{r.auto && <span className="auto-tag">auto</span>}</span>
          <span className="t">{r.timeS !== null ? fmtTime(r.timeS) : `${r.toGo} m`}</span>
        </div>
      ))}
    </div>
  );
}

/** "Race ends in 0:24": the finish window after the first human finisher (or the hard cap). */
function RaceEndsIn() {
  const t = useUi((s) => s.hud.raceEndsIn);
  if (t < 0) return null;
  const secs = Math.ceil(t);
  return (
    <div className={`race-ends hud-panel ${secs <= 10 ? 'soon' : ''}`}>
      Race ends in <b>{Math.floor(secs / 60)}:{String(secs % 60).padStart(2, '0')}</b>
    </div>
  );
}

/** Idle warning, then auto-drive: any key takes control back. */
function AfkBanner() {
  const afk = useUi((s) => s.hud.afk);
  const auto = useUi((s) => s.hud.autoDriven);
  if (!afk && !auto) return null;
  return (
    <div className={`afk-banner hud-panel ${auto ? 'auto' : ''}`}>
      {auto ? (
        <><b>AUTO-DRIVE</b> · press any key to take control</>
      ) : (
        <><b>Still there?</b> Press any key, or the bot drives in {Math.ceil(RULES.AFK_GRACE_TICKS / TICK_HZ)} s</>
      )}
    </div>
  );
}

/** At each checkpoint: your split time for ~2 s, with the gap to the first seal through it. */
function SplitFlash() {
  const [flash, setFlash] = useState<{ k: number; t: number; gap: number | null; id: number } | null>(null);
  useRaceEvents((events, runner) => {
    for (const ev of events) {
      if (ev.type !== 'split' || ev.seat !== PLAYER_SEAT) continue;
      const k = ev.checkpoint;
      const mine = runner.state.seals[PLAYER_SEAT]?.splits[k] ?? ev.tick;
      let best = Infinity;
      for (const x of runner.state.seals) {
        if (x.seat === PLAYER_SEAT) continue;
        const sp = x.splits[k] ?? -1;
        if (sp >= 0 && sp < best) best = sp;
      }
      // leader through this checkpoint before you: +gap; nobody yet: you lead it
      const gap = Number.isFinite(best) && best <= mine ? (mine - best) / TICK_HZ : null;
      setFlash({ k, t: (mine + 1 - COUNTDOWN_TICKS) / TICK_HZ, gap, id: ev.tick });
    }
  });
  useEffect(() => {
    if (!flash) return;
    const id = setTimeout(() => setFlash(null), 2000);
    return () => clearTimeout(id);
  }, [flash]);
  if (!flash) return null;
  return (
    <div className="split-flash hud-panel" key={flash.id}>
      <span>Split {flash.k + 1}</span>
      <b>{fmtTime(flash.t)}</b>
      {flash.gap === null ? <span className="gap lead">Leader</span> : <span className="gap">+{flash.gap.toFixed(2)}</span>}
    </div>
  );
}
