/**
 * Share cards: the race card after every networked race and the outfit card from the Shop. The game
 * server draws the cards from its own records (apps/seal-race-server/src/share); the page only shows the picture,
 * opens X's post box and copies the link. The link holds only a random code.
 */
import { create } from 'zustand';
import { publicBase, statsUrl } from '../net/config';

export type ShareKind = 'race' | 'fit';

export interface ShareTarget {
  kind: ShareKind;
  code: string;
  /** The post's text (the link is added after it). */
  text: string;
}

interface ShareState {
  /** The last race's card code, from the server's `shareCode` (only this racer's own). */
  race: { race: number; code: string } | null;
  /** The open Share preview. */
  open: ShareTarget | null;
}

export const useShare = create<ShareState>(() => ({ race: null, open: null }));

export function setRaceShare(race: number, code: string): void {
  useShare.setState({ race: { race, code } });
}

export function openShare(t: ShareTarget): void {
  useShare.setState({ open: t });
}

export function closeShare(): void {
  useShare.setState({ open: null });
}

/** `https://play.kasseal.com/r/<code>` (race) or `/f/<code>` (outfit). */
export function shareLink(kind: ShareKind, code: string): string {
  return `${publicBase()}/${kind === 'race' ? 'r' : 'f'}/${encodeURIComponent(code)}`;
}

/** The card picture on the game server (`/play/og/<kind>/<code>.png`, beside `/stats`). */
export function cardImage(kind: ShareKind, code: string): string {
  return `${statsUrl().replace(/\/stats$/, '/play')}/og/${kind}/${encodeURIComponent(code)}.png`;
}

/** X's post box with the text and the link. */
export function xIntent(text: string, link: string): string {
  return `https://x.com/intent/post?text=${encodeURIComponent(`${text} ${link}`)}`;
}

/** 1:21.4 (a post's time: tenths). */
export function postTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor((seconds - m * 60) * 10) / 10;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}
