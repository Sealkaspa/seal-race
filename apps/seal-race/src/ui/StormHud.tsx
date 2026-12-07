/**
 * Final sprint DAG storm, the HUD:
 *  - the storm grade: a violet-teal soft-light wash at the screen edges, eased in by CSS (no milky
 *    veil: soft-light keeps the contrast, and the centre stays clear);
 *  - "DAG STORM · 0:15" banner with pulse rings when it starts, then a small timer chip;
 *  - receivers: a gold "+1 BOOST" toast by the boost gauge (the gauge flashes gold, Hud.tsx);
 *    a seal that was already full: "Storm charge: you were full";
 *  - the front half: a small hint that the trailing racers got +1 boost.
 * State from ui/stormStore.ts; the timer polls the sim at most 10 times a second and writes only on change.
 */
import { useEffect, useRef, useState } from 'react';
import { RULES, TICK_HZ } from '../game/sim';
import { getRunner } from '../game/loop';
import { useStorm } from './stormStore';

/** How long the big banner shows before it shrinks to the chip (ms). */
const BANNER_MS = 2800;
const TOAST_MS = 2200;
const HINT_MS = 4500;

function fmt(s: number): string {
  const c = Math.max(0, Math.ceil(s));
  return `0:${String(c).padStart(2, '0')}`;
}

export function StormHud() {
  const active = useStorm((s) => s.active);
  const role = useStorm((s) => s.role);
  const startedAt = useStorm((s) => s.startedAt);
  const gainAt = useStorm((s) => s.gainAt);
  const [, force] = useState(0);
  const timer = useRef<HTMLSpanElement>(null);
  const chipTimer = useRef<HTMLSpanElement>(null);

  // phase changes (banner -> chip, toast and hint end) re-render once each
  useEffect(() => {
    if (!startedAt) return;
    const ids = [BANNER_MS, HINT_MS].map((ms) => window.setTimeout(() => force((x) => x + 1), Math.max(0, startedAt + ms - performance.now()) + 20));
    return () => ids.forEach((i) => window.clearTimeout(i));
  }, [startedAt]);
  useEffect(() => {
    if (!gainAt) return;
    const id = window.setTimeout(() => force((x) => x + 1), Math.max(0, gainAt + TOAST_MS - performance.now()) + 20);
    return () => window.clearTimeout(id);
  }, [gainAt]);

  // the seconds left, written straight into the text nodes
  useEffect(() => {
    if (!active) return;
    let raf = 0, last = '', at = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - at < 100) return;
      at = now;
      const st = getRunner()?.state;
      if (!st || st.stormTick < 0) return;
      const txt = fmt((st.stormTick + RULES.STORM_TICKS - st.tick) / TICK_HZ);
      if (txt === last) return;
      last = txt;
      if (timer.current) timer.current.textContent = txt;
      if (chipTimer.current) chipTimer.current.textContent = txt;
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [active]);

  const now = performance.now();
  const banner = active && now - startedAt < BANNER_MS;
  const toast = gainAt > 0 && now - gainAt < TOAST_MS;
  const hint = active && now - startedAt < HINT_MS && (role === 'front' || role === 'full');
  return (
    <>
      <div className={`storm-grade ${active ? 'on' : ''}`} aria-hidden />
      {banner && (
        <div className="storm-banner" role="status">
          <span className="ring r1" aria-hidden /><span className="ring r2" aria-hidden /><span className="ring r3" aria-hidden />
          <div className="pill"><b>DAG STORM</b><i>·</i><span ref={timer} className="t">{fmt(RULES.STORM_TICKS / TICK_HZ)}</span></div>
          <div className="sub">Final sprint · every trail burns brighter</div>
        </div>
      )}
      {active && !banner && (
        <div className="storm-chip hud-panel" aria-label="DAG storm time left">
          <span className="dot" aria-hidden /><b>DAG STORM</b><span ref={chipTimer} className="t">{fmt(RULES.STORM_TICKS / TICK_HZ)}</span>
        </div>
      )}
      {toast && <div className="storm-toast">+1 BOOST</div>}
      {hint && (
        <div className="storm-hint hud-panel">
          <span className="k">DAG storm</span>
          {role === 'full' ? 'Storm charge lost: your boost was already full' : 'Storm: trailing racers got +1 boost'}
        </div>
      )}
    </>
  );
}
