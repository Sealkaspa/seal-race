/**
 * Seal Race client network layer: rooms, the lobby state and the networked
 * race. Protocol: docs/NET_PROTOCOL.md.
 */
export { useNet, net, netLaunch, ERROR_TEXT, serverNow } from './store';
export { setNetAuth } from './store'; // IDENTITY
export type { NetState, NetStatus, NetView, NetNoticeKind, NetRaceView, NetPubView } from './store';
export { inviteUrlFor, publicBase, roomCodeFromUrl, savedName, saveName, statsUrl, wsUrl } from './config';
export { NetRaceRunner } from './netRunner';
export { useChat, chat } from './chat'; // CHAT
export {
  BODY_COLOR_HEX, DEFAULT_LOADOUT, LOADOUT_FIELDS, LOADOUT_OPTIONS, MAX_PLAYERS, NAME_MAX, NAME_MIN, NAME_REASON_TEXT,
  checkName, sanitizeLoadout,
  CHAT_MAX, CHAT_REFUSAL_TEXT, EMOTES, QUICK_PHRASES, chatLineText, // CHAT
} from '@kasseal/seal-race-net';
export type {
  ChatLine, ChatMode, ChatRefusal, // CHAT
  Loadout, LoadoutField, NameCheck, PlayerView, PubPhase, PubView, PublicStats, RaceResults, ResultRow, RoomKind, RoomView, RoomState,
} from '@kasseal/seal-race-net';
