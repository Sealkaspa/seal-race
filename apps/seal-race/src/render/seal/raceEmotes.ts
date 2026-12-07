/**
 * The emotes in the race scene: on the finish lineup / podium, once a player has
 * crossed the finish line, and on the results screen. One SealEmotes per race mount, keyed by seat; Seals.tsx calls
 * `apply` for every standing seal after placing it. Emotes are only taken while this race is on screen (the race the
 * lobby prepares off-screen never plays one).
 */
import { useEffect, useMemo } from 'react';
import { SealEmotes } from './emotes';
import { onEmote, LOCAL_EMOTE } from '../../lobby/emotes';
import { useNet } from '../../net';
import { useUi } from '../../store';
import { PLAYER_SEAT } from '../../game/loop';
import type { RaceRunner } from '../../game/loop';

/** The seat of an emote's player id in this race (-1: not racing here). */
export function seatOfPlayer(from: string, humans: readonly { seat: number; id: string }[] | null | undefined, me?: string | null): number {
  if (from === LOCAL_EMOTE || (!!me && from === me)) return PLAYER_SEAT;
  return humans?.find((h) => h.id === from)?.seat ?? -1;
}

export function useRaceEmotes(runner: RaceRunner): SealEmotes {
  const fx = useMemo(() => new SealEmotes({ hearts: true }), []);
  useEffect(() => () => fx.dispose(), [fx]);
  useEffect(() => onEmote((ev) => {
    const screen = useUi.getState().screen;
    if (screen !== 'race' && screen !== 'results') return;
    const n = useNet.getState();
    const seat = seatOfPlayer(ev.from, n.race?.humans, n.me?.id);
    if (seat < 0 || seat >= runner.seats) return;
    // in the race a seal that has not finished is racing: never an emote on it
    if (screen === 'race' && (runner.state.seals[seat]?.finishTick ?? -1) < 0) return;
    fx.start(seat, ev.e, ev.offsetS, seat === PLAYER_SEAT);
  }), [fx, runner]);
  return fx;
}
