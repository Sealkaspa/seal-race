/**
 * Who stands on which pedestal, and where the pedestals are.
 *
 * Ten pedestals in two arcs (a room holds 10 = SEATS): the front arc of five
 * with you in the centre, and a back arc of five on a snow terrace, so the
 * back row stands above the front row's heads. Arrivals take the next free
 * pedestal in JOIN order: the front row first (beside you, then the outer
 * seats), then the back row, which rises out of the snow once the front row
 * is full: inner back seats, the back centre, the outer back seats. After a
 * race: the winner on the raised gold pedestal in the centre; the rest of the
 * room round it, cheering if they made the podium, sulking if not.
 *
 * Pure module (no three, no stores): the lobby scene, the tags and the tests
 * read it.
 */
import type { LobbyPlayer, LobbyResult, LobbySnapshot, Loadout } from './types.ts';
import { DEFAULT_LOADOUT, LOBBY_SIZE } from './types.ts';

export type SpotRole = 'idle' | 'winner' | 'cheer' | 'sulk';

export interface SpotEntry {
  id: string;
  name: string;
  you: boolean;
  host: boolean;
  ready: boolean;
  bot: boolean;
  ping: number | null;
  loadout: Loadout;
  role: SpotRole;
  /** Place in the last race (post view), 0 = unknown. */
  place: number;
}

/** The slice of the lobby state the layout needs. */
export type SpotState = Pick<LobbySnapshot, 'players' | 'youId' | 'hostId' | 'lastResults'> & { view: 'lobby' | 'launch' | 'post' };

/** Pedestal count: one per seat of a room. */
export const PEDESTALS = LOBBY_SIZE;
/** How high the back arc's snow terrace lifts its pedestals (m). */
export const RISER_H = 0.5;
/** The back centre stands on a higher step (m), so it shows above your seal and your name tag. */
export const RISER_TOP_H = 1.15;
/** Top of a plain pedestal disc above its base (m). */
const DISC_TOP = 0.16;
/** Top of the post-race winner's gold pedestal (m). */
const GOLD_TOP = 0.66;

/**
 * Pedestal centres (metres) in JOIN order: 0 = centre front (you), then the
 * order arrivals fill. Row 0 = the front arc, row 1 = the back arc (raised).
 */
export const SPOTS: readonly [number, number, number][] = [
  [0, 0, 0], // you
  [-1.85, 0, -0.55], [1.85, 0, -0.55], // beside you
  [-3.6, 0, -1.7], [3.6, 0, -1.7], // front, outer
  // the back arc: under the snow until the front row is full, then it rises
  [-1.12, 0, -2.6], [1.12, 0, -2.6], // back, inner
  [0, 0, -4.0], // back centre: the top step, above your head
  [-3.05, 0, -3.65], [3.05, 0, -3.65], // back, outer
];
/** Row per pedestal: 0 front arc, 1 back arc. The front row fills first. */
export const ROW: readonly (0 | 1)[] = [0, 0, 0, 0, 0, 1, 1, 1, 1, 1];
/** Pedestals in the front row (the back row rises once these are all taken). */
export const FRONT_SEATS = 5;
/** Seconds the back row takes to rise out of the snow, and to sink back. */
export const RISE_S = 1.1;
export const SINK_S = 0.9;
/** The back row waits this long on an empty back row (and fewer than five seated) before it sinks. */
export const SINK_AFTER_S = 2.5;

/**
 * Should the back row be up? Up the moment the front row is full (five seated); down again only once
 * fewer than five are seated AND nobody stands on the back row (never with a seal on it). The scene
 * also waits SINK_AFTER_S on a "down" before sinking, so a quick leave-and-join does not bob it.
 */
export function backRowWanted(entries: readonly (unknown | null)[]): boolean {
  let seated = 0;
  let back = false;
  for (let i = 0; i < PEDESTALS; i++) {
    if (!entries[i]) continue;
    seated++;
    if (ROW[i] === 1) back = true;
  }
  return seated >= FRONT_SEATS || back;
}

/** Which back-row rise the lobby has already played its two snow bursts for (the rise's start time; -1 none). */
export interface RiseBursts { rose: number; settled: number }
export const newRiseBursts = (): RiseBursts => ({ rose: -1, settled: -1 });

/**
 * The back row's snow bursts (and their whump/thud/puff sounds): one as a rise starts (`riseAt`, its start time),
 * one as it settles (fully up). Each plays once per rise; a later rise plays both again. Updates `b`.
 */
export function riseBurstsDue(b: RiseBursts, riseAt: number, backUp: boolean, backT: number): { rise: boolean; settle: boolean } {
  const rise = riseAt >= 0 && b.rose !== riseAt;
  if (rise) b.rose = riseAt;
  const settle = riseAt >= 0 && b.rose === riseAt && b.settled !== riseAt && backUp && backT >= 1;
  if (settle) b.settled = riseAt;
  return { rise, settle };
}

/** Eased rise (0 = under the snow, 1 = up): a soft start, a small overshoot-free settle. */
export function riseEase(k: number): number {
  const t = Math.max(0, Math.min(1, k));
  return t * t * (3 - 2 * t);
}
/** How deep the back row sits under the snow when it is down (m): every riser, step and disc hidden. */
export const SUNK_DEPTH = 1.7;

/** Snow ground height: flat plaza, banks round it, soft dunes beyond. */
export function groundY(x: number, z: number): number {
  const r = Math.hypot(x, z);
  const n = Math.sin(x * 0.31 + z * 0.17) * 0.5 + Math.sin(x * 0.11 - z * 0.23 + 1.3) * 0.8 + Math.sin(x * 0.7 + z * 0.9) * 0.12;
  const bank = Math.exp(-((r - 10.5) ** 2) / 5) * (1.0 + 0.45 * Math.sin(Math.atan2(z, x) * 5 + 0.7));
  const far = r > 12 ? Math.min(1, (r - 12) / 20) * (2.2 + n * 1.6) : 0;
  const edge = r > 6 ? Math.min(1, (r - 6) / 4) : 0;
  // the camera side stays low so nothing blocks the view
  const front = z > 4 ? Math.max(0, 1 - (z - 4) / 3) : 1;
  return (bank * front + far * front + n * 0.08 * edge) * edge;
}

/** Height of a pedestal's base above the snow: the terrace for the back arc. */
export function riserHeight(i: number): number {
  if (ROW[i] !== 1) return 0;
  return i === BACK_CENTRE ? RISER_TOP_H : RISER_H;
}
/** The back arc's centre pedestal (the top step). */
export const BACK_CENTRE = 7;

/** Name tag height above the pedestal top (m): yours sits just over your head, clear of the top step behind you. */
export function tagHeight(i: number): number {
  return i === BACK_CENTRE ? 1.74 : i === 0 ? 1.48 : 1.62;
}

/** Pedestal top height above the snow for a spot (where the seal stands). */
export function spotHeight(i: number, post: boolean): number {
  if (post && i === 0) return GOLD_TOP;
  return riserHeight(i) + DISC_TOP;
}

/**
 * Where an arrival hops in from: behind and outside its pedestal, on the snow
 * (x, z offsets in metres). The centre spots come from behind.
 */
export function hopFrom(i: number): [number, number] {
  const [x] = SPOTS[i]!;
  const side = x === 0 ? 0 : Math.sign(x);
  return [side * 1.25, -1.35];
}

/**
 * Hop-in motion at `t` seconds after an arrival (0 = leaves the snow):
 * `k` 0..1 along the path, `lift` metres above the straight line, `landed` once on the pedestal.
 */
export const HOP_S = 0.55;
export function hopAt(t: number, peak = 1.05): { k: number; lift: number; landed: boolean } {
  if (t >= HOP_S) return { k: 1, lift: 0, landed: true };
  const k = Math.max(0, t / HOP_S);
  return { k, lift: 4 * peak * k * (1 - k), landed: false };
}

/** Is a spot far from the camera (drawn with the seal's LOD on LOW)? */
export function farSpot(i: number): boolean {
  return ROW[i] === 1 || i === 3 || i === 4;
}
/** Spots that get the CLOSE seal on tiers that have it (you and your two neighbours). */
export function closeSpot(i: number): boolean {
  return i <= 2;
}
/** Spots whose seals cast a sun shadow (the front arc). */
export function shadowSpot(i: number): boolean {
  return ROW[i] === 0;
}

/** Every player's pedestal as drawn locally: you in the centre (pedestal 0), the others in join order. */
export function drawSlots(s: Pick<SpotState, 'players' | 'youId'>): (LobbyPlayer | null)[] {
  const out: (LobbyPlayer | null)[] = Array.from({ length: PEDESTALS }, () => null);
  const mine = s.players.find((p) => p.id === s.youId);
  if (mine) out[0] = mine;
  let k = 1;
  for (const p of [...s.players].sort((a, b) => a.slot - b.slot)) {
    if (p === mine) continue;
    if (k < PEDESTALS) out[k++] = p;
  }
  return out;
}

/** The next free pedestal (where an arrival will hop in), or -1 when every pedestal is taken. */
export function nextOpenSpot(entries: readonly (SpotEntry | null)[]): number {
  for (let i = 0; i < PEDESTALS; i++) if (!entries[i]) return i;
  return -1;
}

/** One entry per pedestal (null = empty). */
export function lobbySpots(s: SpotState): (SpotEntry | null)[] {
  const slots = drawSlots(s);
  const base = (p: LobbyPlayer, role: SpotRole, place = 0): SpotEntry => ({
    id: p.id, name: p.name, you: p.id === s.youId, host: p.id === s.hostId, ready: p.ready, bot: !!p.bot, ping: p.ping,
    loadout: p.loadout, role, place,
  });
  if (s.view !== 'post' || !s.lastResults?.length) {
    return slots.map((p) => (p ? base(p, 'idle') : null));
  }
  // post-race: winner in the centre (raised gold), then the room in its usual order
  const res: LobbyResult[] = s.lastResults;
  const placeOf = (id: string, name: string) => res.find((r) => r.playerId === id || (r.playerId === null && r.name === name))?.place ?? 0;
  const win = res[0]!;
  const party = slots.filter((p): p is LobbyPlayer => !!p);
  const winner = party.find((p) => p.id === win.playerId || (win.playerId === null && p.bot && p.name === win.name));
  const out: (SpotEntry | null)[] = [];
  if (winner) out.push(base(winner, 'winner', 1));
  else {
    out.push({
      id: `winner-${win.name}`, name: win.name, you: false, host: false, ready: true, bot: true, ping: null,
      loadout: { ...DEFAULT_LOADOUT, bodyColor: 'arctic' }, role: 'winner', place: 1,
    });
  }
  for (const p of party) {
    if (p === winner) continue;
    if (out.length >= PEDESTALS) break;
    const place = placeOf(p.id, p.name);
    out.push(base(p, place > 0 && place <= 3 ? 'cheer' : 'sulk', place));
  }
  while (out.length < PEDESTALS) out.push(null);
  return out;
}
