/**
 * In-scene lobby labels (DOM, placed in 3-D): a name tag above each seal
 * (name, ready check, host crown), a pulsing "+ Invite" marker on the next
 * open pedestal of a private room, and the body-colour picker on your own
 * pedestal. A seal that hops in gets its tag as it lands.
 */
import { useRef } from 'react';
import { Html } from '@react-three/drei';
import { groundY, HOP_S, nextOpenSpot, RISE_S, ROW, spotHeight, SPOTS, tagHeight } from '../../lobby/spots';
import { lobbyFx } from '../../lobby/LobbyScene';
import type { SpotEntry } from '../../lobby/spots';
import { setMyLoadout, useLobby } from '../../lobby/store';
import { BODY_COLORS, PICKABLE_COLORS, bodyHex } from '../../lobby/types';
import { Crown } from '../common';
import { ChatEmote } from './ChatPanel'; // CHAT
import { TagExtras } from '../../identity/lite'; // IDENTITY
import { EmoteHint } from '../emotes/EmotePicker'; // EMOTES
import { EmoteKaspaTick } from '../../chain/bits'; // RACE ON KASPA: an emote's record landed

/** drei puts its labels at a huge z-index by default; keep them under the lobby panels. */
const Z: [number, number] = [12, 5];

function Check() {
  return (
    <svg className="tag-check" viewBox="0 0 16 16" aria-label="Ready">
      <circle cx="8" cy="8" r="7.2" />
      <path d="M4.4 8.3 L7 10.8 L11.8 5.6" />
    </svg>
  );
}

function NameTag({ e, delay, pub }: { e: SpotEntry; delay: number; pub: boolean }) {
  return (
    <div className={`lobby-tag ${e.you ? 'you' : ''} ${e.role} ${e.bot ? 'is-bot' : ''}`} style={delay > 0 ? { animationDelay: `${delay}s` } : undefined}>
      {!e.bot && <ChatEmote id={e.id} />}{/* CHAT: an emote pops over the seal */}
      {e.host && <span className="tag-crown" title="Host"><Crown /></span>}
      <span className="tag-name">{e.name}</span>
      {!e.bot && <TagExtras id={e.id} you={e.you} />}{/* IDENTITY: signed-in check, badges, hover: profile + Tip */}
      {e.you && <span className="tag-you">You</span>}
      {e.bot && <span className="tag-bot">bot</span>}
      {!e.bot && <EmoteKaspaTick id={e.id} place="tag" />}
      {e.role === 'winner' ? <span className="tag-place gold">1st</span> : e.place > 0 ? <span className="tag-place">{e.place}</span> : e.ready && !pub && <Check />}
    </div>
  );
}

function InviteMarker() {
  const canInvite = useLobby((s) => s.canInvite);
  return (
    <button
      type="button"
      className={`invite-marker ${canInvite ? '' : 'off'}`}
      onMouseDown={(ev) => ev.preventDefault()}
      onClick={() => { if (canInvite) useLobby.setState({ inviteOpen: true }); }}
      title={canInvite ? 'Invite a friend' : 'Invites need the room server'}
    >
      <span className="plus">+</span>
      <span>Invite</span>
    </button>
  );
}

function ColourPicker() {
  const mine = useLobby((s) => s.myLoadout.bodyColor);
  return (
    <div className="colour-picker" role="radiogroup" aria-label="Seal colour">
      {BODY_COLORS.filter((c) => PICKABLE_COLORS.includes(c.id)).map((c) => (
        <button
          key={c.id}
          type="button"
          role="radio"
          aria-checked={mine === c.id}
          title={c.name}
          className={mine === c.id ? 'sel' : ''}
          style={{ background: bodyHex(c.id) ?? '#70c7ba' }}
          onMouseDown={(ev) => ev.preventDefault()}
          onClick={() => setMyLoadout({ bodyColor: c.id })}
        />
      ))}
    </div>
  );
}

export function LobbyTags({ entries, post }: { entries: (SpotEntry | null)[]; post: boolean }) {
  const view = useLobby((s) => s.view);
  const launching = useLobby((s) => s.phase === 'race' && s.view === 'lobby');
  // the invite marker only in a private room with invites (a public room has its own Invite button)
  const isPub = useLobby((s) => s.kind === 'public');
  const invites = useLobby((s) => s.kind !== 'public' && s.backend !== 'offline' && s.backend !== null && !s.menu && !s.searching && s.queuePos === null);
  const mounted = useRef(performance.now());
  const movedAt = useLobby((s) => s.movedAt);
  if (view === 'launch' || launching) return null;
  const next = nextOpenSpot(entries);
  // seals present when the lobby opens get their tags at once; later arrivals as they land
  const late = performance.now() - mounted.current > 1200;
  return (
    <>
      {SPOTS.map((p, i) => {
        const e = entries[i] ?? null;
        const y = groundY(p[0], p[2]) + spotHeight(i, post);
        if (!e) {
          if (post || !invites || i !== next) return null;
          return (
            <Html key={`m${i}`} position={[p[0], y + 0.75, p[2]]} center zIndexRange={Z}>
              <InviteMarker />
            </Html>
          );
        }
        return (
          <group key={`t${i}`}>
            {/* a hat (beanie, crown) makes the seal taller: the tag goes up so it does not cover it */}
            <Html position={[p[0], y + tagHeight(i) + (e.loadout?.head && e.loadout.head !== 'none' ? 0.3 : 0), p[2]]} center zIndexRange={Z}>
              <NameTag
                key={e.id}
                e={e}
                // a merge: after the old seals hop off and this one lands (the scene staggers them 0.12 s apart)
                delay={e.you ? 0 : (movedAt > 0 ? HOP_S + 0.1 + 0.12 * i + HOP_S - 0.1 : late ? HOP_S - 0.1 : 0)
                  // a back-row seat: after the row has risen and its seal has hopped on
                  + (ROW[i] === 1 && lobbyFx.backT < 1 ? (1 - lobbyFx.backT) * RISE_S + 0.12 * (i - 4) + 0.1 : 0)}
                pub={isPub}
              />
            </Html>
            {e.you && !post && (
              <Html position={[p[0], y - 0.05, p[2] + 1.05]} center zIndexRange={Z}>
                <div className="you-under">
                  <ColourPicker />
                  {/* EMOTES: ↓ opens the emote picker; H (or a click) sends love, as before */}
                  <EmoteHint place="lobby" />
                </div>
              </Html>
            )}
          </group>
        );
      })}
    </>
  );
}
