/** Server settings, from the environment (all optional). */
import { loadChatConfig } from './chat.ts'; // CHAT
import type { ChatConfig } from './chat.ts'; // CHAT

function int(env: NodeJS.ProcessEnv, name: string, def: number): number {
  const v = env[name];
  if (v === undefined || v === '') return def;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

export interface ServerConfig {
  host: string;
  port: number;
  /** Comma list of allowed page origins; empty = localhost origins only. */
  allowedOrigins: string[];
  /** Accept sockets that send no Origin header (non-browser tools, tests). */
  allowNoOrigin: boolean;
  /**
   * Take the client IP from the rightmost X-Forwarded-For hop when the TCP peer
   * is a loopback or private address (the local reverse proxy: Vite in dev,
   * Caddy on the docker network in production).
   */
  trustProxy: boolean;
  /**
   * Port of the internal /metrics listener (Prometheus text), or null for none.
   * Never proxied by Caddy: only containers on the same docker network reach it.
   */
  metricsPort: number | null;
  /** Built client to serve (index.html, assets); empty = no static files. */
  staticDir: string;
  /** Extra Content-Security-Policy on static responses (local checks only; production sets it in Caddy). */
  csp: string;
  roomIdleMs: number;
  roomMaxAgeMs: number;
  reconnectGraceMs: number;
  tombstoneMs: number;
  maxRooms: number;
  maxConnsPerIp: number;
  createBurst: number;
  createRefillMs: number;
  joinBurst: number;
  joinRefillMs: number;
  msgBurst: number;
  msgPerSec: number;
  loadTimeoutMs: number;
  startLeadMs: number;
  /** Private rooms may use at most this many of the maxRooms slots, so Quick Race always has space. */
  maxPrivateRooms: number;
  /** Public matchmaking (Quick Race). */
  pub: PubConfig;
  /** CHAT: lobby chat (SEAL_RACE_CHAT, SEAL_RACE_CHAT_PUBLIC). */
  chat: ChatConfig;
}

/** Quick Race settings (defaults below, each overridable from the environment). */
export interface PubConfig {
  /** A new room starts at most this long after it opens (60 s). */
  fillMs: number;
  /** At this many humans the remaining wait drops to at most busyMs. */
  busyHumans: number;
  busyMs: number;
  /** A full room starts this long after its last seat filled. */
  fullMs: number;
  /** A newcomer gets at least this long before the start … */
  lateMinMs: number;
  /** … but a room never waits longer than this from opening. */
  hardMs: number;
  /** No joins in the last lockMs (the 5-4-3-2-1) … */
  lockMs: number;
  /** … and placement stops this much before the lock. */
  joinCutoffMs: number;
  /** "Start now" appears this long after a room opens (or a race ends). */
  soloSkipMs: number;
  /** Everyone pressed "Start now": the start moves to now + startNowMs. */
  startNowMs: number;
  /** Fewest humans for whom "Start now" is offered (1). The timer always starts the race. */
  minHumans: number;
  /** Between races: results + vote + refill … */
  interMs: number;
  /** … at least this long even when the room is full (people see their result). */
  interMinMs: number;
  /** Votes close this long before the start … */
  voteCloseMs: number;
  /** … but stay open at least this long after the race ended. */
  voteMinMs: number;
  /** Bots fill the empty seats. */
  fillBots: boolean;
  /** At most this many humans from one IP in one public room. */
  ipCap: number;
  /** Leaving after the lock or during loading this many times … */
  dodgeLimit: number;
  /** … within this window … */
  dodgeWindowMs: number;
  /** … refuses Quick Race for this long. */
  cooldownMs: number;
  /** A human with no input in this many races in a row is removed in the intermission (0 = off). */
  afkRaces: number;
  /** `queued { pos }` updates at most this often. */
  queueUpdateMs: number;
  /** GET /stats is recomputed at most this often. */
  statsCacheMs: number;
  /**
   * Between races a public room with at most this many humans merges with
   * another public room (its humans move as one group); 0 = never merge.
   */
  mergeMaxHumans: number;
  /** Merging waits this long after the race ended (the results are on screen first). */
  mergeDelayMs: number;
}

export function loadPubConfig(env: NodeJS.ProcessEnv = process.env): PubConfig {
  return {
    fillMs: int(env, 'SEAL_RACE_PUB_FILL_MS', 60_000),
    busyHumans: int(env, 'SEAL_RACE_PUB_BUSY_HUMANS', 6),
    busyMs: int(env, 'SEAL_RACE_PUB_BUSY_MS', 20_000),
    fullMs: int(env, 'SEAL_RACE_PUB_FULL_MS', 5_000),
    lateMinMs: int(env, 'SEAL_RACE_PUB_LATE_MIN_MS', 10_000),
    hardMs: int(env, 'SEAL_RACE_PUB_HARD_MS', 90_000),
    lockMs: int(env, 'SEAL_RACE_PUB_LOCK_MS', 5_000),
    joinCutoffMs: int(env, 'SEAL_RACE_PUB_JOIN_CUTOFF_MS', 1_000),
    soloSkipMs: int(env, 'SEAL_RACE_PUB_SOLO_SKIP_MS', 10_000),
    startNowMs: int(env, 'SEAL_RACE_PUB_START_NOW_MS', 3_000),
    minHumans: int(env, 'SEAL_RACE_PUB_MIN_HUMANS', 1),
    interMs: int(env, 'SEAL_RACE_PUB_INTER_MS', 30_000),
    interMinMs: int(env, 'SEAL_RACE_PUB_INTER_MIN_MS', 10_000),
    voteCloseMs: int(env, 'SEAL_RACE_PUB_VOTE_CLOSE_MS', 10_000),
    voteMinMs: int(env, 'SEAL_RACE_PUB_VOTE_MIN_MS', 5_000),
    fillBots: (env.SEAL_RACE_PUB_FILL_BOTS ?? '1') === '1',
    ipCap: int(env, 'SEAL_RACE_PUB_IP_CAP', 2),
    dodgeLimit: int(env, 'SEAL_RACE_PUB_DODGE_LIMIT', 3),
    dodgeWindowMs: int(env, 'SEAL_RACE_PUB_DODGE_WINDOW_MS', 10 * 60_000),
    cooldownMs: int(env, 'SEAL_RACE_PUB_COOLDOWN_MS', 60_000),
    afkRaces: int(env, 'SEAL_RACE_PUB_AFK_RACES', 2),
    queueUpdateMs: int(env, 'SEAL_RACE_PUB_QUEUE_UPDATE_MS', 1_000),
    statsCacheMs: int(env, 'SEAL_RACE_STATS_CACHE_MS', 2_000),
    mergeMaxHumans: int(env, 'SEAL_RACE_PUB_MERGE_MAX', 4),
    mergeDelayMs: int(env, 'SEAL_RACE_PUB_MERGE_DELAY_MS', 6_000),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  return {
    host: env.SEAL_RACE_HOST || '127.0.0.1',
    port: int(env, 'SEAL_RACE_PORT', 5288),
    allowedOrigins: (env.SEAL_RACE_ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    allowNoOrigin: (env.SEAL_RACE_ALLOW_NO_ORIGIN ?? '1') === '1',
    trustProxy: env.SEAL_RACE_TRUST_PROXY === '1',
    staticDir: env.SEAL_RACE_STATIC_DIR ?? '',
    metricsPort: env.SEAL_RACE_METRICS_PORT === 'off' ? null : int(env, 'SEAL_RACE_METRICS_PORT', 9466),
    csp: env.SEAL_RACE_CSP ?? '',
    roomIdleMs: int(env, 'SEAL_RACE_ROOM_IDLE_MS', 30 * 60_000),
    roomMaxAgeMs: int(env, 'SEAL_RACE_ROOM_MAX_AGE_MS', 6 * 3_600_000),
    reconnectGraceMs: int(env, 'SEAL_RACE_RECONNECT_GRACE_MS', 20_000),
    tombstoneMs: int(env, 'SEAL_RACE_TOMBSTONE_MS', 2 * 3_600_000),
    maxRooms: int(env, 'SEAL_RACE_MAX_ROOMS', 150),
    maxConnsPerIp: int(env, 'SEAL_RACE_MAX_CONNS_PER_IP', 8),
    createBurst: int(env, 'SEAL_RACE_CREATE_BURST', 5),
    createRefillMs: int(env, 'SEAL_RACE_CREATE_REFILL_MS', 120_000),
    joinBurst: int(env, 'SEAL_RACE_JOIN_BURST', 20),
    joinRefillMs: int(env, 'SEAL_RACE_JOIN_REFILL_MS', 3_000),
    msgBurst: int(env, 'SEAL_RACE_MSG_BURST', 200),
    msgPerSec: int(env, 'SEAL_RACE_MSG_PER_SEC', 60),
    loadTimeoutMs: int(env, 'SEAL_RACE_LOAD_TIMEOUT_MS', 15_000),
    startLeadMs: int(env, 'SEAL_RACE_START_LEAD_MS', 1_500),
    maxPrivateRooms: int(env, 'SEAL_RACE_MAX_PRIVATE_ROOMS', 100),
    pub: loadPubConfig(env),
    chat: loadChatConfig(env), // CHAT
  };
}
