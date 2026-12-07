/**
 * Where the game server is and what invite links look like.
 *
 * - The socket is same-origin `/ws` (Vite proxies it to the game server in
 *   development). `VITE_SEAL_RACE_WS` overrides it with a full ws(s):// URL.
 * - Invite links are `<PUBLIC_BASE>/?room=CODE`. `VITE_SEAL_RACE_PUBLIC_URL`
 *   sets the base (any host); default: this page's origin.
 */
import { WS_PATH, normalizeRoomCode } from '@kasseal/seal-race-net';

const env = import.meta.env as Record<string, string | undefined>;

export function wsUrl(): string {
  const override = env.VITE_SEAL_RACE_WS;
  if (override) return override;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${WS_PATH}`;
}

/** The game server's GET /stats (same origin, or next to VITE_SEAL_RACE_WS). */
export function statsUrl(): string {
  const override = env.VITE_SEAL_RACE_WS;
  if (override) {
    const u = new URL(override);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/stats';
    u.search = '';
    return u.href;
  }
  return '/stats';
}

export function publicBase(): string {
  const base = env.VITE_SEAL_RACE_PUBLIC_URL || location.origin + location.pathname.replace(/[^/]*$/, '');
  return base.replace(/\/+$/, '');
}

export function inviteUrlFor(code: string): string {
  return `${publicBase()}/?room=${encodeURIComponent(code)}`;
}

/** The `?room=` code of this page, normalised, or null. */
export function roomCodeFromUrl(): string | null {
  if (typeof location === 'undefined') return null;
  return normalizeRoomCode(new URLSearchParams(location.search).get('room'));
}

/** Put (or clear) `?room=CODE` in the address bar without reloading. */
export function setRoomInUrl(code: string | null): void {
  if (typeof history === 'undefined') return;
  const u = new URL(location.href);
  if (code) u.searchParams.set('room', code);
  else u.searchParams.delete('room');
  if (u.href !== location.href) history.replaceState(history.state, '', u.href);
}

const NAME_KEY = 'sealRace.name';
const RESUME_KEY = 'sealRace.resume';

export function savedName(): string {
  try {
    return localStorage.getItem(NAME_KEY) ?? '';
  } catch {
    return '';
  }
}

export function saveName(name: string): void {
  try {
    localStorage.setItem(NAME_KEY, name);
  } catch {
    /* private mode: fine */
  }
}

/** The resume secret for a room, per tab (sessionStorage): never shown, never in the URL. */
export function loadResume(): { room: string; token: string } | null {
  try {
    const raw = sessionStorage.getItem(RESUME_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { room?: unknown; token?: unknown };
    return typeof v.room === 'string' && typeof v.token === 'string' ? { room: v.room, token: v.token } : null;
  } catch {
    return null;
  }
}

export function saveResume(v: { room: string; token: string } | null): void {
  try {
    if (v) sessionStorage.setItem(RESUME_KEY, JSON.stringify(v));
    else sessionStorage.removeItem(RESUME_KEY);
  } catch {
    /* ignore */
  }
}
