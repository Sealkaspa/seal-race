/**
 * The ONE runtime quality controller. Replaces the old dynamic resolution
 * (dynres.tsx) and the post chain's AO/MSAA guard: it walks the tier's ladder of instant changes
 * (render scale, AO pass flag, MSAA 4 -> 2, particle counts, LOD ranges, crowd, DAG trails), judged in
 * 0.5 s windows of frame intervals with a dead band, asymmetric timing, a panic drop and a flip lock
 * (render/quality/controller.ts). It never changes the tier, never recompiles, never resizes the canvas.
 *
 * Holds (no judging, windows reset): the loading screen, the scene's warm-up, the countdown and the
 * first 3 s after GO, the results, the Esc menu, a hidden or unfocused tab, any interval over 250 ms.
 *
 * PostFX keeps the mechanics and asks here: `renderScale()` (its buffers' scale) and `governorPost()`
 * (AO off, MSAA cap). Mounted from Effects in the race scene; the stack is kept between races and
 * reset on a tier change. A tier picked during the race shows its sharpness and counts at once.
 *
 * Debug: `?lookfx=1` shows one tag; `__quality.state()`, `__quality.freeze(on)`, `__quality.rung(n)`.
 */
import { useEffect, useRef } from 'react';
import { useFrame } from '@react-three/fiber';
import { getRunner } from '../../game/loop';
import { COUNTDOWN_TICKS, TICK_HZ } from '../../game/sim';
import { useLoading } from '../../lobby/loading';
import { useUi } from '../../store';
import { raceWarm } from '../warm';
import { INSTANT_KEYS, setInstantOverrides, tierDpr, tierProfile } from './quality';
import type { InstantKnobs, QualityProfile, QualityTier } from './quality';
import { QualityController } from '../quality/controller.ts';
import { LADDERS, ladderState } from '../quality/ladder.ts';
import type { LadderState } from '../quality/ladder.ts';
import { raceFinished, setLiveSummary, targetFrameMs, useAutoQuality } from '../quality/auto';
import type { RaceSummary } from '../quality/auto';
import { registerGovernorDebug } from '../quality/debug';

/** No judging in the first seconds of a race (race time after GO). */
const RACE_HOLD_S = 3;

export const governor = new QualityController(useUi.getState().quality);
let applied: LadderState = { scale: 1, aoOff: false, msaaCap: Infinity, knobs: {} };
/** Pending tier's sharpness relative to the current canvas DPR (<= 1). */
let pendingScale = 1;
// (starts true: a headless or embedded page may never report focus; a real blur event turns it off)
let focused = true;

/** Calibration only (`__quality.forceScale(s)`): a fixed buffer scale, the controller frozen. */
let forcedScale = 0;

/** The post chain's buffer scale now (× the tier's canvas DPR). */
export function renderScale(_q?: unknown): number {
  if (forcedScale > 0) return forcedScale;
  return Math.max(0.3, applied.scale * pendingScale);
}

/** The effective render DPR. */
export function renderDpr(q: Readonly<QualityProfile>): number {
  return tierDpr(q) * renderScale();
}

/** What the post chain should switch without a rebuild: AO pass off, MSAA cap. */
export function governorPost(): { aoOff: boolean; msaaCap: number } {
  return { aoOff: applied.aoOff, msaaCap: applied.msaaCap };
}

function instantOf(p: Readonly<QualityProfile>): Partial<InstantKnobs> {
  const out: Record<string, unknown> = {};
  for (const k of INSTANT_KEYS) out[k] = p[k];
  return out as Partial<InstantKnobs>;
}

/** Base for the ladder: the tier's preset, or (a pick made during the race) the pending tier's instant knobs on top. */
function base(): Readonly<QualityProfile> {
  const cur = tierProfile(governor.tier);
  const pend = useAutoQuality.getState().pendingTier;
  if (!pend || pend === governor.tier) return cur;
  return { ...cur, ...instantOf(tierProfile(pend)) };
}

/** Recompute and push the overrides (instant knobs only) after a step, a tier change or a pending pick. */
export function applyLadder(): void {
  const b = base();
  applied = ladderState(governor.tier, governor.stack, b);
  const pend = useAutoQuality.getState().pendingTier;
  pendingScale = pend && pend !== governor.tier ? Math.min(1, tierDpr(tierProfile(pend)) / tierDpr(tierProfile(governor.tier))) : 1;
  const pendKnobs = pend && pend !== governor.tier ? instantOf(tierProfile(pend)) : {};
  const patch = { ...pendKnobs, ...applied.knobs };
  setInstantOverrides(Object.keys(patch).length ? patch : null);
  useAutoQuality.setState({ scale: +renderScale().toFixed(2) });
}

function tag(text: string, warn: boolean): void {
  if (typeof document === 'undefined' || !location.search.includes('lookfx=1')) return;
  let el = document.getElementById('look-quality-tag');
  if (!el) {
    el = document.createElement('div');
    el.id = 'look-quality-tag';
    el.style.cssText = 'position:fixed;left:8px;top:84px;z-index:50;padding:3px 8px;border-radius:8px;font:600 11px system-ui;color:#0b1f2e;pointer-events:none';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.style.background = warn ? '#ffd27a' : '#9ff0e2';
}

function raceTime(): number {
  const r = getRunner();
  return r && r.state.phase === 'racing' ? (r.state.tick - COUNTDOWN_TICKS) / TICK_HZ : -1;
}

// a tier change (between races) starts the ladder from the top; a pick made during the race shows at once
useUi.subscribe((s) => {
  if (s.quality !== governor.tier) { governor.setTier(s.quality); applyLadder(); }
});
let lastPending: QualityTier | null = null;
let lastAdjust = useAutoQuality.getState().adjustRes;
useAutoQuality.subscribe((s) => {
  if (s.pendingTier !== lastPending) { lastPending = s.pendingTier; applyLadder(); }
  if (s.adjustRes !== lastAdjust) {
    lastAdjust = s.adjustRes;
    governor.enabled = s.adjustRes;
    if (!s.adjustRes) { governor.stack = []; applyLadder(); }
  }
});
governor.enabled = useAutoQuality.getState().adjustRes;
if (typeof window !== 'undefined') {
  window.addEventListener('blur', () => { focused = false; });
  window.addEventListener('focus', () => { focused = true; });
}

function summary(): RaceSummary {
  const s = governor.summary();
  return {
    tier: governor.tier, missPct: s.missPct, rungMax: s.rungMax, rungP50: s.rungP50, deepShare: s.deepShare, frames: s.frames,
    atBottom: s.rungMax >= LADDERS[governor.tier].length, scaleEnd: renderScale(),
    p90Ms: s.p90Ms, hz: useAutoQuality.getState().refreshHz ?? 0, capped: useAutoQuality.getState().capped,
  };
}

/** The race's end: report the race to Auto once (also when the scene goes away mid-race with enough frames). */
function finishRace(st: { reported: boolean }): void {
  if (st.reported) return;
  st.reported = true;
  raceFinished(summary());
}

/** Mounted from Effects (race scene only). */
export function QualityGovernor() {
  const st = useRef({ start: 0, last: 0, t: 0, reported: false, fps: 60 });

  useEffect(() => {
    governor.setTier(useUi.getState().quality);
    governor.beginRace();
    applyLadder();
    const s = st.current;
    s.reported = false;
    s.last = 0;
    setLiveSummary(summary);
    return () => { if (governor.race.frames >= 600) finishRace(s); setLiveSummary(null); };
  }, []);

  // frame start (first of all frame callbacks)
  useFrame(() => { st.current.start = performance.now(); }, -1000);

  // after the post chain has submitted the frame (PostFX renders at priority 1)
  useFrame(() => {
    const s = st.current;
    const now = performance.now();
    const dt = s.last ? now - s.last : 0;
    s.last = now;
    if (!dt) return;
    s.t += dt / 1000;
    const work = now - s.start;
    const runner = getRunner();
    const raceT = raceTime();
    const ui = useUi.getState();
    const held = raceWarm.hold || useLoading.getState().phase !== 'off' || raceT < RACE_HOLD_S || ui.screen !== 'race' || ui.menuOpen
      || (typeof document !== 'undefined' && document.hidden) || !focused;
    governor.targetMs = targetFrameMs();
    const counted = !held && runner?.state.phase === 'racing';
    const ev = governor.frame(dt, work, s.t, held, counted);
    if (runner?.state.phase === 'finished' && !s.reported && governor.race.frames > 0) finishRace(s);
    if (ev) {
      applyLadder();
      const fps = 1000 / Math.max(1, ev.w.med);
      const rung = LADDERS[governor.tier][ev.rung];
      const line = `rung ${ev.depth} (${ev.dir > 0 ? '' : 'up: '}${rung?.name ?? ev.rung}; ${ev.why}) ${fps.toFixed(0)} fps, miss ${Math.round(ev.w.miss * 100)} %, work ${ev.w.work.toFixed(1)} ms, scale ${renderScale().toFixed(2)}, race ${raceT.toFixed(1)} s`;
      console.info(`[quality] ${line}`);
    }
    if (ev || (s.t % 1 < dt / 1000)) {
      const w = governor.log[governor.log.length - 1]?.w;
      tag(`Q ${governor.tier} r${governor.depth} · ${renderScale().toFixed(2)}× · ${(1000 / Math.max(1, w?.med ?? 16.7)).toFixed(0)} fps · miss ${Math.round((w?.miss ?? 0) * 100)}% · ${w?.bound ?? 'gpu'}${governor.locked ? ' · locked' : ''}`, governor.depth > 0);
    }
  }, 2);

  return null;
}

/** Test hooks (`__quality.state()` etc.). */
export function governorDebug(): Record<string, unknown> {
  return {
    tier: governor.tier, depth: governor.depth, stack: governor.stack.map((i) => LADDERS[governor.tier][i]?.name ?? i),
    scale: renderScale(), aoOff: applied.aoOff, msaaCap: applied.msaaCap, targetMs: +governor.targetMs.toFixed(2), upWait: governor.upWait,
    flips: governor.flips, locked: governor.locked, resIneffective: governor.resIneffective, enabled: governor.enabled, frozen: governor.frozen,
    race: governor.summary(),
    log: governor.log.map((e) => ({ at: +e.at.toFixed(1), dir: e.dir, depth: e.depth, why: e.why, med: +e.w.med.toFixed(1), miss: +e.w.miss.toFixed(2), work: +e.w.work.toFixed(1) })),
  };
}

export function governorFreeze(on: boolean): void {
  governor.frozen = on;
}

export function governorForceScale(s: number): void {
  forcedScale = s > 0 ? s : 0;
  governor.frozen = forcedScale > 0;
}

export function governorRung(n: number): void {
  governor.setDepth(n);
  applyLadder();
}

registerGovernorDebug({ governorDebug, governorFreeze, governorRung, governorForceScale });
