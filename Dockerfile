# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 AS build
WORKDIR /src
COPY package.json bun.lock ./
COPY patches ./patches
RUN bun install --frozen-lockfile
COPY . .
# Set to 1 by scripts/record-start.ts only.
ARG RECORD_START=
# One executable, compiled ahead of time. It holds no JavaScript interpreter, so code made from a string does not run.
RUN bun run build && node_modules/.bin/brick build --outdir .tmp-build

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
# The ping monitor runs the system ping binary (no raw sockets in Bun); Docker's default ping_group_range lets it run
# unprivileged. pg_dump (Postgres 17 client) makes the backups when S3 or R2 credentials are set. The executable needs
# the C++ runtime.
RUN apk upgrade --no-cache \
 && apk add --no-cache iputils-ping postgresql17-client libstdc++ libgcc \
 && adduser -D -u 1000 uptime
WORKDIR /app
COPY --from=build /src/.tmp-build/server ./wakebird
COPY --from=build /src/LICENSE ./
COPY --from=build /src/dist ./dist
COPY --from=build /src/drizzle ./drizzle
ENV NODE_ENV=production \
    UPTIME_EDITION=self-hosted \
    UPTIME_STATIC_DIR=/app/dist \
    UPTIME_MIGRATIONS_DIR=/app/drizzle \
    PORT=8080
USER uptime
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD test "$WAKEBIRD_ROLE" = worker || wget -qO- "http://127.0.0.1:$PORT/_health" >/dev/null || exit 1
CMD ["./wakebird"]
