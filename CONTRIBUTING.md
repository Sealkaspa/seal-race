# Contributing to Seal Race

Thanks for helping. Bug reports, fixes, tuning, art and documentation are all welcome.

## Getting set up

```sh
corepack enable          # pnpm 9, as pinned in package.json
pnpm install
pnpm dev                 # client on http://127.0.0.1:5199 (Practice offline needs no server)
pnpm play                # game server + client, for multiplayer on one machine
```

Node.js 22.6 or newer is required: the server, the tests and the tools run TypeScript directly with
`--experimental-strip-types`.

## Before you open a pull request

```sh
pnpm typecheck
pnpm test
```

Both must pass; CI runs the same commands.

- **Keep the simulation deterministic.** `packages/seal-race-sim` is the referee: integers only, no clocks, no
  `Math.random`, no floating-point maths (`test/forbidden.test.ts` checks the source). Any change that can move a
  result changes the build fingerprint, so clients of another build are told to reload. Add a test that replays a race
  and compares hashes when you touch the rules.
- **Rules belong in `RULES`.** Tuning constants live in `packages/seal-race-sim/src/rules.ts` with a comment that says
  why the value is what it is. Use `pnpm -C packages/seal-race-sim race-length` to check race times after a change.
- **The client never writes sim state.** Presentation (camera, effects, audio, HUD) reads the state and may change
  freely.
- **Protocol changes are additive.** New messages and optional fields keep older clients working; anything else bumps
  `PROTOCOL_VERSION`.
- **Contracts are frozen per version.** A change to a `.sil` file is a new contract version with a new build
  (`build.py`, then `build.py --check`), new artifacts, and updated TypeScript bindings and tests. Explain the security
  argument in the pull request.
- **No secrets.** Never commit keys, seeds, `.env` files or real wallet data. Tests use deterministic test keys and
  synthetic amounts.

## Style

- TypeScript with `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`.
- Comments explain why, in plain sentences. Keep lines within 120 characters.
- Small, focused pull requests with a clear description are easiest to review.

## Assets

The 3D models, textures and 2-D art are part of the game. If you contribute art, make sure you have the right to
release it under the project's licence and say where it came from in the pull request. Run the model scripts in
`apps/seal-race/scripts/` to produce the LOD, KTX2 and low-tier copies.

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md). By participating you agree to uphold it.
