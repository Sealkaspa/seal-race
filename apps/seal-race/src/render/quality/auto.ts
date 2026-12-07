/**
 * Auto quality: the player's graphics SETTING ('auto' or a tier), the frame-rate setting, the
 * per-device cache and the between-race learning.
 *
 * Who decides the tier, in order:
 *  1. `?quality=` (tests): forced, never remembered (look/quality.ts).
 *  2. The player's pick (Low / Medium / High / Ultra): always wins, never changed by Auto.
 *  3. Auto: the cached result for this device, else the prior (device.ts) before the first lobby
 *     frame, then the lobby probe (probe.ts), then demotion/promotion between races (autoRules.ts).
 *
 * Tier changes only happen outside a race. A pick made during a race waits for the next race (its
 * sharpness applies at once through the controller). Everything is device-local: localStorage
 * `sealRace.perf.v2`; nothing here is sent anywhere except the aggregate report fields.
 */
import { create } from 'zustand';
import type { WebGLRenderer } from 'three';
import { urlQuality, useUi } from '../../store';
import { profile, setQualityTier, tierDpr, tierProfile } from '../look/quality';
import type { QualityTier } from '../look/quality';
import { estimateRefresh, gpuFamily, localHash, prior, screenClass } from './device.ts';
import type { GpuClass, Prior } from './device.ts';
import { PROBE_TABLE_VERSION } from './probeModel.ts';
import type { ProbeFit, ProbeVerdict } from './probeModel.ts';
import { TIER_ORDER, atLeastClean, decideAfterRace, withFlipLock } from './autoRules.ts';
import type { RaceRecord, TierChange } from './autoRules.ts';

export type QualitySetting = 'auto' | QualityTier;
export type FrameRateSetting = 'auto' | '60' | '30';
export type TierSource = 'prior' | 'probe' | 'auto' | 'user' | 'url';

const CACHE_KEY = 'sealRace.perf.v2';
const PROBE_MAX_AGE_MS = 30 * 24 * 3600 * 1000;

interface PerfCache {
  v: 2;
  probeTable: number;
  rendererHash: string;
  screenClass: string;
  setting: QualitySetting;
  frameRate: FrameRateSetting;
  adjustRes: boolean;
  /** Auto's own tier and how it got there. */
  tier: QualityTier | null;
  source: TierSource;
  /** Auto turned the 30 fps cap on (frame rate on Auto). */
  autoCap: boolean;
  probe: { a: number; b: number; cpu: number | null; tier: QualityTier; at: number; verdict: QualityTier; ultraFits: boolean; probe10: number } | null;
  refreshHz: number | null;
  races: RaceRecord[];
  changes: TierChange[];
  lockUntil: number;
  raceNo: number;
  /** A promotion waits for the next lobby probe. */
  probeFor: QualityTier | null;
}

function freshCache(): PerfCache {
  return {
    v: 2, probeTable: PROBE_TABLE_VERSION, rendererHash: '', screenClass: '', setting: 'auto', frameRate: 'auto', adjustRes: true,
    tier: null, source: 'prior', autoCap: false, probe: null, refreshHz: null, races: [], changes: [], lockUntil: 0, raceNo: 0, probeFor: null,
  };
}

const isTierName = (v: unknown): v is QualityTier => v === 'low' || v === 'medium' || v === 'high' || v === 'ultra';

/** Old saved choices (`sealRace.quality` + `sealRace.qualityPick`): a menu pick stays a pick, anything else becomes Auto. */
function migrate(): PerfCache {
  const c = freshCache();
  try {
    const saved = localStorage.getItem('sealRace.quality');
    const pick = localStorage.getItem('sealRace.qualityPick');
    if (pick === 'user' && (saved === 'high' || saved === 'medium')) c.setting = saved;
    // a Medium remembered before the probe existed was always picked by hand
    else if (!pick && saved === 'medium') c.setting = 'medium';
  } catch { /* no storage */ }
  return c;
}

function load(): PerfCache {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const c = { ...freshCache(), ...(JSON.parse(raw) as Partial<PerfCache>) };
      if (c.v === 2) return c;
    }
  } catch { /* no storage or bad JSON */ }
  return migrate();
}

let cache: PerfCache = typeof localStorage !== 'undefined' ? load() : freshCache();

function save(): void {
  try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch { /* private mode */ }
}

export interface QualityToast {
  id: number;
  text: string;
  /** Bold part of the text. */
  strong?: string;
  after?: string;
  undo: { kind: 'tier'; tier: QualityTier } | { kind: 'cap' } | null;
}

export interface AutoState {
  setting: QualitySetting;
  frameRate: FrameRateSetting;
  adjustRes: boolean;
  /** Effective tier and who chose it. */
  tier: QualityTier;
  source: TierSource;
  /** The 30 fps cap is on (frame rate 30, or Auto turned it on). */
  capped: boolean;
  /** Measured display refresh (Hz), or null before the first estimate. */
  refreshHz: number | null;
  gpu: GpuClass;
  software: boolean;
  /** A tier picked during the race, applied at the next race. */
  pendingTier: QualityTier | null;
  /** The last lobby probe moved Auto to this tier (for the "tested this computer" line). */
  tested: QualityTier | null;
  probing: boolean;
  toast: QualityToast | null;
  /** Frames per second over the last half second (the readout). */
  fps: number;
  /** Render scale of the race (the readout shows it below 100 %). */
  scale: number;
}

const forced = urlQuality();

export const useAutoQuality = create<AutoState>(() => ({
  setting: forced ? forced : cache.setting,
  frameRate: cache.frameRate,
  adjustRes: cache.adjustRes,
  tier: useUi.getState().quality,
  source: forced ? 'url' : cache.setting !== 'auto' ? 'user' : cache.source,
  capped: false,
  refreshHz: cache.refreshHz,
  gpu: 'unknown',
  software: false,
  pendingTier: null,
  tested: null,
  probing: false,
  toast: null,
  fps: 0,
  scale: 1,
}));

const log: string[] = [];
function note(line: string): void {
  console.info(`[quality] ${line}`);
  log.push(`${new Date().toISOString().slice(11, 19)} ${line}`);
  if (log.length > 60) log.shift();
}

function inRace(): boolean {
  const s = useUi.getState().screen;
  return s === 'race' || s === 'results';
}

/** Apply a tier now (outside a race) or queue it for the next race. */
function applyTier(t: QualityTier, src: TierSource): void {
  if (forced) return;
  if (inRace()) {
    useAutoQuality.setState({ pendingTier: t, source: src });
    return;
  }
  useAutoQuality.setState({ pendingTier: null, tier: t, source: src });
  if (useUi.getState().quality !== t) setQualityTier(t, src === 'user' ? 'user' : src === 'probe' ? 'probe' : 'auto');
}

function refreshCap(): void {
  const s = useAutoQuality.getState();
  const capped = s.frameRate === '30' || (s.frameRate === 'auto' && (cache.autoCap || profile().frameCap === 30));
  if (capped !== s.capped) useAutoQuality.setState({ capped });
}

// ---- startup: cached result first (no GL needed), then the prior on the page's own context -----------

if (!forced && typeof window !== 'undefined') {
  if (cache.setting !== 'auto') setQualityTier(cache.setting, 'user');
  // Auto with a remembered result: start there (the renderer check below may still lower it). With
  // nothing remembered: Medium until the prior has seen the GPU (High is never the first frame).
  else setQualityTier(cache.tier ?? 'medium', 'auto');
  useAutoQuality.setState({ tier: useUi.getState().quality });
}
refreshCap();

let priorResult: Prior | null = null;
let rendererHash = '';

/** The page's renderer exists (Canvas onCreated, before the first frame): the prior. */
export function onRendererReady(gl: WebGLRenderer): void {
  if (priorResult) return;
  const ctx = gl.getContext();
  let renderer = '';
  const override = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('gpu') : null;
  if (override) renderer = override;
  else {
    try {
      const ext = ctx.getExtension('WEBGL_debug_renderer_info');
      renderer = String(ctx.getParameter(ext ? ext.UNMASKED_RENDERER_WEBGL : ctx.RENDERER) ?? '');
    } catch { renderer = ''; }
  }
  const nav = navigator as Navigator & { deviceMemory?: number };
  priorResult = prior({ renderer, deviceMemory: nav.deviceMemory, cores: nav.hardwareConcurrency });
  rendererHash = localHash(renderer);
  const sc = screenClass(innerWidth, innerHeight, devicePixelRatio || 1);
  useAutoQuality.setState({ gpu: priorResult.gpu, software: priorResult.software });
  note(`prior: ${priorResult.tier} (${priorResult.reason}; family ${priorResult.gpu})`);
  // a different GPU or screen, or a new probe table: forget the old probe
  if (cache.rendererHash !== rendererHash || cache.screenClass !== sc || cache.probeTable !== PROBE_TABLE_VERSION) {
    if (cache.rendererHash && cache.rendererHash !== rendererHash) note('GPU changed: the lobby probes again');
    cache.probe = null;
    cache.probeFor = null;
    if (cache.rendererHash !== rendererHash) { cache.tier = null; cache.races = []; cache.changes = []; cache.lockUntil = 0; cache.autoCap = false; }
    // a new table comes with a new display-rate estimate: measure the display again too
    if (cache.probeTable !== PROBE_TABLE_VERSION) cache.refreshHz = null;
    cache.rendererHash = rendererHash;
    cache.screenClass = sc;
    cache.probeTable = PROBE_TABLE_VERSION;
  }
  if (priorResult.software && cache.frameRate === 'auto') cache.autoCap = true;
  if (useAutoQuality.getState().refreshHz !== cache.refreshHz) useAutoQuality.setState({ refreshHz: cache.refreshHz });
  save();
  refreshCap();
  if (forced || cache.setting !== 'auto') return;
  // the prior only caps: a remembered Auto result above it stays only if a probe of THIS GPU made it
  const rank = (t: QualityTier) => TIER_ORDER.indexOf(t);
  const cur = cache.tier;
  if (!cur || (rank(cur) > rank(priorResult.tier) && !cache.probe) || priorResult.software) {
    // ...but never below the tier the last race on this GPU measured clean (races are kept for the same GPU)
    const t = priorResult.software ? priorResult.tier : atLeastClean(priorResult.tier, cache.races);
    cache.tier = t;
    cache.source = t === priorResult.tier ? 'prior' : 'auto';
    if (t !== priorResult.tier) note(`prior says ${priorResult.tier}; keeping ${t} (the last race on ${t} was clean)`);
    save();
  }
  applyTier(cache.tier!, cache.source);
}

// ---- the lobby probe ---------------------------------------------------------------------------------

/** Should the lobby probe run now? */
const probeFlag = typeof location !== 'undefined' && new URLSearchParams(location.search).get('probe') === '1';

export function probeNeeded(): boolean {
  // ?probe=1 (calibration): probe every lobby, whatever the setting; a forced tier is not changed by it
  if (probeFlag) return typeof document === 'undefined' || document.visibilityState === 'visible';
  if (forced || cache.setting !== 'auto' || !priorResult || priorResult.software) return false;
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return false;
  if (cache.probeFor) return true;
  if (!cache.probe) return true;
  return Date.now() - cache.probe.at > PROBE_MAX_AGE_MS;
}

export function setProbing(on: boolean): void {
  useAutoQuality.setState({ probing: on });
}

/** The probe's verdict (in the lobby). */
export function applyProbe(fit: ProbeFit, cpu: number | null, probeTier: QualityTier, v: ProbeVerdict, aborted: boolean): void {
  cache.probe = { a: +fit.a.toFixed(3), b: +fit.b.toFixed(3), cpu, tier: probeTier, at: Date.now(), verdict: v.tier, ultraFits: v.ultraFits, probe10: v.probe10 };
  const want = cache.probeFor;
  cache.probeFor = null;
  const rank = (t: QualityTier) => TIER_ORDER.indexOf(t);
  const fmt = (o: Record<string, number>) => Object.entries(o).map(([k, x]) => `${k} ${x.toFixed(1)}`).join(', ');
  note(`probe (${probeTier}${aborted ? ', aborted early' : ''}): a ${fit.a.toFixed(2)} ms + b ${fit.b.toFixed(2)} ms/MP, cpu ${cpu ?? '-'} ms, ${v.slowness}x the calibration Mac -> ${v.tier}; predicted ${fmt(v.pred)} of ${v.budgetMs.toFixed(1)} ms`);
  if (cache.setting !== 'auto' || forced) { save(); return; }
  const cur = cache.tier ?? useUi.getState().quality;
  if (want) {
    // a promotion: only when the prediction fits the next tier (ULTRA needs the extra headroom)
    const fits = want === 'ultra' ? v.ultraFits : rank(v.tier) >= rank(want);
    if (fits) {
      const n = cache.raceNo;
      const d = withFlipLock(learnState(), 1, n, { tier: want, why: 'the probe confirms the next tier fits' });
      if (d.lockUntil) cache.lockUntil = d.lockUntil;
      if (d.tier) {
        cache.changes.push({ dir: 1, n });
        cache.tier = d.tier;
        cache.source = 'auto';
        save();
        applyTier(d.tier, 'auto');
        toast({ text: 'This computer handles more: Graphics raised to ', strong: label(d.tier), after: '.', undo: { kind: 'tier', tier: cur } });
        return;
      }
    }
    save();
    return;
  }
  // the clean floor: a probe never takes Auto below the tier the last race measured clean, whatever set the
  // tier before (the prior, an older probe, Auto): a 2-second probe is a guess, a race is a measurement,
  // and the races demote if it turns out too much
  const t = atLeastClean(v.tier, cache.races);
  if (t !== v.tier) {
    note(`probe says ${v.tier}; keeping ${t} (the last race on ${t} was clean)`);
    cache.tier = t;
    cache.source = 'auto';
    save();
    if (t !== cur) applyTier(t, 'auto');
    return;
  }
  cache.tier = v.tier;
  cache.source = 'probe';
  save();
  useAutoQuality.setState({ tested: v.tier });
  if (v.tier !== cur) applyTier(v.tier, 'probe');
}

// ---- refresh rate ----------------------------------------------------------------------------------------

/** Lobby frames (light scene): re-estimate the display rate (Energy Saver can change it). */
const recentHz: number[] = [];

export function noteRefresh(intervals: readonly number[]): void {
  const est = estimateRefresh(intervals);
  if (!est) return;
  // a busy lobby frame can only make the display look SLOWER, never faster: take the highest of the
  // last 3 estimates, so a slower rate (Energy Saver, Low Power Mode) needs 3 windows in a row
  recentHz.push(est);
  if (recentHz.length > 3) recentHz.shift();
  const hz = cache.refreshHz && recentHz.length < 3 ? Math.max(cache.refreshHz, ...recentHz) : Math.max(...recentHz);
  if (hz !== cache.refreshHz) {
    note(`display ${hz} Hz`);
    cache.refreshHz = hz;
    save();
  }
  if (useAutoQuality.getState().refreshHz !== hz) useAutoQuality.setState({ refreshHz: hz });
}

export function refreshHz(): number {
  return useAutoQuality.getState().refreshHz ?? 60;
}

/** The controller's target frame time (ms). */
export function targetFrameMs(): number {
  const s = useAutoQuality.getState();
  if (s.capped) return 1000 / 30;
  return 1000 / Math.min(60, s.refreshHz ?? 60);
}

// ---- the player's settings ---------------------------------------------------------------------------

export const TIER_LABEL: Record<QualityTier, string> = { low: 'Low', medium: 'Medium', high: 'High', ultra: 'Ultra' };
const label = (t: QualityTier) => TIER_LABEL[t];

/** The Graphics buttons. A pick pins the tier; Auto returns to this device's own result. */
export function setQualitySetting(s: QualitySetting): void {
  if (forced) return;
  cache.setting = s;
  save();
  useAutoQuality.setState({ setting: s, tested: null });
  if (s === 'auto') {
    applyTier(cache.tier ?? priorResult?.tier ?? 'medium', cache.source === 'user' ? 'auto' : cache.source);
    note('setting: Auto');
  } else {
    applyTier(s, 'user');
    note(`setting: ${s} (pinned)`);
  }
}

export function setFrameRate(f: FrameRateSetting): void {
  cache.frameRate = f;
  if (f !== 'auto') cache.autoCap = false;
  save();
  useAutoQuality.setState({ frameRate: f });
  refreshCap();
}

export function setAdjustRes(on: boolean): void {
  cache.adjustRes = on;
  save();
  useAutoQuality.setState({ adjustRes: on });
}

// ---- toasts ---------------------------------------------------------------------------------------------

let toastId = 0;
function toast(t: Omit<QualityToast, 'id'>): void {
  useAutoQuality.setState({ toast: { ...t, id: ++toastId } });
}

export function dismissToast(): void {
  useAutoQuality.setState({ toast: null });
}

/** Undo: the previous tier becomes the player's own pick (or the frame rate goes back to 60). */
export function undoToast(): void {
  const t = useAutoQuality.getState().toast;
  if (!t?.undo) return dismissToast();
  if (t.undo.kind === 'tier') setQualitySetting(t.undo.tier);
  else setFrameRate('60');
  dismissToast();
}

// ---- between races ------------------------------------------------------------------------------------

function learnState() {
  return {
    tier: cache.tier ?? useUi.getState().quality,
    races: cache.races,
    changes: cache.changes,
    lockUntil: cache.lockUntil,
    capAllowed: cache.frameRate === 'auto' && !cache.autoCap,
  };
}

export interface RaceSummary {
  tier: QualityTier;
  missPct: number;
  rungMax: number;
  rungP50: number;
  deepShare: number;
  atBottom: boolean;
  frames: number;
  scaleEnd: number;
  /** 90th percentile frame interval at full quality (ms), display refresh (Hz), the 30 fps cap. */
  p90Ms: number;
  hz: number;
  capped: boolean;
}

let lastSummary: RaceSummary | null = null;
/** The running race's summary (the controller registers it), for a report sent before its end is seen. */
let liveSummary: (() => RaceSummary) | null = null;
export function setLiveSummary(fn: (() => RaceSummary) | null): void {
  liveSummary = fn;
}

/** The race is over (the controller's summary). Auto may change the tier or the cap for the next race. */
export function raceFinished(sum: RaceSummary): void {
  lastSummary = sum;
  if (sum.frames < 600) return;
  cache.raceNo++;
  const rec: RaceRecord = {
    tier: sum.tier, missPct: +sum.missPct.toFixed(2), rungMax: sum.rungMax, rungP50: sum.rungP50, deepShare: +sum.deepShare.toFixed(3),
    atBottom: sum.atBottom, n: cache.raceNo, p90Ms: sum.p90Ms, hz: sum.hz, capped: sum.capped,
  };
  cache.races.push(rec);
  if (cache.races.length > 6) cache.races.shift();
  if (cache.changes.length > 10) cache.changes.shift();
  note(`race ${cache.raceNo} on ${sum.tier}: miss ${rec.missPct} %, rung max ${rec.rungMax}, p50 ${rec.rungP50}, deep ${Math.round(rec.deepShare * 100)} %, p90 ${rec.p90Ms} ms at ${rec.hz} Hz`);
  if (forced || cache.setting !== 'auto' || sum.tier !== (cache.tier ?? sum.tier)) { save(); return; }
  const d = decideAfterRace(learnState());
  if (d.lockUntil) cache.lockUntil = d.lockUntil;
  if (d.cap) {
    cache.autoCap = true;
    save();
    refreshCap();
    note(`frame rate 30 (${d.why})`);
    toast({ text: 'Frame rate set to 30 for steadier racing on this computer.', undo: { kind: 'cap' } });
    return;
  }
  if (d.tier) {
    const from = cache.tier ?? sum.tier;
    const dir = TIER_ORDER.indexOf(d.tier) > TIER_ORDER.indexOf(from) ? 1 : -1;
    cache.changes.push({ dir, n: cache.raceNo });
    cache.tier = d.tier;
    cache.source = 'auto';
    save();
    note(`Auto: ${from} -> ${d.tier} (${d.why})`);
    applyTier(d.tier, 'auto');
    if (dir > 0) toast({ text: 'This computer handles more: Graphics raised to ', strong: label(d.tier), after: '.', undo: { kind: 'tier', tier: from } });
    else toast({ text: 'Graphics lowered to ', strong: label(d.tier), after: ' to keep your races smooth. Change it in Settings.', undo: { kind: 'tier', tier: from } });
    return;
  }
  if (d.probeFor) {
    cache.probeFor = d.probeFor;
    note(`Auto: re-probe for ${d.probeFor} (${d.why})`);
  } else if (d.why) note(d.why);
  save();
}

// a tier picked during a race applies when the race is over (the lobby) or the next race is built
let lastKey = useUi.getState().raceKey;
useUi.subscribe((s) => {
  const keyChanged = s.raceKey !== lastKey;
  lastKey = s.raceKey;
  const p = useAutoQuality.getState().pendingTier;
  if (p && (keyChanged || s.screen === 'lobby' || s.screen === 'start')) {
    useAutoQuality.setState({ pendingTier: null, tier: p });
    if (s.quality !== p) setQualityTier(p, useAutoQuality.getState().source === 'user' ? 'user' : 'auto');
  }
  if (s.quality !== useAutoQuality.getState().tier && !useAutoQuality.getState().pendingTier) useAutoQuality.setState({ tier: s.quality });
});

// ---- telemetry (aggregate buckets only) -----------------------------------------------------------------

export function reportFields(): Record<string, number | string> {
  const s = useAutoQuality.getState();
  const nav = typeof navigator !== 'undefined' ? (navigator as Navigator & { deviceMemory?: number }) : null;
  const out: Record<string, number | string> = {
    src: s.source === 'url' ? 'url' : s.source === 'user' ? 'user' : 'auto',
    gpu: s.gpu,
    cap: s.capped ? 30 : 0,
  };
  if (s.refreshHz) out.hz = s.refreshHz >= 165 ? 165 : ([30, 60, 75, 90, 120, 144, 165].reduce((a, b) => (Math.abs(b - s.refreshHz!) < Math.abs(a - s.refreshHz!) ? b : a), 60));
  const sum = liveSummary?.() ?? lastSummary;
  if (sum && sum.frames > 0) {
    out.rungMax = sum.rungMax;
    out.rungP50 = sum.rungP50;
    out.deep = sum.deepShare > 0.4 || sum.atBottom ? 1 : 0;
    out.scale10 = Math.round(sum.scaleEnd * 10);
    out.missPct = Math.round(sum.missPct);
  }
  if (cache.probe) out.probe10 = Math.round(cache.probe.probe10 / 5) * 5;
  if (nav?.deviceMemory) out.mem = Math.round(nav.deviceMemory);
  if (nav?.hardwareConcurrency) out.cores = Math.min(16, nav.hardwareConcurrency);
  return out;
}

// ---- debug ------------------------------------------------------------------------------------------------

/** Tiers the canvas has drawn frames with, in order (the harness checks a weak machine never drew High). */
const tiersDrawn: { tier: QualityTier; at: number; screen: string }[] = [];
export function noteFrameTier(): void {
  const q = useUi.getState().quality;
  const last = tiersDrawn[tiersDrawn.length - 1];
  if (!last || last.tier !== q) tiersDrawn.push({ tier: q, at: Math.round(performance.now()), screen: useUi.getState().screen });
}

// ---- the LOW asset set after Auto moves to LOW -----------------------------------------------------------

/**
 * The page's models were fetched on another tier (render/assets.ts picks the LOW set at fetch time and the
 * model caches keep what they got): a LOW reached by Auto would still draw the MEDIUM models (862k
 * triangles against the LOW set's 467k on Glacier). Frames drawn on another tier mean that tier's models
 * were loaded. One reload per tab brings the LOW set; the lobby calls it at a safe moment (RacePrep.tsx).
 */
const LOW_RELOAD_KEY = 'sealRace.perf.lowReload';
const RELOAD_TOAST_KEY = 'sealRace.perf.reloadToast';

export function lowAssetsReloadDue(): boolean {
  if (forced || cache.setting !== 'auto' || typeof sessionStorage === 'undefined') return false;
  if (useUi.getState().quality !== 'low' || useAutoQuality.getState().pendingTier) return false;
  if (!tiersDrawn.some((t) => t.tier !== 'low')) return false;
  try { return !sessionStorage.getItem(LOW_RELOAD_KEY); } catch { return false; }
}

export function reloadForLowAssets(): void {
  try {
    sessionStorage.setItem(LOW_RELOAD_KEY, '1');
    const t = useAutoQuality.getState().toast;
    if (t) sessionStorage.setItem(RELOAD_TOAST_KEY, JSON.stringify(t));
  } catch { return; }
  note('reload: LOW asset set');
  save();
  location.reload();
}

// the toast shown before the reload is shown again after it
if (typeof sessionStorage !== 'undefined') {
  try {
    const raw = sessionStorage.getItem(RELOAD_TOAST_KEY);
    if (raw) {
      sessionStorage.removeItem(RELOAD_TOAST_KEY);
      const t = JSON.parse(raw) as QualityToast;
      useAutoQuality.setState({ toast: { ...t, id: ++toastId } });
    }
  } catch { /* none */ }
}

export function autoDebug(): Record<string, unknown> {
  return {
    screen: useUi.getState().screen,
    tiersDrawn: tiersDrawn.slice(),
    ...useAutoQuality.getState(),
    toast: useAutoQuality.getState().toast?.text ?? null,
    prior: priorResult,
    cache: { ...cache, rendererHash: cache.rendererHash ? '(local)' : '' },
    log: log.slice(),
    canvasDpr: tierDpr(tierProfile(useUi.getState().quality)),
  };
}

export function familyOf(renderer: string): GpuClass {
  return gpuFamily(renderer);
}
