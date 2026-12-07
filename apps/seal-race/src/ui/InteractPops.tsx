/**
 * HUD for the interaction pack: short pops ("-1/3 charge", "Revenge!", "Train streak ×N", "Thanks for
 * the ride!") pushed by the renderer through `interactPop()`, and the held-snowball slot with its E key.
 * HUD rules: React state changes only when a pop starts/ends or the held count changes; the
 * snowball slot polls the sim at `profile().hudHz` (every frame when 0) and writes only on change.
 */
import { useEffect, useRef, useState } from 'react';
import { getRunner, PLAYER_SEAT } from '../game/loop';
import { profile } from '../render/look/quality';

export type PopKind = 'bad' | 'gold' | 'revenge' | 'mint' | 'mint-small' | 'info';
interface Pop { id: number; text: string; kind: PopKind; sub?: string }

let nextId = 1;
let listener: ((p: Pop) => void) | null = null;
/** Show a short HUD pop (renderer events call this). */
export function interactPop(text: string, kind: PopKind, sub?: string): void {
  const p: Pop = { id: nextId++, text, kind, ...(sub ? { sub } : {}) };
  listener?.(p);
}

const LIFE_MS: Record<PopKind, number> = { bad: 1300, gold: 1100, revenge: 1500, mint: 2000, 'mint-small': 2000, info: 1400 };

export function InteractPops() {
  const [pops, setPops] = useState<Pop[]>([]);
  useEffect(() => {
    listener = (p) => {
      setPops((list) => [...list.slice(-2), p]);
      window.setTimeout(() => setPops((list) => list.filter((x) => x.id !== p.id)), LIFE_MS[p.kind]);
    };
    return () => { listener = null; };
  }, []);
  return (
    <>
      <div className="interact-pops" aria-live="polite">
        {pops.map((p) => (
          <div key={p.id} className={`interact-pop ${p.kind}`}>
            <span className="t">{p.text}</span>
            {p.sub && <span className="s">{p.sub}</span>}
          </div>
        ))}
      </div>
      <SnowballSlot />
    </>
  );
}

/** The held snowball (0 or 1) with "E" to throw; hidden while empty. */
function SnowballSlot() {
  const [held, setHeld] = useState(0);
  const last = useRef({ held: 0, at: 0 });
  useEffect(() => {
    let raf = 0;
    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      const hz = profile().hudHz;
      if (hz > 0 && now - last.current.at < 1000 / hz) return;
      last.current.at = now;
      const me = getRunner()?.state.seals[PLAYER_SEAT] as unknown as { snowball?: number } | undefined;
      const h = me?.snowball ?? 0;
      if (h !== last.current.held) { last.current.held = h; setHeld(h); }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  if (!held) return null;
  return (
    <div className="hud-panel snowball-slot" title="Throw the snowball">
      <span className="ball" aria-hidden />
      <span className="cap">E</span>
      <span className="lbl">Throw</span>
    </div>
  );
}
