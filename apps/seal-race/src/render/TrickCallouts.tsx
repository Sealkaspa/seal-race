/**
 * Trick callouts: a word pops up over a seal and floats away when it does a ramp trick ("Backflip!",
 * "Corkscrew!", "Backflip · Combo x2!" off a mega ramp), sticks a landing ("Perfect landing!"), wipes out ("Wipeout!") or
 * misses one ("Too late"). The player's own
 * always show; other racers' only near the camera, a little smaller. Sprites from a small pool, one canvas texture
 * per word (cached), no depth test so a hill never hides them.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import { CanvasTexture, SRGBColorSpace, Sprite, SpriteMaterial, Vector3 } from 'three';
import type { RaceEvent } from '@kasseal/seal-race-sim';
import type { RaceRunner } from '../game/loop';
import { PLAYER_SEAT } from '../game/loop';
import { frameShared } from './shared';

const POOL = 8;
const LIFE = 1.15; // s
const NEAR = 28; // m: other racers' callouts within this distance of the camera
/** Trick names by SealState.trickKind. */
const TRICK_NAME = ['Barrel Roll!', 'Corkscrew!', 'Corkscrew!', 'Backflip!', 'Front Flip!'];

type Tone = 'gold' | 'teal' | 'grey' | 'red';
const textures = new Map<string, { tex: CanvasTexture; aspect: number }>();
function wordTexture(text: string, tone: Tone): { tex: CanvasTexture; aspect: number } {
  const key = `${tone}|${text}`;
  const hit = textures.get(key);
  if (hit) return hit;
  const cv = document.createElement('canvas');
  const g = cv.getContext('2d')!;
  const font = '900 54px system-ui, -apple-system, "Segoe UI", sans-serif';
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 56;
  cv.width = w; cv.height = 88;
  g.font = font;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  const fill = tone === 'gold' ? '#ffd27a' : tone === 'teal' ? '#8ff8ea' : tone === 'red' ? '#ff9a8a' : '#dfe9ee';
  g.lineJoin = 'round';
  g.lineWidth = 12;
  g.strokeStyle = 'rgba(8, 30, 44, 0.85)';
  g.strokeText(text, w / 2, 46);
  g.fillStyle = fill;
  g.shadowColor = tone === 'grey' ? 'transparent' : fill;
  g.shadowBlur = 14;
  g.fillText(text, w / 2, 46);
  const tex = new CanvasTexture(cv);
  tex.colorSpace = SRGBColorSpace;
  const r = { tex, aspect: w / 88 };
  textures.set(key, r);
  return r;
}

interface Slot { sprite: Sprite; mat: SpriteMaterial; seat: number; t: number; size: number; aspect: number }

export function TrickCallouts({ runner }: { runner: RaceRunner }) {
  const pool = useMemo<Slot[]>(() => Array.from({ length: POOL }, () => {
    const mat = new SpriteMaterial({ transparent: true, depthTest: false, depthWrite: false, toneMapped: false });
    const sprite = new Sprite(mat);
    sprite.visible = false;
    sprite.renderOrder = 30;
    sprite.name = 'trick-callout';
    return { sprite, mat, seat: -1, t: -1, size: 1, aspect: 1 };
  }), []);

  useEffect(() => {
    const show = (seat: number, text: string, tone: Tone) => {
      const mine = seat === PLAYER_SEAT;
      if (!mine) {
        const o = seat * 3;
        const d = Math.hypot((frameShared.pos[o] ?? 0) - camPos.x, (frameShared.pos[o + 1] ?? 0) - camPos.y, (frameShared.pos[o + 2] ?? 0) - camPos.z);
        if (d > NEAR) return;
      }
      // reuse this seat's slot, else the oldest
      let s = pool.find((p) => p.seat === seat && p.t >= 0) ?? pool.find((p) => p.t < 0);
      if (!s) s = pool.reduce((a, b) => (a.t > b.t ? a : b));
      const w = wordTexture(text, tone);
      s.mat.map = w.tex;
      s.mat.needsUpdate = true;
      s.seat = seat; s.t = 0; s.aspect = w.aspect; s.size = mine ? 0.62 : 0.45;
    };
    return runner.onEvents((events: readonly RaceEvent[]) => {
      for (const ev of events) {
        if (ev.type === 'trick') {
          const name = TRICK_NAME[ev.kind] ?? 'Trick!';
          show(ev.seat, !ev.ok ? 'Too late' : ev.combo >= 2 ? `${name.replace('!', '')} · Combo x${ev.combo}!` : name, ev.ok ? 'gold' : 'grey');
        } else if (ev.type === 'wipeout') show(ev.seat, 'Wipeout!', 'red');
        else if (ev.type === 'stick') show(ev.seat, ev.ok ? 'Perfect landing!' : 'Too early', ev.ok ? 'teal' : 'grey');
      }
    });
  }, [runner, pool]);

  useFrame((state, dtRaw) => {
    camPos.copy(state.camera.position);
    const dt = Math.min(dtRaw, 0.1);
    for (const s of pool) {
      if (s.t < 0) { s.sprite.visible = false; continue; }
      s.t += dt;
      if (s.t > LIFE) { s.t = -1; s.seat = -1; s.sprite.visible = false; continue; }
      const o = s.seat * 3;
      const k = s.t / LIFE;
      // pop in (overshoot), float up, fade out over the last third
      const pop = k < 0.15 ? 0.6 + (k / 0.15) * 0.55 : k < 0.25 ? 1.15 - ((k - 0.15) / 0.1) * 0.15 : 1;
      s.sprite.position.set(frameShared.pos[o]!, frameShared.pos[o + 1]!, frameShared.pos[o + 2]!)
        .addScaledVector(tmpUp.set(frameShared.up[o]!, frameShared.up[o + 1]!, frameShared.up[o + 2]!), 1.2 + (frameShared.hop[s.seat] ?? 0) * 0.85 + k * 0.6); // over the seal, in the air too
      s.sprite.scale.set(s.size * s.aspect * pop, s.size * pop, 1);
      s.mat.opacity = k < 0.66 ? 1 : 1 - (k - 0.66) / 0.34;
      s.sprite.visible = true;
    }
  });

  return <group name="trick-callouts">{pool.map((s, i) => <primitive key={i} object={s.sprite} />)}</group>;
}

const camPos = new Vector3();

const tmpUp = new Vector3();
