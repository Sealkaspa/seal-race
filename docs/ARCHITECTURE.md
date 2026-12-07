# Architecture

Seal Race is one pnpm workspace with two apps and four libraries.

```
apps/seal-race            browser client (React 18, three.js / React Three Fiber, zustand, Vite)
apps/seal-race-server     game server (Node 22, ws, node:sqlite)
packages/seal-race-sim    deterministic race simulation (no dependencies)
packages/seal-race-net    wire protocol, rollback core, Race on Kaspa chain library (./chain)
packages/codec            Kaspa encodings (trimmed copy)
packages/txbuilder        Kaspa transaction pieces and the Shop builders (trimmed copy)
packages/contracts        RaceDeposit and Shop / Locker covenants (Silverscript) and their build outputs
```

TypeScript runs directly in Node with `--experimental-strip-types` (server, tests, tools); the client is bundled by
Vite. There is no build step between the packages: workspace packages export their `src/*.ts`.

## Two layers: the referee and the presentation

| Layer | Where | Rules |
| --- | --- | --- |
| Simulation | `packages/seal-race-sim` | Integers only (millimetres, ticks, mm per tick), fixed 60 Hz ticks, a pure `step(state, inputs)`. It decides every result: positions, lanes, bumps, pickups, finish order. Same config and inputs give the same `hashState` everywhere. |
| Client | `apps/seal-race` | Reads sim state, never writes it. Floats, splines, animation, particles, camera, audio and HUD. Anything here can change without changing a result. |

`packages/seal-race-sim/test/forbidden.test.ts` keeps the simulation honest: it scans the source for floating-point
maths, clocks and engine randomness (`Math.random`, `Math.sin`, `Date`, ...).

## Client

| Folder | What |
| --- | --- |
| `src/game` | `loop.ts` (`RaceRunner`): the fixed-tick accumulator, input stamping, interpolation, the replay check; `input.ts` keyboard and touch; `spectate.ts` |
| `src/net` | the socket, clock sync, the networked runner (prediction, rollback, drawn corrections), the lobby store, chat |
| `src/render` | the race scene: `trackPath.ts` turns the track sections into a sampled centre line; terrain, walls and props are streamed in chunks built in a worker; seals, items, effects, camera, sky and the look (lighting, materials, post-processing) |
| `src/render/quality` | the adaptive quality ladder: a GPU-name prior, a short lobby probe, and a frame-time controller that steps tiers up or down |
| `src/lobby` | the 3D lobby scene, bots for private rooms and offline practice, Quick Race UI state |
| `src/ui` | the DOM HUD, menus, results, emote picker |
| `src/audio` | procedural sound and music: recipes in `sounds.ts` are baked to buffers in a worker on the first user gesture |
| `src/identity` | wallet sign-in, profile, leaderboards, the shop |
| `src/chain` | Race on Kaspa in the tab: the session key, the deposit card, move and chat records, the fallback ladder, the in-page fake chain for client-only development |
| `src/share` | share links and cards |

### The tick loop

1. Each frame adds real time to an accumulator (capped at 0.25 s).
2. While the accumulator holds a full tick, the runner takes the queued actions, stamps them with the current tick,
   adds bot inputs and calls `step` (at most 8 ticks per frame).
3. The last two ticks' positions are kept, and seals are drawn at `prev + (cur - prev) * alpha`. Rendering never runs
   the sim and the sim never waits for rendering.
4. When the race finishes, the results screen replays `(config, inputLog)` and checks that the hashes match.

### Assets

Models live in `public/models` as meshopt-compressed GLBs with KTX2 textures; `models-low` and `models-first` are
smaller copies for the LOW tier and for a fast first paint on slow connections. `scripts/` rebuilds the derived sets
from the hero files (LODs, KTX2 conversion, the low set, the crowd seal mesh). In a production build every public file
is also emitted under a content-hashed name, and a service worker written at build time caches those immutable files.

## Server

| File | What |
| --- | --- |
| `src/main.ts`, `src/server.ts` | HTTP + WebSocket on one port (`/ws`, `/health`, `/stats`, `/play/*`, static files), the tick pump |
| `src/rooms.ts` | private and public rooms, the lobby, host migration, reconnect grace, idle expiry |
| `src/matchmaker.ts` | Quick Race rules as small pure functions: placement, timers, merging, track votes |
| `src/race.ts` | the authoritative race: runs the sim at 60 Hz with the room's seed, confirms inputs, sends frames, hashes and snapshots |
| `src/chat.ts`, `src/chatFilter.ts` | lobby chat and its automatic moderation |
| `src/limits.ts`, `src/validate.ts` | per-IP token buckets, message validation |
| `src/metrics.ts` | Prometheus text on a separate port |
| `src/identity/` | Kaspa sign-in, sessions, leaderboards, badges, the shop, SQLite storage and daily snapshots |
| `src/identity/chain/` | Race on Kaspa: the deposit registry and race gate, the relay and its checks, the node client (wRPC JSON), the fallback ladder, the keyless refund sweep, chat and emote records, Shop claims |
| `src/share/` | share links and Open Graph cards drawn with resvg in a worker thread |

The server holds no private key of value. It relays transactions that players' tabs sign, after checking that each
one spends only that player's deposit in an allowed shape.

## Networking

The server is authoritative; clients predict. Inputs are tagged with the tick they should apply at; the server
confirms every tick's human inputs in `frames`, and sends a state hash every 30 ticks. A client keeps a confirmed
state and a predicted state, rolls back and re-simulates when confirmed inputs differ from its prediction, and blends
any visible correction over about 100 ms. Bots are a pure function of the state, so they are computed locally and
never sent. See [NET_PROTOCOL.md](NET_PROTOCOL.md).

## Kaspa

`packages/seal-race-net/src/chain` is the shared chain library: the `RaceDeposit` binding (program, state, address),
the payload registry (`KG 01 <kind>`), the five deposit transaction shapes, signing (BIP-340 via `@noble/curves`), the
KIP-9 mass and fee budget, and test vectors. The tab and the server use the same code, so the tab writes byte for byte
what the server checks.

The Shop builders in `packages/txbuilder` assemble transactions with the rusty-kaspa WASM SDK from
`@kassealhq/sdk`, loaded lazily on the first purchase. The contracts and their guarantees are in
[CONTRACTS.md](CONTRACTS.md).

## Tests

| Suite | Command | Covers |
| --- | --- | --- |
| Simulation | `pnpm -C packages/seal-race-sim test` | rules, tracks, determinism, snapshots, replays, bots |
| Server | `pnpm -C apps/seal-race-server test` | rooms, matchmaking, the networked race in process (hash = replay), rollback, chat, identity, the chain library and the chain server against a fake node, share cards |
| Client | `pnpm -C apps/seal-race test` | quality controller, layouts, audio, chain state in the tab, the shop flow, lobby logic |
| Shop builders | `pnpm -C packages/txbuilder test` | programs against the committed build, vectors, every Shop shape, re-pointing, the pre-broadcast check |
