/** Strict parsing of client frames: anything unexpected is null (answered with bad-request). */
import { GPU_CLASSES, REFRESH_BUCKETS, TRACK_IDS, isEmoteId } from '@kasseal/seal-race-net';
import type { ClientMsg, ReportMsg, ReportTier, WireInput } from '@kasseal/seal-race-net';
import type { TrackId } from '@kasseal/seal-race-sim';
import { SEATS } from '@kasseal/seal-race-sim';

type Obj = Record<string, unknown>;

const isInt = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length <= max;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);

const MAX_INPUTS_PER_MSG = 32;
/** CHAT: a typed line longer than this (UTF-16 units, before cleaning) is not even parsed; CHAT_MAX is checked after. */
const MAX_CHAT_RAW = 600;
const TIERS: readonly ReportTier[] = ['low', 'medium', 'high', 'ultra'];

export function parseClientMsg(raw: string): ClientMsg | null {
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObj(m) || typeof m.t !== 'string') return null;
  switch (m.t) {
    case 'create': {
      if (!isInt(m.v) || !isStr(m.name, 64)) return null;
      if (m.loadout !== undefined && !isObj(m.loadout)) return null;
      if (m.fp !== undefined && !isStr(m.fp, 32)) return null;
      const out: Extract<ClientMsg, { t: 'create' }> = { t: 'create', v: m.v, name: m.name };
      if (m.loadout !== undefined) out.loadout = m.loadout;
      if (m.fp !== undefined) out.fp = m.fp as string;
      return out;
    }
    case 'join': {
      if (!isInt(m.v) || !isStr(m.room, 32) || !isStr(m.name, 64)) return null;
      if (m.loadout !== undefined && !isObj(m.loadout)) return null;
      if (m.fp !== undefined && !isStr(m.fp, 32)) return null;
      const out: Extract<ClientMsg, { t: 'join' }> = { t: 'join', v: m.v, room: m.room, name: m.name };
      if (m.loadout !== undefined) out.loadout = m.loadout;
      if (m.fp !== undefined) out.fp = m.fp as string;
      return out;
    }
    case 'resume': {
      if (!isInt(m.v) || !isStr(m.room, 32) || !isStr(m.token, 64)) return null;
      if (m.fp !== undefined && !isStr(m.fp, 32)) return null;
      const out: Extract<ClientMsg, { t: 'resume' }> = { t: 'resume', v: m.v, room: m.room, token: m.token };
      if (m.fp !== undefined) out.fp = m.fp as string;
      return out;
    }
    case 'queue': {
      if (!isInt(m.v) || !isStr(m.name, 64)) return null;
      if (m.loadout !== undefined && !isObj(m.loadout)) return null;
      if (m.fp !== undefined && !isStr(m.fp, 32)) return null;
      const out: Extract<ClientMsg, { t: 'queue' }> = { t: 'queue', v: m.v, name: m.name };
      if (m.loadout !== undefined) out.loadout = m.loadout;
      if (m.fp !== undefined) out.fp = m.fp as string;
      return out;
    }
    case 'cancel':
      return { t: 'cancel' };
    case 'vote':
      return typeof m.track === 'string' && (TRACK_IDS as readonly string[]).includes(m.track) ? { t: 'vote', track: m.track as TrackId } : null;
    case 'startNow':
      return typeof m.on === 'boolean' ? { t: 'startNow', on: m.on } : null;
    // CHAT: a typed line (the filter and the length cap run in chat.ts; this only bounds the frame)
    case 'chat':
      return isStr(m.text, MAX_CHAT_RAW) ? { t: 'chat', text: m.text } : null;
    case 'quick': {
      const q = m.q === undefined ? undefined : isInt(m.q) && m.q >= 0 && m.q < 64 ? m.q : null;
      const e = m.e === undefined ? undefined : isInt(m.e) && m.e >= 0 && m.e < 64 ? m.e : null;
      if (q === null || e === null || (q === undefined) === (e === undefined)) return null;
      return q !== undefined ? { t: 'quick', q } : { t: 'quick', e: e! };
    }
    case 'love':
      return { t: 'love' };
    // EMOTES: the picker's emote id (emotes.ts in the net package)
    case 'emote':
      return isEmoteId(m.e) ? { t: 'emote', e: m.e } : null;
    // CHAIN (v3): a signed transaction; its body is parsed and checked by identity/chain (fromWire, checks.ts)
    case 'chainTx': {
      if (m.kind !== 'batch' && m.kind !== 'chat' && m.kind !== 'emote' && m.kind !== 'refund') return null;
      if (!isInt(m.id) || !isObj(m.tx)) return null;
      if (m.race !== undefined && !isInt(m.race)) return null;
      if (m.seq !== undefined && (!isInt(m.seq) || m.seq < 0 || m.seq > 0xffff)) return null;
      const out: Extract<ClientMsg, { t: 'chainTx' }> = { t: 'chainTx', kind: m.kind, id: m.id, tx: m.tx as unknown as Extract<ClientMsg, { t: 'chainTx' }>['tx'] };
      if (m.race !== undefined) out.race = m.race as number;
      if (m.seq !== undefined) out.seq = m.seq as number;
      return out;
    }
    // IDENTITY: the play session token (checked in identity/session.ts)
    case 'auth':
      return isStr(m.token, 300) ? { t: 'auth', token: m.token } : null;
    case 'leave':
      return { t: 'leave' };
    case 'start':
      return { t: 'start' };
    case 'ready':
      return typeof m.ready === 'boolean' ? { t: 'ready', ready: m.ready } : null;
    case 'loadout':
      return isObj(m.loadout) ? { t: 'loadout', loadout: m.loadout } : null;
    case 'name':
      return isStr(m.name, 64) ? { t: 'name', name: m.name } : null;
    case 'settings': {
      const out: { t: 'settings'; track?: TrackId; fillBots?: boolean; bots?: number; chat?: boolean } = { t: 'settings' };
      if (m.track !== undefined) {
        if (typeof m.track !== 'string' || !(TRACK_IDS as readonly string[]).includes(m.track)) return null;
        out.track = m.track as TrackId;
      }
      if (m.fillBots !== undefined) {
        if (typeof m.fillBots !== 'boolean') return null;
        out.fillBots = m.fillBots;
      }
      if (m.bots !== undefined) {
        // the host's bot count (private rooms): an integer 0..SEATS-1
        if (typeof m.bots !== 'number' || !Number.isInteger(m.bots) || m.bots < 0 || m.bots > SEATS - 1) return null;
        out.bots = m.bots;
      }
      if (m.chat !== undefined) { // CHAT: host toggle for typing
        if (typeof m.chat !== 'boolean') return null;
        out.chat = m.chat;
      }
      return out;
    }
    case 'loaded':
      return isInt(m.race) ? { t: 'loaded', race: m.race } : null;
    case 'resync':
      return isInt(m.race) ? { t: 'resync', race: m.race } : null;
    case 'in': {
      if (!isInt(m.race) || !Array.isArray(m.i) || m.i.length === 0 || m.i.length > MAX_INPUTS_PER_MSG) return null;
      const i: WireInput[] = [];
      for (const e of m.i) {
        if (!Array.isArray(e) || e.length !== 3 || !e.every(isInt)) return null;
        i.push([e[0] as number, e[1] as number, e[2] as number]);
      }
      return { t: 'in', race: m.race, i };
    }
    case 'ping': {
      if (!isInt(m.c)) return null;
      if (m.rtt !== undefined && !isInt(m.rtt)) return null;
      return m.rtt === undefined ? { t: 'ping', c: m.c } : { t: 'ping', c: m.c, rtt: m.rtt };
    }
    case 'report': {
      const ints = ['race', 'fpsAvg', 'fpsLow1', 'rttP50', 'rttP99', 'rollbacks', 'mismatches', 'corrections', 'dpr10'] as const;
      for (const k of ints) if (!isInt(m[k]) || (m[k] as number) < 0) return null;
      // all four tiers (old clients send high/medium); a bad tier still drops the report
      if (!(TIERS as readonly unknown[]).includes(m.quality)) return null;
      const clamp = (x: unknown, hi: number) => Math.min(hi, x as number);
      const out: ReportMsg = {
        t: 'report',
        race: m.race as number,
        fpsAvg: clamp(m.fpsAvg, 1000),
        fpsLow1: clamp(m.fpsLow1, 1000),
        rttP50: clamp(m.rttP50, 60_000),
        rttP99: clamp(m.rttP99, 60_000),
        rollbacks: clamp(m.rollbacks, 1_000_000),
        mismatches: clamp(m.mismatches, 1000),
        corrections: clamp(m.corrections, 1_000_000),
        quality: m.quality as ReportTier,
        dpr10: clamp(m.dpr10, 100),
      };
      // optional aggregate fields: a malformed one is left out, the report still counts
      if ((TIERS as readonly unknown[]).includes(m.tier)) out.tier = m.tier as ReportTier;
      if (m.src === 'auto' || m.src === 'user' || m.src === 'url') out.src = m.src;
      if ((GPU_CLASSES as readonly unknown[]).includes(m.gpu)) out.gpu = m.gpu as ReportMsg['gpu'] & string;
      if ((REFRESH_BUCKETS as readonly unknown[]).includes(m.hz)) out.hz = m.hz as ReportMsg['hz'] & number;
      if (m.cap === 0 || m.cap === 30) out.cap = m.cap;
      if (m.deep === 0 || m.deep === 1) out.deep = m.deep;
      const opt = (k: 'rungMax' | 'rungP50' | 'scale10' | 'missPct' | 'probe10' | 'mem' | 'cores', hi: number) => {
        if (isInt(m[k]) && (m[k] as number) >= 0) out[k] = Math.min(hi, m[k] as number);
      };
      opt('rungMax', 16);
      opt('rungP50', 16);
      opt('scale10', 10);
      opt('missPct', 100);
      opt('probe10', 10_000);
      opt('mem', 64);
      opt('cores', 16);
      return out;
    }
    default:
      return null;
  }
}
