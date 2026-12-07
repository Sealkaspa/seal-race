/**
 * Mini live DAG beside the boost ring: while the player boosts, a small
 * block graph builds at Kaspa's 10 blocks per second, the same structure as
 * the 3-D DAG trail (fx/dagTrail.ts): a row every 0.2 s of 1-3 teal blocks
 * with gold edges, each linked to 2-3 blocks of the row before it, newest at
 * the top and brightest, older rows spreading wider and fading. When the
 * boost ends it shrinks away over 0.5 s.
 *
 * Everything is read from the sim each frame (boostTicksLeft / boostTicksTotal);
 * the counter is floor(elapsedTicks * 10 / TICK_HZ). Rows, slots
 * and parents are seeded by (race seed, seat, boost start tick, row), so a
 * boost always draws the same graph. Drawn on a 2-D canvas from
 * requestAnimationFrame: no React renders, and nothing is drawn while idle.
 */
import { useEffect, useRef } from 'react';
import { RULES, TICK_HZ } from '../game/sim';
import { PLAYER_SEAT, getRunner } from '../game/loop';
import { profile } from '../render/look/quality';

/** Kaspa's block rate, which the trail mirrors. */
export const DAG_BLOCKS_PER_S = 10;
const ROW_TICKS = Math.round(TICK_HZ * 0.2);
/** Rows on screen at once; older ones fade out at the bottom. */
const VISIBLE_ROWS = 7;
const SHRINK_S = 0.5;

const W = 92; // graph canvas, CSS px
const H = 80;
const TOP = 7;
const ROW_SP = (H - TOP - 5) / (VISIBLE_ROWS - 1);

interface Row { slots: number[]; parents: number[][] }

function hash(...n: number[]): number {
  let h = 0x9e3779b1;
  for (const v of n) { h = Math.imul(h ^ (v | 0), 0x85ebca6b); h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35); h ^= h >>> 16; }
  return h >>> 0;
}
function rand(seed: number): () => number {
  let s = seed || 1;
  return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
}

/** Row k of the boost (seeded): 1-3 slots in [-1, 1] and each block's parents in row k-1. */
function makeRow(key: number, k: number, prevCount: number): Row {
  const r = rand(hash(key, k));
  const n = 1 + Math.floor(r() * 3);
  const slots: number[] = [];
  for (let i = 0; i < n; i++) slots.push(n === 1 ? (r() - 0.5) * 0.5 : -0.9 + (1.8 * i) / (n - 1) + (r() - 0.5) * 0.35);
  const parents = slots.map(() => {
    if (k === 0 || prevCount === 0) return [];
    const want = Math.min(prevCount, 2 + Math.floor(r() * 2));
    const pool = Array.from({ length: prevCount }, (_, i) => i);
    for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [pool[i], pool[j]] = [pool[j]!, pool[i]!]; }
    return pool.slice(0, want);
  });
  return { slots, parents };
}

const TEAL = { fill: '#70c7ba', hi: '#c9fff6', edge: '#ffc56b', line: '79, 240, 220' };
const GOLD = { fill: '#ffc56b', hi: '#fff1cf', edge: '#fff6e0', line: '255, 197, 107' };

/** Blur of the newest blocks' glow, in device pixels (a canvas shadowBlur, which ignores the transform). */
const GLOW_BLUR = 6;
/** Margin round a glow sprite: the blur reaches about 1.5× shadowBlur past the block's edge. */
const GLOW_PAD = 12;

/**
 * The newest row's glow, drawn once per colour, block size and pixel ratio into a small canvas and then
 * stamped with drawImage. It is the same canvas shadow the blocks used to draw every frame (a Gaussian
 * blur per block per frame, the costly part of this widget), so it looks the same.
 */
const glowSprites = new Map<string, HTMLCanvasElement>();
function glowSprite(line: string, size: number, dpr: number): HTMLCanvasElement {
  const key = `${line}|${size}|${dpr}`;
  let c = glowSprites.get(key);
  if (c) return c;
  const px = size * dpr;
  const dim = Math.ceil(px + GLOW_PAD * 2);
  c = document.createElement('canvas');
  c.width = c.height = dim;
  const g = c.getContext('2d')!;
  // the block is drawn far outside the canvas and only its shadow is offset back in (offsets and blur are
  // in device pixels, like the original's)
  const off = dim * 4;
  g.shadowColor = `rgba(${line}, 0.9)`;
  g.shadowBlur = GLOW_BLUR;
  g.shadowOffsetX = off;
  g.fillStyle = '#000';
  g.beginPath();
  g.roundRect(dim / 2 - px / 2 - off, dim / 2 - px / 2, px, px, 1.2 * dpr);
  g.fill();
  if (glowSprites.size > 64) glowSprites.clear();
  glowSprites.set(key, c);
  return c;
}

export function MiniDag() {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const count = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const cv = canvas.current!;
    const ctx = cv.getContext('2d')!;
    let dpr = 0;
    let raf = 0;
    let key = -1;
    let rows: Row[] = [];
    let elapsed = 0;
    let gold = false;
    let shrinkAt = 0; // performance.now() when the boost ended, 0 = not shrinking
    let shown = false;
    let lastCount = -1;
    // what is on screen now: style and canvas are written only when these change
    let styled = false; // transform / opacity set by the shrink
    let lastGold = '';
    let drawnAt = -1;
    let drawnKey = -1;
    let drawnT = 0;

    const rowAt = (k: number): Row => {
      while (rows.length <= k) rows.push(makeRow(key, rows.length, rows[rows.length - 1]?.slots.length ?? 0));
      return rows[k]!;
    };

    const draw = () => {
      const d = Math.min(2, window.devicePixelRatio || 1);
      if (d !== dpr) { dpr = d; cv.width = Math.round(W * d); cv.height = Math.round(H * d); }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const c = gold ? GOLD : TEAL;
      const born = Math.floor(elapsed / ROW_TICKS) + 1;
      const first = Math.max(0, born - VISIBLE_ROWS - 1);
      // block positions per row on screen
      const pos = new Map<number, { x: number; y: number; a: number; s: number }[]>();
      for (let k = first; k < born; k++) {
        const age = (elapsed - k * ROW_TICKS) / ROW_TICKS; // in rows, 0 = just born
        const y = TOP + age * ROW_SP;
        const a = Math.min(1, age / 0.35 + 0.15) * Math.max(0, 1 - Math.max(0, age - (VISIBLE_ROWS - 2.5)) / 2);
        const spread = Math.min(W / 2 - 7, 13 + age * 8);
        const s = Math.max(3.2, 6.2 - age * 0.45);
        pos.set(k, rowAt(k).slots.map((sl) => ({ x: W / 2 + sl * spread, y, a, s })));
      }
      // links first (to the older row below), glowing
      ctx.lineCap = 'round';
      for (let k = first + 1; k < born; k++) {
        const here = pos.get(k)!;
        const below = pos.get(k - 1);
        if (!below) continue;
        rowAt(k).parents.forEach((ps, i) => {
          const b = here[i]!;
          for (const p of ps) {
            const o = below[p];
            if (!o) continue;
            const a = Math.min(b.a, o.a);
            ctx.strokeStyle = `rgba(${c.line}, ${(0.22 * a).toFixed(3)})`;
            ctx.lineWidth = 2.6;
            ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(o.x, o.y); ctx.stroke();
            ctx.strokeStyle = `rgba(${c.line}, ${(0.75 * a).toFixed(3)})`;
            ctx.lineWidth = 0.8;
            ctx.beginPath(); ctx.moveTo(b.x, b.y); ctx.lineTo(o.x, o.y); ctx.stroke();
          }
        });
      }
      // blocks: rounded squares, gold edge, newest row brightest
      for (let k = first; k < born; k++) {
        const newest = k === born - 1;
        for (const b of pos.get(k)!) {
          if (b.a <= 0.01) continue;
          ctx.globalAlpha = b.a;
          const h = b.s / 2;
          if (newest) {
            // the glow under the block (pre-drawn; sizes snap to 1/20 px, too small a step to see)
            const sz = Math.round(b.s * 20) / 20;
            const spr = glowSprite(c.line, sz, dpr);
            const half = spr.width / dpr / 2;
            ctx.drawImage(spr, b.x - half, b.y - half, spr.width / dpr, spr.height / dpr);
          }
          ctx.fillStyle = newest ? c.hi : c.fill;
          ctx.beginPath(); ctx.roundRect(b.x - h, b.y - h, b.s, b.s, 1.2); ctx.fill();
          ctx.strokeStyle = c.edge;
          ctx.lineWidth = 0.9;
          ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;
    };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const el = wrap.current;
      const r = getRunner();
      const me = r?.state.seals[PLAYER_SEAT];
      if (!el || !r || !me) return;
      const left = me.boostTicksLeft;
      const total = Math.max(1, me.boostTicksTotal, me.boostTicksLeft);
      if (left > 0) {
        const startTick = r.state.tick - (total - left);
        const k = hash(r.config.seed, PLAYER_SEAT, startTick, 0);
        if (k !== key) { key = k; rows = []; }
        elapsed = Math.max(0, total - left + (r.running ? r.alphaHint : 0));
        gold = false;
        shrinkAt = 0;
        if (!shown) { shown = true; el.classList.add('on'); }
        if (styled) { styled = false; el.style.transform = ''; el.style.opacity = ''; }
        const g = gold ? '1' : '';
        if (g !== lastGold) { el.dataset.gold = g; lastGold = g; }
        const n = Math.floor((elapsed * DAG_BLOCKS_PER_S) / TICK_HZ);
        if (n !== lastCount && count.current) { count.current.textContent = `+${n}`; lastCount = n; }
        // paused (menu) or the same moment again: the canvas already shows it
        // the quality profile may throttle this non-critical widget (hudHz, LOW: 10 a second; 0 = every frame)
        const hz = profile().hudHz;
        const now = performance.now();
        const due = hz <= 0 || now - drawnT >= 1000 / hz || key !== drawnKey;
        if (due && (elapsed !== drawnAt || key !== drawnKey || Math.min(2, window.devicePixelRatio || 1) !== dpr)) {
          drawnT = now;
          drawnAt = elapsed;
          drawnKey = key;
          draw();
        }
        return;
      }
      if (!shown) return;
      // boost over: shrink the last graph away
      const now = performance.now();
      if (!shrinkAt) shrinkAt = now;
      const t = Math.min(1, (now - shrinkAt) / (SHRINK_S * 1000));
      const e = t * t;
      el.style.transform = `scale(${(1 - 0.85 * e).toFixed(3)})`;
      el.style.opacity = (1 - e).toFixed(3);
      styled = true;
      if (t >= 1) { shown = false; styled = false; key = -1; lastCount = -1; drawnAt = -1; el.classList.remove('on'); el.style.transform = ''; el.style.opacity = ''; }
    };
    loop();
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div ref={wrap} className="mini-dag" aria-hidden>
      <canvas ref={canvas} style={{ width: W, height: H }} />
      <div className="md-text">
        <span className="md-count"><span ref={count}>+0</span></span>
        <span className="md-unit">blocks</span>
      </div>
      <div className="md-cap">Kaspa · {DAG_BLOCKS_PER_S} blocks/s</div>
    </div>
  );
}
