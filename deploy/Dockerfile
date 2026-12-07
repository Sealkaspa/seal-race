# syntax=docker/dockerfile:1.7
# Seal Race: the game server and the built client in one image.
# Build from the repository root:
#   docker compose -f deploy/docker-compose.yml build
# Stage 1 installs the workspace (frozen lockfile), runs the tests, builds the client and bundles the server into one
# file; stage 2 is node + that file + the static client, run as the unprivileged `node` user.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
ENV PNPM_HOME=/pnpm CI=1
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@9.15.9 --activate
WORKDIR /src

# dependencies first (cached until a manifest or the lockfile changes)
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/seal-race-sim/package.json packages/seal-race-sim/
COPY packages/seal-race-net/package.json packages/seal-race-net/
COPY packages/codec/package.json packages/codec/
COPY packages/txbuilder/package.json packages/txbuilder/
COPY apps/seal-race/package.json apps/seal-race/
COPY apps/seal-race-server/package.json apps/seal-race-server/
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store

COPY packages/seal-race-sim packages/seal-race-sim
COPY packages/seal-race-net packages/seal-race-net
COPY packages/codec packages/codec
COPY packages/txbuilder packages/txbuilder
# the contracts' build outputs (RaceDeposit and Shop/Locker templates, test vectors) the chain library and its tests read
COPY packages/contracts/race/v1/artifacts packages/contracts/race/v1/artifacts
COPY packages/contracts/shop/v1/artifacts packages/contracts/shop/v1/artifacts
COPY apps/seal-race apps/seal-race
COPY apps/seal-race-server apps/seal-race-server
COPY deploy/build-server.mjs deploy/

ARG SKIP_TESTS=0
RUN if [ "$SKIP_TESTS" != "1" ]; then \
      pnpm -C packages/seal-race-sim test && pnpm -C apps/seal-race-server test; \
    fi

# the public origin the client links to (share links); the Race on Kaspa client switches
# (apps/seal-race/src/chain/flags.ts) are off unless a build sets them
ARG PUBLIC_URL=http://localhost:5288
ARG WALLET_REQUIRED=0
ARG ON_CHAIN=0
ARG SHOP_CONTRACT=0
RUN cd apps/seal-race && VITE_SEAL_RACE_PUBLIC_URL="$PUBLIC_URL" \
      VITE_SEAL_RACE_WALLET_REQUIRED="$WALLET_REQUIRED" VITE_SEAL_RACE_ON_CHAIN="$ON_CHAIN" \
      VITE_SEAL_RACE_SHOP_CONTRACT="$SHOP_CONTRACT" \
      pnpm exec vite build --outDir /out/public --emptyOutDir
RUN node deploy/build-server.mjs /out/server.mjs

FROM ${NODE_IMAGE} AS runtime
LABEL org.opencontainers.image.title="seal-race" \
      org.opencontainers.image.description="Seal Race game server and client"
ENV NODE_ENV=production \
    SEAL_RACE_HOST=0.0.0.0 \
    SEAL_RACE_PORT=5288 \
    SEAL_RACE_STATIC_DIR=/app/public \
    SEAL_RACE_METRICS_PORT=9466 \
    NODE_OPTIONS=--max-old-space-size=1536
WORKDIR /app
# root-owned files: the node user can read them, never change them
COPY --from=build /out/ /app/
# the SQLite volume's mount point (identity, leaderboards, deposits), owned by node
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 5288 9466
# health: bash's /dev/tcp (bash is in the slim image), so no new Node process every 30 s
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/5288 && printf 'GET /health HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q '\"ok\":true' <&3"]
CMD ["node", "--no-warnings=ExperimentalWarning", "/app/server.mjs"]
