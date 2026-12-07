/**
 * Finish lineup (render only): finished seals slide from where the sim has them to their own glowing
 * pad in the run-out, by finishing place, and pose there.
 *
 * The sim keeps a finished seal in its lane and glides it to a stop at length + runout, so seals in
 * the same lane stacked at the far end. Here each finisher gets a pad: 1st in the centre of the front
 * row, 2nd and 3rd either side; places 4-10 on a wider back row whose ends curve toward the results
 * camera. Seals.tsx asks `lineupMotion` where to draw a finished seal (a smooth curve from its
 * crossing to the pad over ~1.5-2 s), then swaps to the standing seal and its pose on arrival.
 * This component draws the pads, the player's pulsing ring and the place tags, and fires the
 * winner's confetti and fanfare when 1st reaches the gold pad. Nothing here touches the sim, the
 * results or replays.
 */
import { useEffect, useMemo } from 'react';
import { useFrame } from '@react-three/fiber';
import {
  AdditiveBlending, CanvasTexture, Color, InstancedBufferAttribute, InstancedMesh, Matrix4, PlaneGeometry, ShaderMaterial,
  Sprite, SpriteMaterial, Vector3,
} from 'three';
import { frameAt, halfWidthAt, makeFrame } from './trackPath';
import type { Frame } from './trackPath';
import { frameShared } from './shared';
import { fxConfetti } from './Effects';
import { PLAYER_SEAT } from '../game/loop';
import type { RaceRunner } from '../game/loop';
import { TICK_HZ } from '../game/sim';
import { engine } from '../audio/engine';
import { useUi } from '../store';

/** Pads in the lineup: places past this keep the sim's own glide. */
export const LINEUP_MAX = 10;
const SLOTS = 16;
/** Pad (and seal) spacing on the front row and on the back row (m); the back row narrows on a narrow road. */
const FRONT_GAP = 1.5;
const BACK_GAP = 1.42;
/** Front row this far before the end of the run-out; back row this far behind it (m). */
const FRONT_FROM_END = 6;
const BACK_DEPTH = 3;
/** How far the back row's ends curve toward the camera (m), and 1st's step forward. */
const BACK_CURVE = 1.3;
const WIN_STEP = 0.35;
/** Inward yaw toward the group's focus point (the results camera stands ~6 m in front of the front row). */
const FOCUS_AHEAD = 7;
const YAW_SHARE = 0.55;
/** The sideways move to the pad ends at this share of the distance; the nose turns this much into it. */
const LAT_SHARE = 0.75;
const HEADING_SHARE = 0.7;
/** A finisher seen this long (s) after it crossed the line (a late mount) starts on its pad. */
const LATE_SNAP = 1.0;

export interface LineupPad { s: number; lat: number; yaw: number }

/** Pad layout for a track (metres). Index = finishing place (0 = 1st). */
export function lineupLayout(lengthM: number, runoutM: number): LineupPad[] {
  const front = lengthM + runoutM - FRONT_FROM_END;
  const back = front - BACK_DEPTH;
  const hw = halfWidthAt(front);
  const backGap = Math.min(BACK_GAP, (hw - 0.75) / 3);
  const focus = front + FOCUS_AHEAD;
  const pads: LineupPad[] = [];
  const yawAt = (s: number, lat: number) => Math.atan2(lat, focus - s) * YAW_SHARE;
  // front row: 1st centre (a step forward), 2nd on the camera's left (+r), 3rd on its right
  for (const [s, lat] of [[front + WIN_STEP, 0], [front, FRONT_GAP], [front, -FRONT_GAP]] as const) pads.push({ s, lat, yaw: yawAt(s, lat) });
  // back row: 4th centre, then alternating out to the ends (left, right, ...)
  for (let i = 0; i < LINEUP_MAX - 3; i++) {
    const j = i === 0 ? 0 : (i % 2 === 1 ? 1 : -1) * Math.ceil(i / 2);
    const lat = j * backGap;
    const s = back + BACK_CURVE * (j / 3) ** 2;
    pads.push({ s, lat, yaw: yawAt(s, lat) });
  }
  return pads;
}

/**
 * Shared lineup state, written by Seals.tsx (it owns the seal positions), read here and by the camera.
 * Times are the render clock (state.clock.elapsedTime).
 */
export const lineup = {
  /** a lineup is running (the first finisher has been seen) */
  on: false,
  /** render clock when the first finisher was seen */
  since: 0,
  pads: [] as LineupPad[],
  /** pads in use (seats racing, at most LINEUP_MAX) */
  count: 0,
  /** finishing place per seat while it is in the lineup, else -1 */
  slot: new Int8Array(SLOTS).fill(-1),
  /** render clock when the seat reached its pad, else -1 */
  arrived: new Float32Array(SLOTS).fill(-1),
  /** slide-in curve per seat: start clock, duration, start s / lateral, start tangent (m) */
  t0: new Float32Array(SLOTS),
  dur: new Float32Array(SLOTS),
  s0: new Float32Array(SLOTS),
  lat0: new Float32Array(SLOTS),
  m0: new Float32Array(SLOTS),
  /** the race this state belongs to */
  owner: null as RaceRunner | null,
};

export function resetLineup(runner: RaceRunner | null): void {
  lineup.on = false;
  lineup.since = 0;
  lineup.slot.fill(-1);
  lineup.arrived.fill(-1);
  lineup.owner = runner;
  if (runner) {
    const tr = runner.config.track;
    lineup.pads = lineupLayout(tr.length / 1000, tr.runout / 1000);
    lineup.count = Math.min(LINEUP_MAX, runner.seats);
  } else {
    lineup.pads = [];
    lineup.count = 0;
  }
}

export interface LineupOut { s: number; lat: number; yaw: number; v: number; arrived: boolean }

/**
 * Where to draw a seat this frame. Returns false when the seat is not in the lineup (racing, a DNF,
 * a place past LINEUP_MAX): draw it from the sim as before. `sM`/`lat`/`v` are the sim's values.
 */
export function lineupMotion(runner: RaceRunner, seat: number, sM: number, lat: number, v: number, t: number, out: LineupOut): boolean {
  if (lineup.owner !== runner) resetLineup(runner);
  const st = runner.state;
  const seal = st.seals[seat];
  if (!seal || seal.finishTick < 0 || seal.dnf || seal.route !== 0) return false;
  let place = lineup.slot[seat]!;
  if (place < 0) {
    place = st.order.indexOf(seat);
    if (place < 0 || place >= lineup.count) return false;
    const pad = lineup.pads[place]!;
    if (!lineup.on) { lineup.on = true; lineup.since = t; }
    lineup.slot[seat] = place;
    lineup.s0[seat] = sM;
    lineup.lat0[seat] = lat;
    // a cubic from the crossing (at the seal's speed) to a stop on the pad; the start tangent is kept
    // under 3x the distance so the seal never runs past the pad and back
    const d = Math.max(0.5, pad.s - sM);
    const dur = Math.max(1.5, Math.min(2.0, (2.2 * d) / Math.max(1, v)));
    lineup.dur[seat] = dur;
    lineup.m0[seat] = Math.min(v * dur, 3 * d);
    const late = (st.tick - seal.finishTick) / TICK_HZ > LATE_SNAP;
    lineup.t0[seat] = late ? t - dur : t;
  }
  const pad = lineup.pads[place]!;
  const dur = lineup.dur[seat]!;
  const u = Math.min(1, Math.max(0, (t - lineup.t0[seat]!) / dur));
  const s0 = lineup.s0[seat]!, m0 = lineup.m0[seat]!;
  // Hermite: p(0) = s0, p'(0) = m0, p(1) = pad, p'(1) = 0
  const u2 = u * u, u3 = u2 * u;
  out.s = (2 * u3 - 3 * u2 + 1) * s0 + (u3 - 2 * u2 + u) * m0 + (-2 * u3 + 3 * u2) * pad.s;
  const ds = ((6 * u2 - 6 * u) * s0 + (3 * u2 - 4 * u + 1) * m0 + (-6 * u2 + 6 * u) * pad.s) / dur;
  // sideways: the move to the pad's lateral is done over the first LAT_SHARE of the distance, so the seal swoops
  // across in the open run-out and glides straight onto its pad (never sideways along a row of seals already
  // standing there); the nose follows the curve, then turns to the pad's own yaw
  const d = pad.s - s0;
  const prog = Math.abs(d) > 1e-3 ? (out.s - s0) / d : 1;
  const q = Math.min(1, Math.max(0, prog / LAT_SHARE));
  const dLat = pad.lat - lineup.lat0[seat]!;
  out.lat = lineup.lat0[seat]! + dLat * q * q * (3 - 2 * q);
  const heading = -Math.atan2((dLat * 6 * q * (1 - q)) / LAT_SHARE, Math.max(1, Math.abs(d))) * HEADING_SHARE;
  const e = u * u * (3 - 2 * u);
  out.yaw = heading * (1 - e) + pad.yaw * e;
  out.v = Math.max(0, ds);
  out.arrived = u >= 1;
  if (out.arrived && lineup.arrived[seat]! < 0) lineup.arrived[seat] = t;
  return true;
}

/** Turn a track frame about its up axis (positive yaw turns the nose toward -r). */
export function yawFrame(f: Frame, yaw: number): void {
  if (yaw === 0) return;
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const tx = f.t.x, ty = f.t.y, tz = f.t.z;
  f.t.set(tx * c - f.r.x * s, ty * c - f.r.y * s, tz * c - f.r.z * s);
  f.r.set(f.r.x * c + tx * s, f.r.y * c + ty * s, f.r.z * c + tz * s);
}

/** Pose for a seat on its pad: the podium throws its flippers up, the rest clap or wave. */
export function lineupPose(place: number): 'victory' | 'clap' | 'wave' {
  return place < 3 ? 'victory' : place % 2 === 1 ? 'clap' : 'wave';
}

/** Centre of the lineup for the results camera: world point, the frame there, and how wide it is (m). */
export function lineupFocus(out: Vector3, f: Frame): number {
  const path = frameShared.path;
  if (!path || !lineup.on || lineup.count === 0) return 0;
  const front = lineup.pads[0]!.s - WIN_STEP;
  const back = lineup.count > 3;
  const s = back ? front - BACK_DEPTH * 0.45 : front;
  frameAt(path, s, f);
  out.copy(f.p);
  let w = 0;
  for (let i = 0; i < lineup.count; i++) w = Math.max(w, Math.abs(lineup.pads[i]!.lat));
  return w * 2;
}

/** The results trophy's spot with a lineup: the end of the front row on the camera's left (+r), clear of the pads. */
export function lineupTrophySpot(runner: RaceRunner, out: Vector3): boolean {
  const path = frameShared.path;
  if (!path || !lineup.on || lineup.owner !== runner || lineup.count === 0) return false;
  const front = lineup.pads[0]!.s - WIN_STEP;
  const f = frameAt(path, front + 1.4, tmpF);
  out.copy(f.p).addScaledVector(f.r, FRONT_GAP * 2.2);
  return true;
}
const tmpF = makeFrame();

// ---- drawing

const ORD = (n: number) => {
  const m = n % 100;
  if (m >= 11 && m <= 13) return `${n}th`;
  return `${n}${n % 10 === 1 ? 'st' : n % 10 === 2 ? 'nd' : n % 10 === 3 ? 'rd' : 'th'}`;
};

const GOLD = new Color('#ffc56b');
const SILVER = new Color('#dfe9f2');
const BRONZE = new Color('#e7a067');
const TEAL = new Color('#7ff0e0');

function tagTexture(text: string, fg: string, accent: string | null): { tex: CanvasTexture; w: number } {
  const c = document.createElement('canvas');
  const w = Math.min(320, Math.max(112, 30 + text.length * 13.5));
  c.width = w;
  c.height = 48;
  const g = c.getContext('2d')!;
  g.fillStyle = 'rgba(11,31,46,0.86)';
  g.beginPath();
  g.roundRect(4, 4, w - 8, 40, 18);
  g.fill();
  if (accent) {
    g.strokeStyle = accent;
    g.lineWidth = 3;
    g.beginPath();
    g.roundRect(5.5, 5.5, w - 11, 37, 17);
    g.stroke();
  }
  g.fillStyle = fg;
  g.font = '800 24px system-ui, sans-serif';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  g.fillText(text, w / 2, 26);
  const tex = new CanvasTexture(c);
  tex.anisotropy = 4;
  return { tex, w };
}

/** Glowing pad on the snow (the lobby pedestal light): a ring and a soft pool; kind 1 = the player's pulse ring. */
function padMaterial(): ShaderMaterial {
  return new ShaderMaterial({
    transparent: true,
    depthWrite: false,
    blending: AdditiveBlending,
    polygonOffset: true,
    polygonOffsetFactor: -3,
    uniforms: { uTime: { value: 0 } },
    vertexShader: `attribute float aLevel; attribute float aKind; attribute vec3 aColor;
      varying vec2 vUv; varying float vLevel; varying float vKind; varying vec3 vColor;
      void main() {
        vUv = uv; vLevel = aLevel; vKind = aKind; vColor = aColor;
        gl_Position = projectionMatrix * modelViewMatrix * instanceMatrix * vec4(position, 1.0);
      }`,
    fragmentShader: `uniform float uTime; varying vec2 vUv; varying float vLevel; varying float vKind; varying vec3 vColor;
      void main() {
        float r = length(vUv - 0.5) * 2.0;
        vec3 c;
        if (vKind < 0.5) {
          float ring = smoothstep(0.66, 0.74, r) * (1.0 - smoothstep(0.8, 0.92, r));
          float inner = smoothstep(0.5, 0.54, r) * (1.0 - smoothstep(0.56, 0.6, r)) * 0.35;
          float pool = (1.0 - smoothstep(0.0, 1.0, r)) * 0.4;
          c = vColor * (ring * 1.5 + inner + pool);
        } else {
          // the player's ring: a steady band plus a wave that runs outward every 1.4 s
          float ph = fract(uTime / 1.4);
          float rr = 0.55 + ph * 0.42;
          float wave = (1.0 - smoothstep(0.0, 0.05, abs(r - rr))) * (1.0 - ph);
          float band = smoothstep(0.5, 0.54, r) * (1.0 - smoothstep(0.58, 0.64, r)) * (0.75 + 0.25 * sin(uTime * 4.5));
          c = vColor * (band * 1.4 + wave * 1.6);
        }
        gl_FragColor = vec4(c * vLevel, 1.0);
      }`,
  });
}

const PAD_SIZE = 1.7;
/** Place tags: the podium's on the snow in front of the pad, the back row's over the head (m). */
const TAG_FRONT_UP = 0.24;
const TAG_FRONT_AHEAD = 0.95;
const TAG_BACK_UP = 1.55;
const RING_SIZE = 2.0;

export function FinishLineup({ runner }: { runner: RaceRunner }) {
  const parts = useMemo(() => {
    const geo = new PlaneGeometry(1, 1);
    geo.rotateX(-Math.PI / 2);
    const n = LINEUP_MAX + 1;
    const level = new InstancedBufferAttribute(new Float32Array(n), 1);
    const kind = new InstancedBufferAttribute(new Float32Array(n), 1);
    const color = new InstancedBufferAttribute(new Float32Array(n * 3), 3);
    kind.setX(LINEUP_MAX, 1);
    geo.setAttribute('aLevel', level);
    geo.setAttribute('aKind', kind);
    geo.setAttribute('aColor', color);
    const mat = padMaterial();
    const mesh = new InstancedMesh(geo, mat, n);
    mesh.frustumCulled = false;
    mesh.renderOrder = 2;
    mesh.visible = false;
    mesh.userData.roadCheckSkip = true;
    const tags = Array.from({ length: SLOTS }, () => {
      const s = new Sprite(new SpriteMaterial({ depthWrite: false, depthTest: false, transparent: true, fog: false, toneMapped: false }));
      s.renderOrder = 11;
      s.visible = false;
      return s;
    });
    return { geo, mat, mesh, level, color, tags, tagFor: new Int8Array(SLOTS).fill(-1), tagW: new Float32Array(SLOTS) };
  }, []);

  useEffect(() => () => {
    parts.geo.dispose();
    parts.mat.dispose();
    parts.mesh.dispose();
    for (const s of parts.tags) { s.material.map?.dispose(); s.material.dispose(); }
  }, [parts]);

  const tmp = useMemo(() => ({
    f: makeFrame(), m: new Matrix4(), basis: new Matrix4(), left: new Vector3(), p: new Vector3(), sc: new Vector3(),
    winnerFx: false, meSeen: -1, seatOn: new Int8Array(LINEUP_MAX),
  }), []);

  useEffect(() => {
    tmp.winnerFx = false;
    tmp.meSeen = -1;
    parts.tagFor.fill(-1);
    for (const s of parts.tags) s.visible = false;
  }, [runner, parts, tmp]);

  useFrame((state) => {
    const path = frameShared.path;
    const t = state.clock.elapsedTime;
    const { mesh, level, color, tags } = parts;
    const on = !!path && lineup.on && lineup.owner === runner && useUi.getState().screen !== 'start';
    mesh.visible = on;
    if (!on || !path) {
      for (const s of tags) s.visible = false;
      return;
    }
    parts.mat.uniforms.uTime!.value = t;
    const st = runner.state;
    const fadeIn = Math.min(1, (t - lineup.since) / 0.6);

    // which seat stands on which pad (arrived), for the brightness and the player's ring
    const seatOn = tmp.seatOn.fill(-1);
    for (let seat = 0; seat < runner.seats; seat++) {
      const p = lineup.slot[seat]!;
      if (p >= 0 && p < LINEUP_MAX && lineup.arrived[seat]! >= 0) seatOn[p] = seat;
    }
    const me = lineup.slot[PLAYER_SEAT]!;
    for (let i = 0; i <= LINEUP_MAX; i++) {
      const isRing = i === LINEUP_MAX;
      const idx = isRing ? me : i;
      if (idx < 0 || idx >= lineup.count) { mesh.setMatrixAt(i, tmp.m.makeScale(0, 0, 0)); level.setX(i, 0); continue; }
      const pad = lineup.pads[idx]!;
      const f = frameAt(path, pad.s, tmp.f);
      yawFrame(f, pad.yaw);
      tmp.p.copy(f.p).addScaledVector(f.r, pad.lat).addScaledVector(f.u, isRing ? 0.045 : 0.035);
      tmp.left.copy(f.r).negate();
      tmp.basis.makeBasis(tmp.left, f.u, f.t);
      const size = isRing ? RING_SIZE : PAD_SIZE;
      tmp.m.copy(tmp.basis).scale(tmp.sc.set(size, 1, size)).setPosition(tmp.p);
      mesh.setMatrixAt(i, tmp.m);
      const c = isRing ? TEAL : idx === 0 ? GOLD : idx === 1 ? SILVER : idx === 2 ? BRONZE : TEAL;
      const base = idx < 3 ? 1.35 : 1.15;
      color.setXYZ(i, c.r * base, c.g * base, c.b * base);
      let lv: number;
      if (isRing) {
        // the player's ring shows once the player's seal stands on its pad
        const at = lineup.arrived[PLAYER_SEAT]!;
        lv = at >= 0 ? Math.min(1, (t - at) / 0.4) : 0;
      } else {
        const seat = seatOn[idx]!;
        if (seat < 0) lv = 0.32 * fadeIn;
        else {
          // a flash as the seal lands, settling to full
          const k = t - lineup.arrived[seat]!;
          lv = 1 + Math.max(0, 1 - k / 0.5) * 0.9;
        }
      }
      level.setX(i, lv);
    }
    mesh.instanceMatrix.needsUpdate = true;
    level.needsUpdate = true;
    color.needsUpdate = true;

    // the player's finish wall time (its own fanfare plays from the race audio as it crosses the line)
    if (tmp.meSeen < 0 && st.seals[PLAYER_SEAT]?.finishTick !== undefined && st.seals[PLAYER_SEAT]!.finishTick >= 0) tmp.meSeen = t;

    // place tags, and the winner moment
    const cam = state.camera;
    const winTick = st.order.length > 0 ? st.seals[st.order[0]!]!.finishTick : -1;
    for (let seat = 0; seat < SLOTS; seat++) {
      const tag = tags[seat]!;
      const place = seat < runner.seats ? lineup.slot[seat]! : -1;
      const at = place >= 0 ? lineup.arrived[seat]! : -1;
      if (at < 0) { tag.visible = false; continue; }
      if (parts.tagFor[seat] !== place) {
        const seal = st.seals[seat]!;
        const gap = place > 0 && winTick >= 0 ? `+${((seal.finishTick - winTick) / TICK_HZ).toFixed(2)}` : '';
        const text = gap ? `${ORD(place + 1)} · ${gap}` : ORD(place + 1);
        const fg = seat === PLAYER_SEAT ? '#7ff0e0' : place === 0 ? '#ffc56b' : place === 1 ? '#e8f1f7' : place === 2 ? '#f0b27e' : '#cfe9f2';
        const accent = seat === PLAYER_SEAT ? '#7ff0e0' : place === 0 ? '#ffc56b' : null;
        const { tex, w } = tagTexture(text, fg, accent);
        tag.material.map?.dispose();
        tag.material.map = tex;
        tag.material.needsUpdate = true;
        parts.tagW[seat] = w / 192;
        parts.tagFor[seat] = place;
      }
      const o = seat * 3;
      // the podium's tags lie on the snow at the front of their pads (a plaque, clear of raised flippers); the back
      // row's float over their heads; tags draw over the seals, so neither row's tags cover the other's
      const front = place < 3;
      const up = front ? TAG_FRONT_UP : TAG_BACK_UP, ahead = front ? TAG_FRONT_AHEAD : 0;
      tag.position.set(
        frameShared.pos[o]! + frameShared.up[o]! * up + frameShared.fwd[o]! * ahead,
        frameShared.pos[o + 1]! + frameShared.up[o + 1]! * up + frameShared.fwd[o + 1]! * ahead,
        frameShared.pos[o + 2]! + frameShared.up[o + 2]! * up + frameShared.fwd[o + 2]! * ahead,
      );
      // pop in: a quick overshoot
      const k = Math.min(1, (t - at) / 0.35);
      const pop = k < 1 ? 1 + 2.2 * (k - 1) ** 3 + 1.2 * (k - 1) ** 2 : 1;
      const d = cam.position.distanceTo(tag.position);
      // about the same size on screen near or far (never tiny right in front of the results camera)
      const hgt = Math.min(0.55, Math.max(0.2, d * (front ? 0.028 : 0.024))) * pop;
      tag.scale.set(parts.tagW[seat]! * 4 * hgt, hgt, 1);
      tag.material.opacity = Math.min(1, k * 2);
      tag.visible = true;

      if (place === 0 && !tmp.winnerFx) {
        tmp.winnerFx = true;
        // late mount (the seal started on its pad): no burst
        if (t - at < 0.5) {
          tmp.p.set(frameShared.pos[o]!, frameShared.pos[o + 1]!, frameShared.pos[o + 2]!);
          tmp.p.x += frameShared.up[o]! * 0.6; tmp.p.y += frameShared.up[o + 1]! * 0.6; tmp.p.z += frameShared.up[o + 2]! * 0.6;
          fxConfetti(tmp.p);
          // the player's own fanfare already played as it crossed the line: no second one close to it
          const mine = seat === PLAYER_SEAT || (tmp.meSeen >= 0 && t - tmp.meSeen < 3.5);
          if (!mine) engine.play('fanfare', { variant: 1, exact: true, gain: 0.8 });
        }
      }
    }
  }, -0.9);

  return (
    <group>
      <primitive object={parts.mesh} />
      {parts.tags.map((s, i) => <primitive key={i} object={s} />)}
    </group>
  );
}
