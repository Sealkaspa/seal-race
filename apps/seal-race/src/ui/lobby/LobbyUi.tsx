/**
 * The lobby overlay (DOM over the 3-D lobby scene). First the Play menu
 * (Quick Race, Create private room, Join with code, Practice offline); in a
 * room:
 *  - top left: the Kasseal • Seal Race lockup with the small 3-D Kaspa badge
 *  - top centre: tabs LOBBY (active) and LOCKER (coming soon)
 *  - top right: settings (graphics, sound, leave); Esc opens it
 *  - left: TRACK (the host picks, the others see the choice)
 *  - right: PARTY (players, ready, ping, host; Invite; fill seats with bots)
 *  - bottom centre: Ready for everyone, Start race for the host, the 3-2-1
 *  - bottom left: the controls card (collapsible)
 * plus the invite panel, the name prompt, room messages and the launch veil.
 * A public (Quick Race) room has no host and no Ready: a banner with
 * "6 / 10 racers" and the countdown, Start now after 10 s, the track vote
 * between races, and Leave back to the menu.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { TRACK_IDS, useUi } from '../../store';
import { SEATS } from '../../game/sim';
import { RaceShareStrip } from '../../share/RaceShareButton'; // SHARE
import type { TrackId } from '../../store';
import { AudioSettings, Btn, ControlsList, Crown, GraphicsSettings, QualityToastView, Switch } from '../common';
import { KaspaLogo3D } from '../KaspaLogo3D';
import { TRACK_BRAND, trackBrand } from '../brand';
import { tracks } from '@kasseal/seal-race-sim';
import { bestOf, countFinish } from '../personalBest';
import {
  allReady, cancelQuickRace, createPrivateRoom, enterLobby, isHost, joinLobby, joinWithCode, leaveLobby, me, offlineLobby, openMenu,
  pressStartNow, quickRace, retryLastChoice, roomFromUrl, setBotCount, setLobbyTrack, setReady, showToast, startRace, submitName, useLobby,
  voteTrack, watchStats,
} from '../../lobby/store';
import type { LobbyState } from '../../lobby/store';
import { bodyHex, cleanName, LOBBY_SIZE, NAME_MAX, NAME_MIN, nameOk } from '../../lobby/types';
import { FLAGS } from '../../chain/flags'; // Race on Kaspa switches (off: as before)
import { KaspaDepositChip, KaspaRoomStrip } from '../../chain/lite';
import { KaspaPopsSetting, OwnSendNotes, useRaceBlockText } from '../../chain/bits';
import { RaceChainSummary } from '../../chain/summary';
import { chainHooks } from '../../chain/hooks';
import type { LobbyError, PubInfo } from '../../lobby/types';
import { effectiveBots, stepBots } from '../../lobby/bots';
import { fmtClock, overlayOf, parseRoomCode, pubBanner, startNowState, statsLine, voteState, waitShare } from '../../lobby/matchmaking';
import { qrMatrix, qrPath } from '../../lobby/qr';
import { lobbyFx } from '../../lobby/LobbyScene';
import { fmtTime, ordinalSuffix } from '../Hud';
import { ChatPanel } from './ChatPanel'; // CHAT
import { IdentityLayer, IdentityTabs, SignInChip } from '../../identity/lite'; // IDENTITY (the rest loads on first use)
import './lobby.css';

// ------------------------------------------------------------------ small parts

/** A track's vote on its card between public races. */
interface CardVote { count: number; mine: boolean; leading: boolean }

/** "1:21.40" best on this browser, else the track's length. */
function TrackFact({ id }: { id: TrackId }) {
  const best = bestOf(id);
  const km = (tracks[id]?.length ?? 0) / 1e6;
  return (
    <span className="tk-facts">
      {best !== null ? <span>Best <b>{fmtTime(best)}</b></span> : null}
      {km > 0 && <span>{km.toFixed(1)} km</span>}
      <span>{TRACK_BRAND[id].tag}</span>
    </span>
  );
}

const CHECK = <svg viewBox="0 0 16 16" aria-hidden><path d="M4 8.3l2.6 2.5L12 5.4" fill="none" stroke="#0b1f2e" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /></svg>;

function TrackPick({ id, selected, canPick, vote, onPick }: { id: TrackId; selected: boolean; canPick: boolean; vote?: CardVote | null; onPick?: () => void }) {
  const b = trackBrand(id);
  const voting = !!vote;
  return (
    <button
      type="button"
      className={`track-card lobby-track ${id}${selected ? ' selected' : ''}${canPick || voting ? '' : ' locked'}${voting ? ' vote-card' : ''}${vote?.mine ? ' my-vote' : ''}`}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => { if (onPick) onPick(); else if (canPick && !selected) setLobbyTrack(id); }}
      aria-pressed={voting ? vote.mine : selected}
      disabled={!voting && !canPick && !selected}
    >
      <div className="art">
        <img className="key" src={b.art} alt="" draggable={false} />
        <div className="shade" />
        <img className="track-logo" src={b.logo} alt="" draggable={false} />
        {voting && <span className={`badge vote-badge${vote.leading ? ' lead' : ''}`}><b>{vote.count}</b> {vote.count === 1 ? 'vote' : 'votes'}</span>}
      </div>
      <div className="meta">
        <h3>{b.name}<span className="tk-check">{CHECK}</span></h3>
        <p className="blurb">{voting ? (vote.mine ? 'Your vote · click another to change' : 'Click to vote for this track') : b.blurb}</p>
        <TrackFact id={id} />
      </div>
    </button>
  );
}

function TrackPanel() {
  const track = useLobby((s) => s.track);
  const host = useLobby(isHost);
  const pub = useLobby((s) => s.pub);
  const hostName = useLobby((s) => s.players.find((p) => p.id === s.hostId)?.name ?? 'the host');
  const now = useNow(!!pub, 500);
  if (pub) {
    const v = voteState(pub, now);
    return (
      <aside className="glass lobby-panel lobby-left rise d2">
        <div className="panel-head">
          <div className="eyebrow">{v.open ? 'Vote the next track' : 'Track'}</div>
          <span className="panel-note">{v.open ? 'Most votes wins' : pub.phase === 'intermission' ? 'Votes closed' : 'This room races here'}</span>
        </div>
        <div className="lobby-tracks">
          {TRACK_IDS.map((id) => (
            <TrackPick
              key={id}
              id={id}
              selected={(pub.phase === 'intermission' ? pub.nextTrack : track) === id}
              canPick={false}
              vote={v.open ? { count: v.votes[id], mine: v.mine === id, leading: v.leading === id } : null}
              {...(v.open ? { onPick: () => { if (v.mine !== id) voteTrack(id); } } : {})}
            />
          ))}
        </div>
      </aside>
    );
  }
  return (
    <aside className="glass lobby-panel lobby-left rise d2">
      <div className="panel-head">
        <div className="eyebrow">Track</div>
        <span className="panel-note">{host ? 'You pick' : `${hostName} picks`}</span>
      </div>
      <div className="lobby-tracks">
        {TRACK_IDS.map((id) => <TrackPick key={id} id={id} selected={track === id} canPick={host} />)}
      </div>
    </aside>
  );
}

function PingDots({ ms }: { ms: number | null }) {
  if (ms === null) return <span className="ping none" title="Ping">–</span>;
  const q = ms < 80 ? 3 : ms < 160 ? 2 : 1;
  return (
    <span className={`ping q${q}`} title={`${ms} ms`}>
      <i /><i /><i /><b>{ms}</b>
    </span>
  );
}

function PartyPanel() {
  const players = useLobby((s) => s.players);
  const youId = useLobby((s) => s.youId);
  const hostId = useLobby((s) => s.hostId);
  const bots = useLobby((s) => s.bots);
  const canInvite = useLobby((s) => s.canInvite);
  const backend = useLobby((s) => s.backend);
  const pub = useLobby((s) => s.pub);
  const host = useLobby(isHost);
  const sorted = useMemo(() => [...players].sort((a, b) => a.slot - b.slot), [players]);
  const humans = players.filter((p) => !p.bot).length;
  const open = LOBBY_SIZE - sorted.length;
  const standing = effectiveBots(humans, bots);
  // the host picks how many bots race: the stepper, a click on an open seat (+1) or on a bot (-1)
  const canBots = host && !pub;
  const addBot = () => { if (canBots && standing < LOBBY_SIZE - humans) setBotCount(stepBots(humans, bots, +1)); };
  const removeBot = () => { if (canBots && standing > 0) setBotCount(stepBots(humans, bots, -1)); };
  return (
    <aside className={`glass lobby-panel lobby-right rise d2${sorted.length + Math.max(0, open) > 5 ? ' crowd' : ''}`}>
      <div className="panel-head">
        <div className="eyebrow">{pub ? 'Racers' : 'Party'}</div>
        <span className="panel-note">{humans} / {LOBBY_SIZE}</span>
      </div>
      <ul className="party-list">
        {sorted.map((p) => (
          <li
            key={p.id}
            className={`${p.id === youId ? 'you' : ''} ${p.ready ? 'ready' : ''}${pub ? ' pub' : ''}${p.bot ? ' bot-row' : ''}${p.bot && canBots ? ' clickable' : ''}`}
            {...(p.bot && canBots ? { onClick: removeBot, title: 'Remove this bot' } : {})}
          >
            <span className="swatch" style={{ background: bodyHex(p.loadout.bodyColor) ?? '#70c7ba' }} />
            <span className="nm">
              {p.name}
              {p.id === youId && <em>you</em>}
              {p.bot && <em className="bot">bot</em>}
            </span>
            {!pub && p.id === hostId && <span className="host-crown" title="Host"><Crown /></span>}
            {!pub && (p.bot
              ? <span className="rd bot-rd">{canBots ? <>Remove <b>×</b></> : 'Bot'}</span>
              : <span className={`rd ${p.ready || p.id === hostId ? 'on' : ''}`}>{p.id === hostId ? 'Host' : p.ready ? 'Ready' : 'Not ready'}</span>)}
            {!p.bot && <PingDots ms={!pub && p.id === hostId ? null : p.ping} />}
          </li>
        ))}
        {Array.from({ length: Math.max(0, open) }, (_, i) => (
          <li key={`e${i}`} className={`empty${canBots ? ' clickable' : ''}`} {...(canBots ? { onClick: addBot, title: 'Add a bot here' } : {})}>
            <span className="swatch" />
            <span className="nm">Open seat</span>
            {canBots && <span className="rd add-rd">+ Bot</span>}
          </li>
        ))}
      </ul>
      {pub ? (
        // no invites in a public room: friends use a private room, or Quick Race
        <p className="panel-fine pub-fine">Empty seats get test bots when the race starts, so ten seals always race.</p>
      ) : (
        <>
          <Btn className="btn invite-btn" disabled={!canInvite} onClick={() => useLobby.setState({ inviteOpen: true })}>
            <span className="plus">+</span> Invite friends
          </Btn>
          {backend === 'offline' && <p className="panel-fine">Practice offline: no room server here, so invites are off. Pick how many test bots you race.</p>}
          <div className="divider" />
          <div className="setting-row bots-row">
            <span>Bots<span className="sub">{humans + standing} {humans + standing === 1 ? 'seal races' : 'seals race'}{host ? '' : ' · the host decides'}</span></span>
            <div className="bot-stepper" role="group" aria-label="Number of bots">
              <button type="button" className="step" aria-label="One bot fewer" disabled={!canBots || standing <= 0} onMouseDown={(e) => e.preventDefault()} onClick={removeBot}>−</button>
              <b className="bot-n" aria-live="polite">{standing}</b>
              <button type="button" className="step" aria-label="One bot more" disabled={!canBots || standing >= LOBBY_SIZE - humans} onMouseDown={(e) => e.preventDefault()} onClick={addBot}>+</button>
            </div>
          </div>
        </>
      )}
    </aside>
  );
}

function SettingsPop() {
  const open = useLobby((s) => s.settingsOpen);
  const inRoom = useLobby((s) => !s.menu && (s.backend !== null || s.status === 'connecting'));
  return (
    <div className="lobby-settings">
      <Btn className={`icon-btn ${open ? 'on' : ''}`} aria-label="Settings" onClick={() => useLobby.setState({ settingsOpen: !open })}>
        <svg viewBox="0 0 24 24" aria-hidden><path d="M12 8.6a3.4 3.4 0 1 0 0 6.8 3.4 3.4 0 0 0 0-6.8Zm8.2 4.6-.1-2.4 2-1.6-2-3.5-2.4.9-2-1.2L15.3 3h-4l-.4 2.4-2 1.2-2.4-.9-2 3.5 2 1.6v2.4l-2 1.6 2 3.5 2.4-.9 2 1.2.4 2.4h4l.4-2.4 2-1.2 2.4.9 2-3.5Z" /></svg>
        <span className="cap">Esc</span>
      </Btn>
      {open && (
        <div className="glass settings-pop" role="dialog" aria-label="Settings">
          <div className="eyebrow">Settings</div>
          <GraphicsSettings />
          <div className="divider" />
          <AudioSettings />
          <KaspaPopsSetting />{/* (switch off: nothing) */}
          {inRoom && (
            <>
              <div className="divider" />
              <Btn className="btn leave-btn" onClick={leaveLobby}>Leave room<span className="sub">back to the menu</span></Btn>
            </>
          )}
        </div>
      )}
    </div>
  );
}

const CONTROLS_SEEN = 'sealRace.controlsSeen';

/** How to race: open on the first visit, folded after that (it shares the left column with the track picker). */
function ControlsCard() {
  const [open, setOpenState] = useState(() => { try { return !localStorage.getItem(CONTROLS_SEEN); } catch { return true; } });
  const setOpen = (v: boolean) => { setOpenState(v); try { localStorage.setItem(CONTROLS_SEEN, '1'); } catch { /* private mode */ } };
  useEffect(() => { try { localStorage.setItem(CONTROLS_SEEN, '1'); } catch { /* private mode */ } }, []);
  return (
    <div className={`glass lobby-controls rise d3 ${open ? 'open' : ''}`}>
      <button type="button" className="controls-head" onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="eyebrow">How to race</span>
        <span className="chev">{open ? '–' : '+'}</span>
      </button>
      {open && <ControlsList compact />}
      {open && (
        <div className="ctl-list">
          <div className="ctl"><span className="keys-of"><span className="cap">1</span><span className="cap">2</span><span className="cap">3</span></span><span className="what"><b>Emotes</b> <small>in the lobby and after the finish</small></span></div>
          <div className="ctl"><span className="keys-of"><span className="cap">↓</span></span><span className="what"><b>Emote picker</b></span></div>
          <div className="ctl"><span className="keys-of"><span className="cap">H</span></span><span className="what"><b>Send love ❤</b></span></div>
        </div>
      )}
    </div>
  );
}

function useNow(active: boolean, ms = 100): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(id);
  }, [active, ms]);
  return now;
}

function Countdown() {
  const phase = useLobby((s) => s.phase);
  const at = useLobby((s) => s.countdownAt);
  const now = useNow(phase === 'countdown', 50);
  if (phase !== 'countdown') return null;
  const left = Math.ceil((at - now) / 1000);
  if (left < 1 || left > 3) return null;
  return (
    <div className="countdown lobby-cd">
      <div key={left} className="cd-num">{left}</div>
    </div>
  );
}

function BottomBar() {
  const pub = useLobby((s) => s.pub);
  return pub ? <PubBottomBar pub={pub} /> : <PrivateBottomBar />;
}

function PrivateBottomBar() {
  const s = useLobby();
  const mine = me(s);
  const host = isHost(s);
  const ready = !!mine?.ready;
  const everyone = allReady(s);
  const waiting = s.players.filter((p) => !p.ready && p.id !== s.hostId).length;
  const post = s.view === 'post';
  const counting = s.phase === 'countdown';
  const raceOn = s.phase === 'race' && post;
  let hint: ReactNode;
  if (counting) hint = 'Get ready!';
  else if (raceOn) hint = 'The host is still on the results screen';
  else if (host) hint = everyone ? 'Everyone is ready' : `Waiting for ${waiting} ${waiting === 1 ? 'player' : 'players'} to be ready`;
  else hint = ready ? 'Waiting for the host to start' : 'Press Ready when you are set';
  // Race on Kaspa: no deposit that can race (withdrawn, spent): the button asks for one (the press opens the deposit card)
  const needs = useRaceBlockText();
  return (
    <div className="lobby-bottom rise d3">
      {post && <PostCard />}
      <KaspaRoomStrip />{/* Top up to race (switch off: nothing) */}
      <div className="lobby-actions">
        {!host && (
          <Btn className={`btn big ready-btn ${ready ? 'on' : ''}`} disabled={counting} onClick={() => setReady(!ready)}>
            {ready ? <><span className="tick">✓</span> Ready</> : needs ?? (post ? 'Play again' : 'Ready')} <span className="cap wide">Enter</span>
          </Btn>
        )}
        {host && (
          <Btn className="btn primary big start-btn" disabled={(!everyone && !needs) || counting || raceOn} onClick={startRace}>
            {needs ?? (post ? 'Play again' : 'Start race')} <span className="cap wide">Enter</span>
          </Btn>
        )}
      </div>
      <div className="lobby-hint">{hint}</div>
      <div className="fine">{FINE}</div>
    </div>
  );
}

/** Keep the typed name while the deposit card takes over a join (the join resumes with it). */
function saveNameOnly(name: string): void {
  try { localStorage.setItem('sealRace.name', name); } catch { /* private mode */ }
  useLobby.setState({ nameAsk: null });
}

/** The footer line (every race on Kaspa once the switch is on). */
const FINE = FLAGS.onChain ? 'Every race is on Kaspa · no prizes' : FLAGS.walletRequired ? 'Testnet · wallet sign-in · no prizes' : 'Testnet practice · no wallet, no funds, no prizes';

/** A public room: no Ready, no host. Start now (after 10 s, every human), Leave, and the post-race card. */
function PubBottomBar({ pub }: { pub: PubInfo }) {
  const post = useLobby((s) => s.view === 'post');
  const now = useNow(true, 250);
  const sn = startNowState(pub, now);
  const going = pub.phase === 'locked' || pub.phase === 'loading' || pub.phase === 'racing';
  let hint: ReactNode;
  if (going) hint = 'Get ready!';
  else if (sn.show) hint = sn.hint;
  else if (pub.phase === 'intermission') hint = 'Vote the next track · new racers can still join';
  else if (sn.unlockIn !== null) hint = `Waiting for racers · Start now in ${fmtClock(sn.unlockIn)}`;
  else hint = 'The race starts with whoever is here when the timer ends';
  // Race on Kaspa: without a deposit that can race you sit the next race out; the button asks for one
  const needs = useRaceBlockText();
  if (needs && !going) hint = 'You sit the next race out until you deposit';
  return (
    <div className="lobby-bottom rise d3">
      {post && <PostCard />}
      <KaspaRoomStrip />{/* Top up to race (switch off: nothing) */}
      <div className="lobby-actions">
        <Btn className="btn big leave-room-btn" disabled={going} onClick={leaveLobby}>Leave</Btn>
        {needs && !going && <Btn className="btn primary big start-now-btn" onClick={() => pressStartNow(true)}>{needs} <span className="cap wide">Enter</span></Btn>}
        {!needs && sn.show && (
          <Btn className={`btn primary big start-now-btn ${sn.pressed ? 'on' : ''}${!sn.pressed && pub.startAt - now > 15_000 ? ' nudge' : ''}`} onClick={() => pressStartNow(!sn.pressed)}>
            {sn.label} <span className="cap wide">Enter</span>
          </Btn>
        )}
      </div>
      <div className="lobby-hint">{hint}</div>
      <div className="fine">{FINE}</div>
    </div>
  );
}

/** Top centre in a public room: "Public race · Glacier Run · 6 / 10 racers · starts in 0:24". */
function PubBanner() {
  const pub = useLobby((s) => s.pub);
  const track = useLobby((s) => s.track);
  const now = useNow(!!pub, 200);
  // the longest wait seen this round: the bar drains over the real wait (40–90 s), not a fixed 40 s
  const round = useRef({ key: '', total: 0 });
  if (!pub) return null;
  const b = pubBanner(pub, track, now);
  const key = `${pub.phase === 'intermission' ? 'i' : 'f'}`;
  if (round.current.key !== key) round.current = { key, total: 0 };
  round.current.total = Math.max(round.current.total, b.left);
  return (
    <div className={`pub-banner glass rise d1${b.full ? ' full' : ''}${b.big !== null ? ' final' : ''}`} role="status" aria-live="polite">
      <div className="pb-head"><span className="pb-title">{b.title}</span><span className="pb-dot" /><span className="pb-track">{b.track}</span></div>
      <div className="pb-main">
        <span className="pb-count"><b>{pub.humans}</b> / {LOBBY_SIZE} racers{b.full ? <em> · full!</em> : null}</span>
        <span className="pb-timer">{b.timer}</span>
      </div>
      {b.sub && <div className="pb-sub">{b.sub}</div>}
      <span className="pb-bar" style={{ transform: `scaleX(${waitShare(b.left, round.current.total)})` }} />
    </div>
  );
}

/** The big 5-4-3-2-1 before a public race (the race keeps its own 3-2-1 after the loading screen). */
function PubCountdown() {
  const pub = useLobby((s) => s.pub);
  const track = useLobby((s) => s.track);
  const now = useNow(!!pub, 50);
  if (!pub) return null;
  const big = pubBanner(pub, track, now).big;
  if (big === null) return null;
  return (
    <div className="countdown lobby-cd pub-cd">
      <div key={big} className="cd-num">{big}</div>
    </div>
  );
}

/** The result whose card is minimized (for the rest of this lobby visit): a new result opens expanded again. */
let postMinFor: string | null = null;

/**
 * Back in the room after a race: the top three and your place (a PB badge for a best on this browser), your stats,
 * the race's On Kaspa block (Race on Kaspa on), and Share. With Race on Kaspa off it is the ranking alone.
 * "–" in its header folds it to a small chip ("7th · 1:42.65 · Results ▴") clear of the seals; the chip opens it again.
 * Play again / Ready / Start race sit under it either way.
 */
function PostCard() {
  const res = useLobby((s) => s.lastResults);
  const rows = useLobby((s) => s.myResults);
  const youId = useLobby((s) => s.youId);
  const track = useUi((s) => s.track);
  const key = res?.map((r) => `${r.place}:${r.name}:${r.timeS ?? 'dnf'}`).join('|') ?? '';
  const [min, setMinState] = useState(() => !!key && postMinFor === key);
  useEffect(() => { setMinState(!!key && postMinFor === key); }, [key]);
  const setMin = (v: boolean) => { postMinFor = v ? key : null; setMinState(v); };
  if (!res?.length) return null;
  const mine = rows?.find((r) => r.isPlayer);
  const win = res[0]!;
  const pb = rows && mine && !mine.dnf ? countFinish(rows, track, mine.timeS).pb : false;
  const top = res.filter((r) => !r.dnf).slice(0, 3);
  const meIn = (r: { playerId: string | null; place: number }) => (r.playerId !== null && r.playerId === youId) || (!!mine && r.place === mine.place);
  const gap = mine && mine.timeS !== null && win.timeS !== null && mine.place > 1 ? mine.timeS - win.timeS : null;
  const b = trackBrand(track);
  if (min) {
    const place = !mine ? null : mine.dnf || mine.timeS === null ? 'DNF' : <>{mine.place}<sup>{ordinalSuffix(mine.place)}</sup></>;
    return (
      <button type="button" className="glass post-chip" aria-expanded={false} aria-label={`Show the ${b.name} results`} onMouseDown={(e) => e.preventDefault()} onClick={() => setMin(false)}>
        <img src={b.logo} alt="" draggable={false} />
        {place !== null && <span className="pc-place">{place}</span>}
        {mine && mine.timeS !== null && <span className="pc-time">{fmtTime(mine.timeS)}</span>}
        {pb && <em className="pb">New best</em>}
        <span className="pc-open">Results <span aria-hidden>▴</span></span>
      </button>
    );
  }
  return (
    <div className={`glass post-card${FLAGS.onChain ? ' chain' : ''}`}>
      <div className="post-head">
        <img src={b.logo} alt="" draggable={false} />
        <span className="eyebrow">{b.name} · results</span>
        <button type="button" className="post-min" aria-label="Minimize the results" title="Minimize" aria-expanded onMouseDown={(e) => e.preventDefault()} onClick={() => setMin(true)}>–</button>
      </div>
      <div className="post-rank">
        <ol className="post-top">
          {top.map((r) => (
            <li key={r.place} className={`p${r.place}${meIn(r) ? ' me' : ''}`}>
              <span className="pl">{r.place === 1 ? <Crown /> : r.place}</span>
              <span className="nm">{meIn(r) ? 'You' : r.name}</span>
              <span className="tm">{r.timeS !== null ? fmtTime(r.timeS) : 'DNF'}</span>
            </li>
          ))}
        </ol>
        {mine && (
          <div className={`post-you${mine.place === 1 && !mine.dnf ? ' win' : ''}`}>
            <div className="big">{mine.dnf || mine.timeS === null ? 'DNF' : <>{mine.place}<sup>{ordinalSuffix(mine.place)}</sup></>}</div>
            <div className="lines">
              <span className="t">{mine.timeS !== null ? fmtTime(mine.timeS) : 'Did not finish'}{pb && <em className="pb">New best</em>}</span>
              <span className="s">{gap !== null ? `+${gap.toFixed(2)} behind · ` : mine.place === 1 && !mine.dnf ? 'Winner · ' : ''}{mine.fish} fish · {mine.coins ?? 0} {(mine.coins ?? 0) === 1 ? 'coin' : 'coins'}</span>
              {mine.auto && <span className="s">Auto-driven part of the race</span>}
            </div>
          </div>
        )}
      </div>
      <RaceChainSummary where="post" />{/* (switch off: nothing) */}
      <RaceShareStrip />{/* SHARE: networked races only (offline practice has no card) */}
    </div>
  );
}

// ------------------------------------------------------------------ invite panel

function QrCode({ text }: { text: string }) {
  const svg = useMemo(() => {
    try {
      const m = qrMatrix(text);
      return { d: qrPath(m, 2), n: m.length + 4 };
    } catch { return null; }
  }, [text]);
  if (!svg) return null;
  return (
    <svg className="qr" viewBox={`0 0 ${svg.n} ${svg.n}`} shapeRendering="crispEdges" role="img" aria-label="QR code of the invite link">
      <rect width={svg.n} height={svg.n} fill="#fff" />
      <path d={svg.d} fill="#0b1f2e" />
    </svg>
  );
}

function InvitePanel() {
  const open = useLobby((s) => s.inviteOpen);
  const url = useLobby((s) => s.inviteUrl);
  const code = useLobby((s) => s.code);
  const toast = useLobby((s) => s.toast);
  const pub = useLobby((s) => s.pub !== null && s.pub !== undefined);
  const [showQr, setShowQr] = useState(true);
  if (!open) return null;
  const close = () => useLobby.setState({ inviteOpen: false });
  const copy = async () => {
    if (!url) return;
    try {
      // some browsers never settle the clipboard promise without permission: give up after a moment
      await Promise.race([navigator.clipboard.writeText(url), new Promise((_, no) => setTimeout(() => no(new Error('clipboard timeout')), 700))]);
    } catch {
      // older browsers: select a hidden field
      const ta = document.createElement('textarea');
      ta.value = url; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); } catch { /* nothing */ }
      ta.remove();
    }
    showToast('Copied!');
  };
  return (
    <div className="lobby-modal-wrap" onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}>
      <div className="glass lobby-modal invite-panel" role="dialog" aria-label="Invite friends">
        <button type="button" className="modal-x" aria-label="Close" onClick={close}>×</button>
        <div className="eyebrow">Invite friends</div>
        <h2>{pub ? 'Invite a friend to this room' : `Race with up to ${LOBBY_SIZE - 1} friends`}</h2>
        <p className="modal-sub">{pub ? 'Send the link. It works while this room has open seats; after that, a Quick Race puts them in the next room.' : 'Send them the link. They open it, pick a name and land on a pedestal next to you. No wallet needed.'}</p>
        <div className={`room-code-big ${(code ?? '').length > 7 ? 'long' : ''}`} aria-label="Room code">
          {(code ?? '------').split('').map((ch, i) => <span key={i}>{ch}</span>)}
        </div>
        <div className="link-row">
          <input readOnly value={url ?? ''} onFocus={(e) => e.currentTarget.select()} aria-label="Invite link" />
          <Btn className="btn primary" onClick={() => void copy()}>Copy link</Btn>
          {toast && <span key={toast.id} className="copied">{toast.text}</span>}
        </div>
        <div className="qr-row">
          <label className="qr-toggle">
            <Switch label="Show QR code" on={showQr} onToggle={() => setShowQr(!showQr)} />
            <span>QR code</span>
          </label>
          {showQr && url && <QrCode text={url} />}
        </div>
        <p className="fine">Made on this device; the link is not sent anywhere by the game.</p>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ name prompt + room messages

function NamePrompt() {
  const ask = useLobby((s) => s.nameAsk);
  const [name, setName] = useState(() => {
    try { return localStorage.getItem('sealRace.name') ?? ''; } catch { return ''; }
  });
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ask) setTimeout(() => input.current?.focus(), 60); }, [ask]);
  if (!ask) return null;
  const clean = cleanName(name);
  const ok = nameOk(clean);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    if (ask.mode === 'join' && ask.code) { if (!chainHooks?.beforePlay({ kind: 'join', code: ask.code, name: clean })) joinLobby(ask.code, clean); else saveNameOnly(clean); }
    else {
      // dropping an invite for the menu: forget ?room= so a reload doesn't ask again
      if (roomFromUrl()) history.replaceState(null, '', location.pathname);
      submitName(clean);
    }
  };
  return (
    <div className="lobby-modal-wrap">
      <form className="glass lobby-modal name-modal" onSubmit={submit}>
        <div className="eyebrow">{ask.mode === 'join' ? `Joining room ${ask.code}` : 'Seal Race'}</div>
        <h2>{ask.mode === 'join' ? 'Pick a display name' : 'What should we call you?'}</h2>
        <p className="modal-sub">Shown above your seal. {NAME_MIN}–{NAME_MAX} characters.{FLAGS.walletRequired ? ' Your wallet is connected: this is the name others see in the room.' : ' No wallet, no sign-up.'}</p>
        <input
          ref={input}
          className="name-input"
          value={name}
          maxLength={NAME_MAX + 4}
          placeholder="e.g. Flipper"
          onChange={(e) => setName(e.target.value)}
          aria-label="Display name"
          autoComplete="nickname"
          spellCheck={false}
        />
        <div className={`name-rule ${clean.length === 0 ? '' : ok ? 'ok' : 'bad'}`}>
          {clean.length === 0 ? `${NAME_MIN}–${NAME_MAX} characters` : ok ? 'Looks good' : clean.length < NAME_MIN ? `At least ${NAME_MIN} characters` : 'Letters, numbers, space, - _ . only'}
        </div>
        <div className="modal-actions">
          {ask.mode === 'join' && <Btn className="btn" onClick={() => { if (roomFromUrl()) history.replaceState(null, '', location.pathname); useLobby.setState({ nameAsk: { mode: 'host', code: null } }); }}>Not this room</Btn>}
          <button type="submit" className="btn primary" disabled={!ok}>{ask.mode === 'join' ? 'Join room' : 'Continue'} <span className="cap wide">Enter</span></button>
        </div>
      </form>
    </div>
  );
}

const ERRORS: Record<Exclude<LobbyError, null>, { title: string; text: string; retry?: string }> = {
  full: { title: 'This room is full', text: `${LOBBY_SIZE} seals is the limit. Press Quick Race to join another room, or race solo.` },
  closed: { title: 'This room is closed', text: 'The link has run out, the room was closed, or its race has already started.' },
  expired: { title: 'This invite has expired', text: 'Ask your friend for a fresh link, or press Quick Race.' },
  'host-left': { title: 'The host left', text: 'The room closed when its host left. Back to the menu, or race solo.' },
  unreachable: { title: "Can't reach the game server", text: 'You can still race offline: test bots fill the seats.', retry: 'Try again' },
  name: { title: 'That name is taken', text: 'Pick another display name.' },
  busy: { title: 'Too many tries', text: 'The server is limiting new rooms from your connection for a moment. Wait a minute and try again, or race solo.', retry: 'Try again' },
  cooldown: { title: 'Quick Race is cooling down', text: 'You left a few races just before the start, so Quick Race is paused for a minute. A private room or a solo race still works.', retry: 'Try again' },
  'server-full': { title: 'The game server is full', text: 'Every room is in use right now. Try again in a moment, or race solo.', retry: 'Try again' },
};

function RoomMessage() {
  const err = useLobby((s) => s.error);
  const detail = useLobby((s) => s.errorText);
  if (!err) return null;
  const e = ERRORS[err];
  return (
    <div className="lobby-modal-wrap">
      <div className="glass lobby-modal msg-modal" role="alertdialog" aria-label={e.title}>
        <div className="msg-icon" aria-hidden>!</div>
        <h2>{e.title}</h2>
        <p className="modal-sub">{err === 'cooldown' && detail ? `${detail} A private room or a solo race still works.` : e.text}</p>
        <div className="modal-actions">
          <Btn className="btn" onClick={openMenu}>Back to menu</Btn>
          {e.retry && <Btn className="btn" onClick={retryLastChoice}>{e.retry}</Btn>}
          {!FLAGS.walletRequired && <Btn className="btn primary" onClick={offlineLobby}>Race solo</Btn>}
        </div>
      </div>
    </div>
  );
}

/** A merge between races moved you to a bigger room: a short, friendly note (not a disconnect). */
function MoveCard() {
  const movedAt = useLobby((s) => s.movedAt);
  const humans = useLobby((s) => s.pub?.humans ?? s.players.length);
  if (!movedAt) return null;
  return (
    <div key={movedAt} className="move-card glass" role="status" aria-live="polite">
      <span className="move-hop" aria-hidden><i /><i /><i /></span>
      <span className="move-t">Moving you to a bigger room…</span>
      <span className="move-sub">{humans} racers here · same countdown rules</span>
    </div>
  );
}

/** Removed from a public room after sitting out two races. */
function StillThereCard() {
  const on = useLobby((s) => s.stillThere);
  if (!on) return null;
  return (
    <div className="lobby-modal-wrap">
      <div className="glass lobby-modal msg-modal still-there" role="alertdialog" aria-label="Still there?">
        <div className="msg-icon teal" aria-hidden>?</div>
        <h2>Still there?</h2>
        <p className="modal-sub">You sat out two races, so your seat went to someone who is racing. Jump back in whenever you like.</p>
        <div className="modal-actions">
          <Btn className="btn" onClick={() => useLobby.setState({ stillThere: false })}>Back to menu</Btn>
          <Btn className="btn primary" onClick={quickRace}>Quick Race <span className="cap wide">Enter</span></Btn>
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ the Play menu

function useStatsWhile(on: boolean): void {
  useEffect(() => {
    if (!on) return;
    watchStats(true);
    return () => watchStats(false);
  }, [on]);
}

/** The first screen over the 3-D lobby: Quick Race (Enter), Create private room, Join with code, Practice offline. */
function PlayPanel() {
  const s = useLobby();
  const ov = overlayOf({ nameAsk: false, error: s.error, stillThere: s.stillThere, menu: s.menu, searching: s.searching, queuePos: s.queuePos });
  const shown = ov === 'menu' || ov === 'searching' || ov === 'queued';
  useStatsWhile(shown);
  const [joining, setJoining] = useState(false);
  const [code, setCode] = useState('');
  const codeRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (joining) setTimeout(() => codeRef.current?.focus(), 30); }, [joining]);
  if (!shown) return null;
  const name = s.players[0]?.name ?? '';
  const line = statsLine(s.stats);
  const parsed = parseRoomCode(code);
  const quickNeeds = useRaceBlockText();
  const submitCode = (e: FormEvent) => {
    e.preventDefault();
    if (!joinWithCode(code)) showToast("That doesn't look like a room code", 2200);
  };
  return (
    <aside className="glass play-panel rise d2" aria-label="Play">
      {ov === 'menu' && (
        <>
          <div className="panel-head">
            <div className="eyebrow">Play</div>
            <button type="button" className="as-link panel-note" onMouseDown={(e) => e.preventDefault()} onClick={() => useLobby.setState({ nameAsk: { mode: 'host', code: null } })}>
              Racing as <b>{name}</b> · change
            </button>
          </div>
          <Btn className="btn primary big quick-btn" onClick={quickRace}>
            <span className="qr-main">{quickNeeds ?? 'Quick Race'}</span>
            <span className="cap wide">Enter</span>
          </Btn>
          <div className="play-stats" aria-live="polite">{line ? <><i className="live-dot" />{line}</> : 'Up to 10 seals · bots fill empty seats'}</div>
          <div className="play-row">
            <Btn className="btn" onClick={createPrivateRoom}>Create private room</Btn>
            <Btn className={`btn ${joining ? 'on' : ''}`} onClick={() => setJoining(!joining)}>Join with code</Btn>
          </div>
          {joining && (
            <form className="join-row" onSubmit={submitCode}>
              <input
                ref={codeRef}
                className="code-input"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="Room code or invite link"
                aria-label="Room code or invite link"
                spellCheck={false}
                autoComplete="off"
                maxLength={200}
              />
              <button type="submit" className="btn primary" disabled={!parsed}>Join</button>
            </form>
          )}
          {!FLAGS.walletRequired && <button type="button" className="as-link practice-link" onMouseDown={(e) => e.preventDefault()} onClick={offlineLobby}>Practice offline</button>}{/* no practice without a wallet */}
        </>
      )}
      {ov === 'searching' && (
        <div className="play-wait">
          <div className="eyebrow">Quick Race</div>
          <div className="wait-row"><span className="spin" aria-hidden /> Finding a race…</div>
          <p className="panel-fine">Into the fullest room that is still filling.</p>
          <Btn className="btn" onClick={cancelQuickRace}>Cancel <span className="cap">Esc</span></Btn>
        </div>
      )}
      {ov === 'queued' && (
        <div className="play-wait">
          <div className="eyebrow">Waiting for a seat</div>
          <div className="queue-pos"><span>You are</span><b>#{s.queuePos}</b><span>in line</span></div>
          <p className="panel-fine">Every room is racing right now. You get the next free seat{s.queueOnline ? ` · ${s.queueOnline} online` : ''}.</p>
          <Btn className="btn" onClick={cancelQuickRace}>Cancel <span className="cap">Esc</span></Btn>
        </div>
      )}
    </aside>
  );
}

/** Room banners (player joined, host passed on, server fallback); the invite panel shows its own "Copied!". */
function LobbyToast() {
  const toast = useLobby((s) => s.toast);
  const invite = useLobby((s) => s.inviteOpen);
  if (!toast || invite) return null;
  return <div key={toast.id} className="lobby-toast">{toast.text}</div>;
}

// ------------------------------------------------------------------ root

function useLobbyKeys(): void {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const s = useLobby.getState();
      const tgt = e.target as HTMLElement | null;
      const typing = !!tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA');
      const ov = overlayOf({ nameAsk: !!s.nameAsk, error: s.error, stillThere: s.stillThere, menu: s.menu, searching: s.searching, queuePos: s.queuePos });
      if (e.code === 'Escape') {
        e.preventDefault();
        if (s.inviteOpen) useLobby.setState({ inviteOpen: false });
        else if (ov === 'searching' || ov === 'queued') cancelQuickRace();
        else if (ov === 'still-there') useLobby.setState({ stillThere: false });
        else if (!s.nameAsk && !s.error) useLobby.setState({ settingsOpen: !s.settingsOpen });
        return;
      }
      if (typing || s.nameAsk || s.error || s.inviteOpen) return;
      if (e.code === 'Enter' || e.code === 'NumpadEnter') {
        e.preventDefault();
        // the menu and the "Still there?" card: Enter = Quick Race
        if (ov === 'menu' || ov === 'still-there') { quickRace(); return; }
        if (ov !== 'room') return;
        if (s.phase === 'countdown' || lobbyFx.launch >= 0) return;
        if (s.pub) {
          const sn = startNowState(s.pub, Date.now());
          if (!sn.pressed && chainHooks?.beforePlay({ kind: 'room' })) return; // no deposit that can race: the card
          if (sn.show) pressStartNow(!sn.pressed);
          return;
        }
        const host = isHost(s as LobbyState);
        if (host) { if (!chainHooks?.beforePlay({ kind: 'room' }) && allReady(s as LobbyState)) startRace(); }
        else setReady(!me(s as LobbyState)?.ready);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

/** Over the lobby until its scene has drawn (seal asset, props, first frame): dusk backdrop + bar. */
function LobbyVeil() {
  const [on, setOn] = useState(!lobbyFx.drawn);
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => { if (lobbyFx.drawn) { setOn(false); clearInterval(id); } }, 100);
    return () => clearInterval(id);
  }, [on]);
  const [gone, setGone] = useState(false);
  useEffect(() => { if (!on) { const t = setTimeout(() => setGone(true), 700); return () => clearTimeout(t); } return undefined; }, [on]);
  // the name box sits over the veil: no "warming up" text faintly behind it
  const asking = useLobby((s) => s.nameAsk !== null);
  if (gone) return null;
  return (
    <div className={`lobby-veil ${on ? 'on' : ''}${asking ? ' quiet' : ''}`} aria-hidden={!on}>
      <div className="veil-card" role="status" aria-live="polite">
        <span className="eyebrow">Kasseal · Seal Race</span>
        <span className="veil-t">Warming up the lobby</span>
        <span className="load-bar"><i /></span>
      </div>
    </div>
  );
}

function Note() {
  const backend = useLobby((s) => s.backend);
  const status = useLobby((s) => s.status);
  const menu = useLobby((s) => s.menu || s.searching);
  if (menu) return null;
  if (status === 'connecting') return <div className="lobby-note">Opening the room…</div>;
  if (backend === 'local') return <div className="lobby-note">Test room: invite links work in other windows of this browser until the room server is connected.</div>;
  return null;
}

export function LobbyUi() {
  const screen = useUi((s) => s.screen);
  const view = useLobby((s) => s.view);
  const launching = useLobby((s) => s.phase === 'race' && s.view === 'lobby');
  const settingsOpen = useLobby((s) => s.settingsOpen);
  // the Play menu (and its search / wait list) replaces the room panels
  const inMenu = useLobby((s) => s.menu || s.searching || s.queuePos !== null);
  const pub = useLobby((s) => !!s.pub);
  useLobbyKeys();
  // the game opens straight into the lobby: create, join (?room=) or resume a room on first mount
  useEffect(() => {
    const sc = useUi.getState().screen;
    if (sc === 'lobby' || (roomFromUrl() && sc === 'start')) enterLobby();
  }, []);
  if (screen !== 'lobby') return null;
  return (
    <div className={`lobby ${view}${launching ? ' launching' : ''}${inMenu ? ' in-menu' : ''}${pub ? ' is-pub' : ''}${settingsOpen ? ' settings-open' : ''}`}>
      <header className="lobby-top">
        <div className="lobby-brand rise d1">
          <div className="badge-stage"><div className="halo" /><KaspaLogo3D /></div>
          <div className="brandline"><span className="wordmark">KASSEAL</span><span className="dot" /><span className="sub">Seal Race</span></div>
        </div>
        <nav className="lobby-tabs rise d1" aria-label="Lobby sections">
          <button type="button" className="tab active" aria-current="page">Lobby</button>
          <IdentityTabs />{/* IDENTITY: Locker + Leaderboard (Locker stays "coming soon" without wallet features) */}
        </nav>
        <div className="id-head"><KaspaDepositChip /><SignInChip /><SettingsPop /></div>{/* IDENTITY: the optional Sign in chip */}
      </header>
      <Note />
      {inMenu ? <PlayPanel /> : (
        <>
          <PubBanner />
          <TrackPanel />
          <PartyPanel />
          <BottomBar />
          <Countdown />
          <PubCountdown />
          <ChatPanel />{/* CHAT */}
        </>
      )}
      <ControlsCard />
      <LobbyToast />
      {!inMenu && <MoveCard />}
      <QualityToastView />
      <div className="drag-hint">Drag or <span className="cap">A</span><span className="cap">D</span> to turn your seal</div>
      <OwnSendNotes />{/* your emote and chat records on Kaspa, what went to miners (switch off: nothing) */}
      <InvitePanel />
      <LobbyVeil />
      <NamePrompt />
      <RoomMessage />
      <StillThereCard />
      <IdentityLayer />{/* IDENTITY */}
    </div>
  );
}
