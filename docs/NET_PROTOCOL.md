# Network protocol

Private rooms, public matchmaking (Quick Race), a lobby and the authoritative race, over one WebSocket.

| Part | Where |
| --- | --- |
| Shared protocol, loadout allowlist, name filter, rollback core | `packages/seal-race-net` (`@kasseal/seal-race-net`) |
| Game server (rooms, lobby, race runner, rate limits) | `apps/seal-race-server`, default `127.0.0.1:5288`, path `/ws` |
| Client network layer and lobby store | `apps/seal-race/src/net/*` |

The browser connects same-origin to `/ws` (`VITE_SEAL_RACE_WS` overrides it). In development Vite proxies `/ws`,
`/stats` and `/play` to the game server (`SEAL_RACE_SERVER`, default `http://127.0.0.1:5288`).

## 1. Transport

- JSON text frames, one message per frame; every message has `t`, its type. Integers only: no floats anywhere in the
  protocol.
- At most 4 KB per frame from the client; a larger frame closes the socket.
- `PROTOCOL_VERSION = 2`, sent in `create`, `join`, `queue` and `resume` together with `fp`, the build fingerprint
  (`simFingerprint()`: 8 hex digits over the protocol version, the sim's rules and constants, every track, and the state
  hash of a short fixed bot race per track). A client with another fingerprint gets `outdated` and a reload prompt.
  Version 3 adds Race on Kaspa (section 10) as optional fields and new messages; a server with
  `SEAL_RACE_WALLET_REQUIRED=1` accepts version 3 only.
- Server time is milliseconds from the server's monotonic clock, only meaningful as a difference.

## 2. Rooms

- **Code:** 10 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (no 0/O/1/I/L), drawn with `crypto.randomInt`
  (about 49 bits); never sequential, case-insensitive on input.
- **Invite link:** `<PUBLIC_BASE>/?room=CODE`, where `PUBLIC_BASE` is `VITE_SEAL_RACE_PUBLIC_URL` at build time, else the
  page's origin.
- **Size:** up to 10 people (the sim's `SEATS`). In a private room the host picks how many test bots fill seats.
- **Host:** the creator; when the host leaves, the player who joined earliest among those left. A room closes when it
  is empty.
- **Expiry:** 30 minutes without lobby activity (`SEAL_RACE_ROOM_IDLE_MS`), 6 hours at most
  (`SEAL_RACE_ROOM_MAX_AGE_MS`). A closed code answers `room-closed` / `room-expired` for 2 hours and is never reused.
- **Reconnect:** a dropped socket keeps its slot for 20 s (`SEAL_RACE_RECONNECT_GRACE_MS`); the client resumes with the
  secret `token` it got in `joined` (kept in `sessionStorage`).

## 3. Names and loadout

- **Name:** NFKC, trimmed, inner whitespace collapsed; 3 to 16 characters from `A-Z a-z 0-9 space _ - .` with at least
  one letter or digit. A profanity filter (leet-folded, separators ignored) and a list of reserved words (`bot`,
  `admin`, `host`, `server`, ...) refuse names. A signed-in player's name is their Kaspa name, profile name or short
  address.
- **Loadout** `{ bodyColor, head, neck, face, body, trail, emote }`: every field an id checked against the allowlist
  (`LOADOUT_OPTIONS`). An unknown value is refused (`bad-loadout`); a missing field takes its default. A shop item is
  accepted only from a player who owns it; from anyone else that field falls back to its default.

## 4. Client to server

| `t` | Fields | When |
| --- | --- | --- |
| `create` | `v, fp, name, loadout?` | create a private room (you are host); answer `joined` |
| `join` | `v, fp, room, name, loadout?` | join by code; answer `joined` or `error` |
| `queue` | `v, fp, name, loadout?` | Quick Race; answer `joined` (a public room), `queued` or `error` |
| `cancel` | | leave the wait list or the room |
| `resume` | `v, fp, room, token` | reclaim your slot after a drop; during a race also `raceLoad` + `raceStart` + `snap` |
| `leave` | | leave the room |
| `ready` / `loadout` / `name` | | lobby only |
| `settings` | `track?, fillBots?, bots?, chat?` | host, lobby only |
| `start` | | host, lobby only; needs every connected player ready |
| `vote` / `startNow` | `track` / `on` | public rooms, between races |
| `loaded` | `race` | the race scene is built (start handshake) |
| `in` | `race, i: [seq, tick, action][]` | race inputs: `seq` counts up per player, `tick` is when the action should apply, `action` an action code |
| `resync` | `race` | hash mismatch or a gap: ask for a snapshot |
| `ping` | `c, rtt?` | every 2 s, for clock sync |
| `report` | `race, fpsAvg, fpsLow1, rttP50, rttP99, rollbacks, mismatches, corrections, quality, dpr10` | once per race: how it ran on this machine (aggregated into metrics only) |
| `chat` / `quick` | `text` / `q` or `e` | lobby chat (section 8) |
| `love` / `emote` | – / `e` | emotes |
| `auth` | `token` | the play session (section 9); `''` signs out on this socket |
| `chainTx` | `kind, id, race?, seq?, tx` | a signed Kaspa transaction to check and relay (section 10) |

## 5. Server to client

| `t` | Fields | Meaning |
| --- | --- | --- |
| `joined` | `you: { id, token }, room, resumed, merged?` | you are in; `token` is your private resume secret |
| `room` | `room: RoomView` | the full lobby state after any change |
| `notice` | `kind, name?, host?` | host-left, player-joined, player-left, player-dropped, player-back |
| `closed` | `reason` | the room is gone; the socket stays open |
| `error` | `code, msg?` | `version`, `outdated`, `bad-request`, `rate-limited`, `room-not-found`, `room-closed`, `room-expired`, `room-full`, `race-in-progress`, `bad-name`, `name-taken`, `bad-loadout`, `not-host`, `not-ready`, `not-in-room`, `resume-failed`, `server-full`, `queue-cooldown`, `not-public`, ... |
| `raceLoad` | `race: RaceInfo` | load the track and answer `loaded` |
| `raceStart` | `race, startAt, now` | tick 0 is at server time `startAt`; the countdown is the sim's first 180 ticks |
| `frames` | `race, upTo, f: [tick, seat, action, seq][], h?: [tick, hash][]` | every human input for every tick below `upTo` is now final; `h` are state hashes (every 30 ticks) |
| `drop` | `race, seq` | one of your inputs was refused |
| `snap` | `race, snap` | the authoritative state at `snap.tick`; restore and continue |
| `raceEnd` | `race, results, log` | the race ended; `log` is every human input, for the client's replay check |
| `pong` | `c, s` | clock sync |
| `queued` / `cancelled` | `pos, online` / `reason` | Quick Race wait list; removed (`cancel` or `afk`) |
| `chatMsg` / `chatHistory` / `chatRefused` | | lobby chat |
| `authed` | `address, name` | answer to `auth` (`address: null` = not signed in) |
| `chainAck`, `chainLanded`, `chainCadence`, `deposit`, `sitOut` | | Race on Kaspa (section 10) |
| `shareCode` | `race, code` | after a race, the code of your share card |

`RaceInfo` carries the race id, track, a random 31-bit seed, the seats, the humans with their seats and loadouts, the
bot seats, your seat and the input delay. `RaceResults` carries the final hash, the end tick and one row per seat:
place, name, finish tick and time, fish, coins, DNF, whether the seat was auto-driven (AFK) and the split times.

## 6. The race

- **Actions** are sent as codes: `0 left, 1 right, 2 boost, 3 dive, 4 hop, 5 train-on, 6 train-off, 7 throw`
  (`ACTION_CODES`). Codes 8 to 10 belonged to a retired track and are dropped.
- **Server:** runs the sim at 60 Hz with the room's seed and track. At tick `k` it steps with the human inputs
  scheduled for `k` plus `botInputs` for every bot seat (the same function the clients use). Tick `k` runs at
  `startAt + k × 1000/60` on the server clock.
- **Input timing:** the client tags an action with the drawn tick plus `INPUT_DELAY_TICKS` (1). It runs ahead of the
  server by about the one-way latency plus a tick, so inputs normally arrive before their tick.
  - late (tag already simulated): applied at the server's next tick, never dropped;
  - more than 90 ticks ahead: dropped (`drop`);
  - a duplicate `seq`: ignored;
  - more than 4 actions per player per tick or 30 per second: dropped.
- **Frames:** `frames` lists the human inputs of the newly final ticks. It goes out on a tick that carries an input or
  a hash; otherwise a heartbeat confirms ticks every 3 ticks (50 ms). Bots are never sent.
- **Client:** keeps a confirmed state (stepped only with final inputs) and a predicted state at its present tick. When
  frames differ from the prediction it rolls back: copies the confirmed state and re-simulates to the present. A
  correction that moves a seal is blended away over about 100 ms (never faster sideways than a lane change); the sim
  state itself stays exact.
- **Hashes:** every 30 ticks (`HASH_EVERY`) the server sends `hashState`; on a mismatch the client sends `resync` and
  restores the `snap`.
- **Clock:** the client computes its tick from `startAt` and the offset measured by ping/pong (the lowest-RTT sample of
  the last 8).
- **Start handshake:** `start` → room `loading` → `raceLoad` → every racer answers `loaded` (or 15 s pass) →
  `raceStart { startAt = now + 1500 ms }` → room `racing`.
- **Disconnects:** the seat idles (the seal slides on and still finishes); it never turns into a bot. Resuming within
  the grace gets `raceLoad` + `raceStart` + `snap`.
- **AFK:** a human seat with no input for a while is auto-driven, and its result row says so.
- **End:** when the sim finishes, the server sends `raceEnd` and returns the room to the lobby. The final hash equals
  `replay(config, log)` (tested).

## 7. Public rooms (Quick Race)

`queue` puts the player into the public room with the most humans that can take them (filling or between races,
fewer than 10 humans, before its lock, and at most 2 humans from one IP); otherwise the server opens a new room, or
puts the player on a wait list at the room cap.

Phases: `filling` → `locked` (the last 5 s, no joins) → `loading` / `racing` → `intermission` (results, track vote,
refill) → `locked` → ... Every timer is an environment variable (`SEAL_RACE_PUB_*`, see
`apps/seal-race-server/src/config.ts`):

| Setting | Default | Rule |
| --- | --- | --- |
| `SEAL_RACE_PUB_FILL_MS` | 60 s | a new room starts at most this long after it opens |
| `SEAL_RACE_PUB_BUSY_HUMANS` / `_BUSY_MS` | 6 / 20 s | at 6 or more humans, at most 20 s left |
| `SEAL_RACE_PUB_FULL_MS` | 5 s | at 10 humans the start is 5 s away |
| `SEAL_RACE_PUB_LATE_MIN_MS` / `_HARD_MS` | 10 s / 90 s | a newcomer gets at least 10 s, never past 90 s from opening |
| `SEAL_RACE_PUB_INTER_MS` | 30 s | between races |
| `SEAL_RACE_PUB_MERGE_MAX` | 4 | between races, rooms of at most 4 humans merge into a fuller room |
| `SEAL_RACE_PUB_AFK_RACES` | 2 | no input in this many races in a row: removed |
| `SEAL_RACE_PUB_DODGE_LIMIT` | 3 | leaving after the lock 3 times in 10 minutes: a short Quick Race cool-down |

The first race of a public room alternates the two tracks; between races each human has one vote. Public rooms have
no host. A name clash is resolved by numbering (`Seal 2`). `GET /stats` (cached 2 s) answers
`{ online, racing, publicRooms, filling }`: no codes, no names.

## 8. Lobby chat

Chat works in the lobby of public and private rooms, never for a player with a seat in a running race.

- `{ t: 'chat', text }`: a typed line, cleaned (NFKC, control and invisible characters out) and limited to 120
  characters. `{ t: 'quick', q }` or `{ t: 'quick', e }`: a preset phrase or an emote.
- The server answers with `chatMsg` to the room, `chatHistory` (the last 50 lines) after every `joined`, and
  `chatRefused { reason }` to the sender (`off`, `typing-off`, `in-race`, `empty`, `too-long`, `rate`, `muted`,
  `duplicate`, `blocked`, `link`, `address`, `seed`).
- Automatic moderation (`chat.ts`, `chatFilter.ts`, `chatWords.ts`): links, wallet addresses, seed phrases and private
  keys are refused; slurs are blocked and milder words masked. Strikes by IP fade over time; repeated strikes mute
  typing for 30 s, then 2 min, 10 min, 1 h. Lines live in memory only and go with the room.
- `SEAL_RACE_CHAT=0` turns chat off; `SEAL_RACE_CHAT_PUBLIC=typed|quick|off` sets public rooms.

## 9. Kaspa identity (optional)

Off while `SEAL_RACE_KASPA_NETWORK` is empty; then `auth` answers `authed { address: null }` and there are no `/play/*`
routes.

- **Sign-in:** `POST /play/challenge` returns a one-time message naming the page's host and the network; the wallet
  signs it (a Kaspa message signature, no transaction); `POST /play/session` checks it and returns a play session token
  (`kp1.<until>.<sid>.<tag>~<address>`, HMAC-signed with `SEAL_RACE_ID_SECRET`, valid 7 days, only on this game).
- **Socket:** the client sends `auth { token }` after every `joined`; the server answers `authed { address, name }`.
  Signed-in players carry `addr` and `badges` in the room view and results.
- **HTTP** (same origin): `GET /play/config`, `GET /play/me` (Bearer), `GET /play/leaderboard?season=YYYY-MM&by=…`,
  `GET /play/shop`, `POST /play/shop/claim`, `GET /play/stats/kaspa`, `POST /play/share/fit`, and the share pages
  `/r/<code>`, `/f/<code>` with their cards under `/play/og/`.
- Leaderboards record the server's own race results; no route takes a result from a client. Wins count only in races
  with at least two humans who competed.

## 10. Race on Kaspa (protocol v3, optional)

With `SEAL_RACE_ON_CHAIN=1` every racer races on a deposit (see [CONTRACTS.md](CONTRACTS.md)).

- **Deposit:** `GET /play/deposit/params` gives the session parameters; the tab makes a fresh session key, the wallet
  pays the deposit (one ordinary payment of up to three coins at the deposit address), and `POST /play/deposit`
  registers it. `GET /play/deposit/wallet` lists the wallet's own coins so the tab can check that a payment can be built
  before the wallet opens. `POST /play/deposit/withdraw`, `/find` and `/use` handle the rest of the deposit's life.
- **Records:** the tab signs each move (or a batch, when the server steps the room down the fallback ladder), each chat
  line and each emote as a `record` transaction and sends it as `chainTx`. The server checks that it spends only this
  player's deposit in an allowed shape, then relays it to its node. `chainAck` answers each `chainTx`; `chainLanded`
  reports acceptance; `chainCadence` sets the batch window; `deposit` pushes the socket's deposit; `sitOut` tells a
  player whose coins are below the race gate to top up.
- **Fallback ladder:** every move its own transaction by default; when the node is slow or the queue is deep, a room
  steps down to one record per 1, 3, 6 or 12 s window, and back up when it recovers.
- **Sweep:** a keyless timer in the server submits `refundExpired` for every expired deposit, paying the owner.

## 11. Limits

| Limit | Default |
| --- | --- |
| Room creation per IP | burst 5, then 1 per 2 min |
| Joins and resumes per IP | burst 20, then 1 per 3 s |
| Open sockets per IP | 8 |
| Messages per socket | burst 200, then 60 per second |
| Rooms per server | 150 (`SEAL_RACE_MAX_ROOMS`) |
| Private rooms | `SEAL_RACE_MAX_PRIVATE_ROOMS`, so Quick Race always has rooms |
| Chat lines per IP | burst 3, then 1 per second |

`SEAL_RACE_TRUST_PROXY=1` makes the per-IP limits use the rightmost `X-Forwarded-For` hop, only when the TCP peer is
a private or loopback address (a reverse proxy).

## 12. Capacity

A local load test (`apps/seal-race-server/scripts/load/run.ts`: generator processes behaving like players, an input
every 0.4 to 0.9 s, back-to-back races) on one Apple M2 Pro core:

| Load | Event-loop utilisation (avg / max) | Event-loop delay p99 | Messages per racer per second | Bytes per racer per second |
| --- | --- | --- | --- | --- |
| 50 rooms × 10 | 19 / 24 % | 12 ms | 23.9 | 2,644 |
| 150 rooms × 10 | 39 / 50 % | 12 ms | 23.8 | 2,618 |
| 200 rooms × 10 | 69 / 86 % | 90 ms | 22.1 | 2,531 |

About 150 rooms of 10 humans per process is a safe budget; typical rooms (a few humans and bots) cost much less. Rooms
live in memory, so one process is one shard.

## 13. Monitoring

`/metrics` (Prometheus text) is served on a separate port (`SEAL_RACE_METRICS_PORT`, 9466 in the image; `off`
disables it) and answers 404 on the public port. The scrape job, alert rules and a Grafana dashboard are in
`deploy/monitoring/`. The tick pump runs every 4 ms only while a race is loading or running, otherwise once a second.

## 14. Testing

- `pnpm -C apps/seal-race-server test`: room lifecycle, codes, the name filter, the loadout allowlist, rate limits,
  host migration, reconnects, expiry, matchmaking on a fake clock, the networked race in process (two clients and
  bots over simulated latency on both tracks; every hash equals the server's and `replay`), rollback, chat, identity,
  the chain library and the chain server against a fake node.
- `pnpm -C apps/seal-race-server race-check ws://127.0.0.1:5288/ws`: two scripted clients race in real time through a
  running server and compare every hash.
- `node --experimental-strip-types apps/seal-race-server/scripts/mm-sim.ts`: the Quick Race arrival simulation.
