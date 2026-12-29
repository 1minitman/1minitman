# One Dockerfile for both Bun services. Build from the repo root:
#   docker build -f infra/docker/service.Dockerfile --build-arg SERVICE=api -t 1minitman-api .
#   docker build -f infra/docker/service.Dockerfile --build-arg SERVICE=worker -t 1minitman-worker .
# P-1125 (TRX-899): each base image is pinned by digest as well as tag, so a re-pushed tag cannot
# change what is built. The tag is for readers; the digest decides. Change both together: the
# digest is the multi-platform index of the tag (`docker buildx imagetools inspect <image:tag>`).
ARG BUN_VERSION=1.5.0
ARG BUN_DIGEST=sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d

FROM node:24-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS build
ARG SERVICE
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH CI=1 HUSKY=0
RUN corepack enable
WORKDIR /repo
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/${SERVICE}/package.json apps/${SERVICE}/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/entitlements/package.json packages/entitlements/
COPY packages/i18n/package.json packages/i18n/
# Every workspace package a service depends on, directly or not, must be known to the install, or
# pnpm links nothing for it and the bundle cannot resolve it later: the api and the worker use
# messaging, redaction and storage, and messaging uses tokens (P-0339). A package added to a
# service's dependencies needs its manifest here too.
COPY packages/messaging/package.json packages/messaging/
COPY packages/redaction/package.json packages/redaction/
COPY packages/storage/package.json packages/storage/
COPY packages/tokens/package.json packages/tokens/
RUN pnpm install --frozen-lockfile --filter "@1minitman/${SERVICE}..."
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/${SERVICE} apps/${SERVICE}
# `@1minitman/tokens` exports only its built `dist/` (not committed); the e-mail layout in
# `@1minitman/messaging` imports it (P-0339), so it is built before the bundle. Its build has no
# dependencies (plain Node, `build.mjs`).
RUN pnpm --filter "@1minitman/tokens" build
# Bundles the service and its workspace packages into one file.
RUN pnpm --filter "@1minitman/${SERVICE}" build

FROM oven/bun:${BUN_VERSION}-slim@${BUN_DIGEST} AS run
ARG SERVICE
# The base image lags behind Debian's security fixes, so they are installed here for both
# services. The CI job image-scan (1MM-ADR-0085) fails when a high or critical finding with a
# fix is left in either image.
RUN apt-get update \
    && apt-get -y upgrade --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
# The worker's backups.dump needs pg_dump of the server's major version, and the restore runbook
# pg_restore (GAP-MOD00-40, MOD-00-OPS-02). Debian ships an older major, so the client comes from
# the PostgreSQL project's own apt repository (PGDG), whose signing key the postgresql-common
# package carries. Major version 16 matches Neon and docker-compose; the api image stays without it.
ARG PG_MAJOR=16
ENV NODE_ENV=production PATH=/usr/lib/postgresql/${PG_MAJOR}/bin:$PATH
RUN if [ "$SERVICE" = "worker" ]; then \
      apt-get update \
      && apt-get install -y --no-install-recommends ca-certificates postgresql-common \
      && /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y \
      && apt-get install -y --no-install-recommends "postgresql-client-${PG_MAJOR}" \
      && pg_dump --version | grep -q " ${PG_MAJOR}\." \
      && pg_restore --version | grep -q " ${PG_MAJOR}\." \
      && rm -rf /var/lib/apt/lists/*; \
    fi
WORKDIR /app
COPY --from=build /repo/apps/${SERVICE}/dist ./dist
USER bun
EXPOSE 4000
CMD ["bun", "dist/main.js"]
