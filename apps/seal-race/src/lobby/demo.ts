/**
 * Review hook for screenshots and the browser check (`window.__sealLobby.demo`):
 * fills the lobby with stand-in players, one arrival at a time, and can show
 * a public room's banner, countdown and vote without a server. Local display
 * only: nothing is sent anywhere, and a real room snapshot replaces it.
 */
import { useLobby } from './store';
import { BODY_COLORS, DEFAULT_LOADOUT, LOBBY_SIZE } from './types';
import type { LobbyPlayer, PubInfo } from './types';

const NAMES = ['Flipper', 'Blubber', 'Aurora', 'Pebbles', 'Kelp', 'Nimbus', 'Splash', 'Tundra', 'Mochi'];

let timers: ReturnType<typeof setTimeout>[] = [];

export interface DemoOpts {
  /** ms between arrivals (0 = all at once). */
  every?: number;
  /** Show it as a public room with this pub block (times relative to now, ms). */
  pub?: Partial<Omit<PubInfo, 'startAt' | 'lockAt' | 'skipAt' | 'voteUntil'>> & { startIn?: number; skipIn?: number };
}

/** `n` players in total (you included), arriving one by one. */
export function demoLobby(n: number, o: DemoOpts = {}): void {
  for (const t of timers) clearTimeout(t);
  timers = [];
  const s = useLobby.getState();
  const you: LobbyPlayer = s.players.find((p) => p.id === s.youId) ?? {
    id: s.youId || 'me', name: 'You', slot: 0, ready: false, host: true, ping: null, loadout: { ...s.myLoadout },
  };
  const now = Date.now();
  const pub: PubInfo | null = o.pub ? {
    phase: o.pub.phase ?? 'filling',
    startAt: now + (o.pub.startIn ?? 24_000),
    lockAt: now + (o.pub.startIn ?? 24_000) - 5_000,
    humans: Math.min(LOBBY_SIZE, n),
    votes: o.pub.votes ?? { 'glacier-run': 0, 'ice-canyon': 0 },
    nextTrack: o.pub.nextTrack ?? s.track,
    startNow: o.pub.startNow ?? 0,
    skipAt: now + (o.pub.skipIn ?? 0),
    voteUntil: o.pub.phase === 'intermission' ? now + (o.pub.startIn ?? 24_000) - 10_000 : 0,
    startNowMine: o.pub.startNowMine ?? false,
    myVote: o.pub.myVote ?? null,
  } : null;
  useLobby.setState({
    menu: false, searching: false, queuePos: null, error: null, nameAsk: null,
    youId: you.id, hostId: pub ? '' : you.id, players: [{ ...you, slot: 0 }], kind: pub ? 'public' : 'private', pub,
    status: 'open', backend: s.backend ?? 'net', canInvite: true, code: s.code ?? 'DEMO42', phase: 'lobby',
  });
  const add = (i: number) => {
    const st = useLobby.getState();
    const p: LobbyPlayer = {
      id: `demo-${i}`, name: NAMES[(i - 1) % NAMES.length]!, slot: i, ready: i % 3 !== 0, host: false, ping: 30 + ((i * 37) % 140),
      loadout: { ...DEFAULT_LOADOUT, bodyColor: BODY_COLORS[i % BODY_COLORS.length]!.id },
    };
    const players = [...st.players, p];
    useLobby.setState({ players, ...(st.pub ? { pub: { ...st.pub, humans: players.length } } : {}) });
  };
  const every = o.every ?? 0;
  for (let i = 1; i < Math.min(LOBBY_SIZE, n); i++) {
    if (every <= 0) add(i);
    else timers.push(setTimeout(() => add(i), every * i));
  }
}

const MOVE_NAMES = ['Glacier', 'Krill', 'Puffin', 'Narwhal', 'Frost', 'Orca', 'Beluga', 'Floe', 'Skua'];

/** A merge between races: you stay, the room's others hop off, `n` racers of the bigger room hop on. */
export function demoMove(n: number): void {
  const s = useLobby.getState();
  const you = s.players.find((p) => p.id === s.youId);
  if (!you) return;
  const players: LobbyPlayer[] = [{ ...you, slot: 0 }];
  for (let i = 1; i < Math.min(LOBBY_SIZE, n); i++) {
    players.push({
      id: `move-${i}`, name: MOVE_NAMES[(i - 1) % MOVE_NAMES.length]!, slot: i, ready: false, host: false, ping: 40 + ((i * 29) % 120),
      loadout: { ...DEFAULT_LOADOUT, bodyColor: BODY_COLORS[(i + 2) % BODY_COLORS.length]!.id },
    });
  }
  useLobby.setState({ movedAt: Date.now(), code: 'MERGE7', players, ...(s.pub ? { pub: { ...s.pub, humans: players.length } } : {}) });
  setTimeout(() => { if (Date.now() - useLobby.getState().movedAt >= 2700) useLobby.setState({ movedAt: 0 }); }, 2800);
}

/** One more stand-in player (review hook): appended in join order. */
export function demoAdd(p: LobbyPlayer): void {
  const s = useLobby.getState();
  const players = [...s.players, { ...p, slot: s.players.length }];
  useLobby.setState({ players, ...(s.pub ? { pub: { ...s.pub, humans: players.length } } : {}) });
}
