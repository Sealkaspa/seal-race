# Seal Race

A 3D seal racing game for the browser, built on [Kaspa](https://kaspa.org). Up to ten seals belly-slide down icy
tracks, boost, bump, hop, ride each other's slipstream and pull tricks off mega ramps. Every race is decided by a
deterministic simulation, so a race replays bit for bit in any browser and on the server. With the Kaspa features
switched on, players sign in with their wallet, every move of a race is its own Kaspa transaction from a small
session deposit, and cosmetics are bought on chain.

This repository holds the whole game: the browser client, the authoritative game server, the simulation, the network
protocol, the Kaspa chain library and the two Silverscript covenants it uses.

| Glacier Run | Ice Canyon |
| --- | --- |
| ![Glacier Run](apps/seal-race/public/ui/glacier-run-card.webp) | ![Ice Canyon](apps/seal-race/public/ui/ice-canyon-card.webp) |

![Loading screen](apps/seal-race/public/ui/loading-01.webp)

## Features

- **Two tracks**, Glacier Run and Ice Canyon, each about 90 seconds: ramps and mega ramps, dash panels, obstacles,
  fish lines, an underwater dive route and a waterfall shortcut.
- **Deterministic simulation** (`packages/seal-race-sim`): integers only, 60 ticks per second, a pure
  `step(state, inputs)`. The same seed and inputs give the same state hash everywhere.
- **Multiplayer** over one WebSocket: private rooms with invite links, public Quick Race matchmaking, rollback netcode
  with input prediction, reconnects, AFK handling, lobby chat with automatic moderation and emotes.
- **Offline practice** against bots, with no server and no wallet.
- **Rendering** with three.js and React Three Fiber: KTX2 textures, meshopt-compressed models with LODs, an adaptive
  quality ladder, post-processing, weather and a lobby scene.
- **Procedural audio**: every sound and the music are synthesised in code at load; the game ships no audio files.
- **Kaspa identity** (optional): wallet sign-in with KasWare, Kaspire or Kastle, season leaderboards, badges, a cosmetics shop
  and share cards.
- **Race on Kaspa** (optional): a session deposit per player, every move and chat line recorded as a Kaspa
  transaction, refunds that need no keeper. Chat lines sent there are recorded publicly and permanently on Kaspa (a
  quick-chat line by its id, a typed line as a salted fingerprint rather than the text).

## Quick start

Requirements: Node.js 22.6 or newer and pnpm 9 (`corepack enable` gives you the pinned version).

```sh
pnpm install
pnpm dev
```

Open http://127.0.0.1:5199 and choose **Practice offline**: a full race against bots, no server and no wallet needed.

To play multiplayer on your machine, run the game server and the client together:

```sh
pnpm play
```

This starts the game server on 127.0.0.1:5288 and a client on http://127.0.0.1:5287 whose `/ws` is proxied to it.
Enter the lobby, copy the invite link and open it in a second window: each tab keeps its own seat.

Other commands:

| Command | What |
| --- | --- |
| `pnpm dev:server` | the game server alone (watch mode) |
| `pnpm -C apps/seal-race-server dev:chain` | the server with Race on Kaspa against an in-memory fake node (nothing touches a network) |
| `pnpm build` | production build of the client into `apps/seal-race/dist` |
| `pnpm typecheck` | TypeScript across the workspace |
| `pnpm test` | every test: simulation, network, server, client and the Shop builders |
| `pnpm -C packages/seal-race-sim race-length` | race times of the driver profiles on each track |

## Repository layout

| Path | What |
| --- | --- |
| `apps/seal-race` | the browser client (React, three.js, zustand, Vite) |
| `apps/seal-race-server` | the game server: rooms, matchmaking, the authoritative race, identity, chain relay, share cards |
| `packages/seal-race-sim` | the deterministic race simulation (the referee) |
| `packages/seal-race-net` | the wire protocol, rollback core and the Race on Kaspa chain library (`./chain`) |
| `packages/codec`, `packages/txbuilder` | the Kaspa encodings and transaction pieces the game uses (see below) |
| `packages/contracts` | the `RaceDeposit` and `Shop` / `Locker` covenants (Silverscript), with reproducible builds |
| `deploy` | a Dockerfile, compose files, a Caddy example and monitoring rules |
| `docs` | architecture, game design, network protocol and contract design |

## How the Kaspa integration works

Everything Kaspa is behind switches. With them off (the default) the game is a plain multiplayer racer.

- **Sign-in.** The player's wallet signs one text message (a Kaspa message signature over a server challenge). The
  server checks it in pure TypeScript and issues a play session. No transaction, no key on the server.
- **Session deposit.** Before racing, the player pays a small deposit (from 0.5 KAS) into a `RaceDeposit` covenant.
  The browser tab holds a fresh session key for it. Each move is a `record` transaction that spends the deposit back
  to itself with the move in its payload and a capped network fee. The covenant guarantees that the KAS can only go
  to miners (a capped fee per transaction) or back to the player: the session key can withdraw the rest to the
  player, the player's wallet can reclaim it at any time, and after 24 hours anyone can submit a keyless refund. The
  server relays the transactions to its own node but holds no key and no money.
- **Results** stay the server's simulation. Records are a public, signed log of the race; the race itself is decided by
  the deterministic sim, which anyone can replay.
- **Shop.** On mainnet a purchase is a plain payment to the Kaspa Dollar fund address, checked by the server at depth.
  The `Shop` / `Locker` covenants (tested on testnet-10) enforce the price and the fund payout on chain and record what
  each player owns in a per-player `Locker`.

Read more in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), [docs/GAME_DESIGN.md](docs/GAME_DESIGN.md),
[docs/NET_PROTOCOL.md](docs/NET_PROTOCOL.md) and [docs/CONTRACTS.md](docs/CONTRACTS.md).

### Kaspa libraries

`packages/codec` and `packages/txbuilder` are trimmed copies of the parts of the Kasseal codec and transaction builder
that the game imports: the address codec, Kaspa message signatures, BLAKE2b and SHA-256, BIP-340 verification, the
KIP-24 transaction id, the v1 signature hash, the KIP-9 mass and fee model, and the Shop builders. The rusty-kaspa
WASM SDK, which the Shop builders need for transaction objects and signing, comes from the public npm package
[`@kassealhq/sdk`](https://www.npmjs.com/package/@kassealhq/sdk) and is loaded only when a Shop purchase is built.

## Deploying

`deploy/` has everything for a single-server setup:

- `Dockerfile`: a multi-stage build that installs with the frozen lockfile, runs the tests, builds the client and
  bundles the server into one file; the runtime image is Node plus that file, run as an unprivileged user.
- `docker-compose.yml`: the game on `127.0.0.1:5288` with a read-only filesystem, dropped capabilities, a health
  check and one data volume (SQLite).
- `.env.example`: every setting with a comment. Copy it to `deploy/.env`.
- `compose.mainnet.yml` / `compose.testnet.yml`: Race on Kaspa overlays; `node-mainnet.compose.yml` /
  `node-testnet.compose.yml`: example rusty-kaspa nodes with `--utxoindex` and wRPC JSON.
- `Caddyfile.example`: TLS, compression, security headers and a CSP that the production build runs under.
- `monitoring/`: a Prometheus scrape job, alert rules and a Grafana dashboard for the server's `/metrics` port.

```sh
cp deploy/.env.example deploy/.env      # edit it
docker compose -f deploy/docker-compose.yml up -d --build
```

Rooms live in memory, so a restart ends running races; one instance serves about 150 rooms. Back up the SQLite file
in the data volume before every deploy when deposits are enabled.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Please report vulnerabilities privately as described in
[SECURITY.md](SECURITY.md). This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

## License and trademarks

The code is released under the [MIT License](LICENSE). Third-party components keep their own licences; see
[THIRD_PARTY.md](THIRD_PARTY.md).

The MIT License covers the code only. The **Kasseal** and **Kaspa** names and logos (including the Kaspa logo files
in `apps/seal-race/public/brand`), and the wallet logos in `apps/seal-race/public/brand/wallets`, belong to their
respective owners and are not licensed for reuse as branding. If you fork the game, give it your own name and
branding.
