# Security policy

Seal Race handles real value when Race on Kaspa is enabled: session deposits, Shop purchases and the relay of signed
transactions. We take reports seriously and are grateful for them.

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub's private vulnerability reporting: open the repository's
**Security** tab and choose **Report a vulnerability** (GitHub Security Advisories). Do not open a public issue, pull
request or discussion for a security problem.

Please include:

- what is affected (contract, chain library, game server, client) and the version or commit;
- the steps to reproduce, or a proof of concept on testnet-10;
- the impact you see (for example: funds that can be moved, a deposit that can be drained below its floor, a result
  that can be forged, a server that can be crashed).

We will acknowledge your report, keep you informed while we investigate, and credit you in the advisory once a fix is
released, unless you prefer to stay anonymous.

## Scope

In scope:

- the covenants in `packages/contracts` and their guarantees as described in [docs/CONTRACTS.md](docs/CONTRACTS.md);
- the chain library (`packages/seal-race-net/src/chain`), the Shop builders (`packages/txbuilder`) and the server's
  relay checks (`apps/seal-race-server/src/identity/chain`);
- sign-in and sessions, the game server (denial of service, result forgery, chat filter bypasses that expose users)
  and the client.

Out of scope: vulnerabilities in third-party dependencies that are already public (report those upstream), issues that
need a compromised user device or wallet, and social engineering.

## Testing

Use testnet-10 and the in-memory fake node (`pnpm -C apps/seal-race-server dev:chain`). Never test against other
players' deposits or the production service, and never move funds that are not yours.
