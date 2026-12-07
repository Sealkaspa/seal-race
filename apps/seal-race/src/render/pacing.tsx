/**
 * Frame pacing and the frame meter.
 *
 * The 30 fps mode: the Canvas runs with frameloop 'never' (App.tsx) and this driver advances it on
 * every Nth vsync, N = round(refresh / 30): 60 Hz -> 2, 120 -> 4, 144 -> 5 (28.8 fps), 75 -> 2
 * (37.5 fps). It counts vsyncs, never milliseconds, so the spacing is even; a frame that misses its
 * vsync lands one vsync later and the counter never tries to catch up. The sim stays at 60 Hz: the
 * race loop drains 2 ticks per frame, and key presses are timestamped onto their own tick
 * (game/input.ts, game/loop.ts, net/netRunner.ts).
 *
 * The meter (both scenes, always): frame intervals for the FPS readout, the display-rate estimate in
 * the lobby (Energy Saver and Low Power Mode change it), and the test hook `__quality.frames()`.
 */
import { useEffect, useRef } from 'react';
import { advance, useFrame, useThree } from '@react-three/fiber';
import { useUi } from '../store';
import { noteFrameTier, noteRefresh, useAutoQuality } from './quality/auto';
import { vsyncDivisor } from './quality/pacingModel.ts';


/** Intervals between rendered frames (ms), newest last (the harness reads them). */
const frameLog: number[] = [];
/** Raw vsync intervals while the driver runs (ms). */
const vsyncLog: number[] = [];

export function pacingDebug(): { frames: number[]; vsync: number[] } {
  return { frames: frameLog.splice(0), vsync: vsyncLog.slice(-240) };
}

/** The meter and, with the cap on, the driver. Mounted inside the Canvas (App.tsx), beside both scenes. */
export function FramePacer({ paused = false }: { paused?: boolean }) {
  const get = useThree((s) => s.get);
  const capped = useAutoQuality((s) => s.capped);
  const m = useRef({ last: 0, acc: 0, n: 0, lobby: [] as number[] });
  // a Shop/Leaderboard page covers the lobby: the 30 fps driver stops advancing too
  const pausedRef = useRef(paused);
  pausedRef.current = paused;

  // the meter: before every other frame callback
  useFrame(() => {
    const s = m.current;
    noteFrameTier();
    const now = performance.now();
    const dt = s.last ? now - s.last : 0;
    s.last = now;
    if (!dt || dt > 1000) return;
    frameLog.push(dt);
    if (frameLog.length > 4000) frameLog.splice(0, 2000);
    s.acc += dt;
    s.n++;
    if (s.acc >= 500) {
      const fps = Math.round((s.n * 1000) / s.acc);
      s.acc = 0;
      s.n = 0;
      if (useAutoQuality.getState().fps !== fps) useAutoQuality.setState({ fps });
    }
    // display rate: from the lobby's own frames when every vsync is drawn (the driver measures it when capped)
    if (!useAutoQuality.getState().capped && useUi.getState().screen === 'lobby' && dt < 250) {
      s.lobby.push(dt);
      if (s.lobby.length >= 180) { noteRefresh(s.lobby); s.lobby = []; }
    }
  }, -2000);

  // the 30 fps driver
  useEffect(() => {
    if (!capped) return;
    let raf = 0;
    let k = 0;
    let first = true;
    let lastV = 0;
    const tick = (ts: number) => {
      raf = requestAnimationFrame(tick);
      if (lastV) {
        vsyncLog.push(ts - lastV);
        if (vsyncLog.length > 600) vsyncLog.splice(0, 300);
        if (vsyncLog.length % 120 === 0) noteRefresh(vsyncLog.slice(-120));
      }
      lastV = ts;
      const div = vsyncDivisor(useAutoQuality.getState().refreshHz ?? 60, 30);
      if (++k < div) return;
      k = 0;
      const state = get();
      if (state.frameloop !== 'never' || pausedRef.current) return;
      // R3F's 'never' clock starts at 0: give the first frame a normal delta
      if (first) { state.clock.elapsedTime = ts / 1000 - 1 / 30; first = false; }
      advance(ts / 1000, true, state);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [capped, get]);

  return null;
}
