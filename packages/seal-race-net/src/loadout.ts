import { SHOP_ITEMS } from './identity.ts'; // IDENTITY

/**
 * Per-player cosmetic loadout, synced through the lobby. Cosmetic only: it never
 * reaches the simulation. The server accepts only ids from LOADOUT_OPTIONS.
 */

export interface Loadout {
  bodyColor: string;
  head: string;
  neck: string;
  /** Wrap item worn over the body (the puffer jacket; one file per pose). */
  body: string;
  face: string;
  trail: string;
  emote: string;
}

export const LOADOUT_FIELDS = ['bodyColor', 'head', 'neck', 'body', 'face', 'trail', 'emote'] as const;
export type LoadoutField = (typeof LOADOUT_FIELDS)[number];

/** Allowed ids per field; the first one is the default. */
export const LOADOUT_OPTIONS: Readonly<Record<LoadoutField, readonly string[]>> = {
  bodyColor: ['teal', 'arctic', 'coral', 'violet', 'midnight'],
  head: ['none'],
  neck: ['none'],
  body: ['none'],
  face: ['none'],
  trail: ['teal'],
  emote: ['wave'],
};

export const DEFAULT_LOADOUT: Readonly<Loadout> = Object.freeze({
  bodyColor: 'teal',
  head: 'none',
  neck: 'none',
  body: 'none',
  face: 'none',
  trail: 'teal',
  emote: 'wave',
});

/** Suggested body tints for the renderer (teal is the seal's own colour). */
export const BODY_COLOR_HEX: Readonly<Record<string, string>> = {
  teal: '#3cc8bf',
  arctic: '#cfe9f5',
  coral: '#ff8a7a',
  violet: '#9a86e8',
  midnight: '#2b4a7a',
  // IDENTITY: shop body colours carry their own tint
  ...Object.fromEntries(SHOP_ITEMS.filter((i) => i.field === 'bodyColor' && i.hex).map((i) => [i.value, i.hex!])),
};

/**
 * A full, valid loadout from untrusted input, or null when any given field is
 * unknown or has a value outside the allowlist. Missing fields take defaults.
 * IDENTITY: a shop item's value (`SHOP_ITEMS`) is allowed when `unlocked` has its
 * `field:value` key (the player owns it); otherwise that field falls back to its
 * default (no error, so a page that joins before its sign-in lands still joins).
 */
export function sanitizeLoadout(raw: unknown, unlocked: ReadonlySet<string> = NONE): Loadout | null {
  if (raw === undefined || raw === null) return { ...DEFAULT_LOADOUT };
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  for (const k of Object.keys(src)) if (!(LOADOUT_FIELDS as readonly string[]).includes(k)) return null;
  const out: Loadout = { ...DEFAULT_LOADOUT };
  for (const f of LOADOUT_FIELDS) {
    const v = src[f];
    if (v === undefined) continue;
    if (typeof v !== 'string') return null;
    if (LOADOUT_OPTIONS[f].includes(v)) out[f] = v;
    else if (SHOP_ITEMS.some((i) => i.field === f && i.value === v)) { if (unlocked.has(`${f}:${v}`)) out[f] = v; } // IDENTITY
    else return null;
  }
  return out;
}

const NONE: ReadonlySet<string> = new Set(); // IDENTITY
