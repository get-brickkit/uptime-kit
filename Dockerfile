# syntax=docker/dockerfile:1
# Self-hosted Uptime Kit: one executable serves the page and /api from one port.
FROM oven/bun:1.4-alpine AS build
WORKDIR /src
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile
COPY . .
# The page into dist/, and the server compiled to one executable of bytecode (it migrates the database at start).
# Brick loads its SQLite driver and production dashboard only when an app asks for them; this one does not.
RUN bun run build \
 && node_modules/.bin/brick build src/app.ts --outdir .tmp-build \
 && bun build .tmp-build/server.js --compile --bytecode --format=esm --minify --outfile uptime-kit \
    --external @effect/sql-sqlite-bun --external drizzle-orm/effect-sqlite-bun \
    --external @brickkit/cli/production-dashboard

FROM alpine:3.22
# The ping monitor runs the system ping binary (no raw sockets in Bun); Docker's default ping_group_range lets it run
# unprivileged. pg_dump (Postgres 17 client) makes the backups when S3 or R2 credentials are set. The executable needs
# the C++ runtime.
RUN apk add --no-cache iputils-ping postgresql17-client libstdc++ libgcc \
 && adduser -D -u 1000 uptime
WORKDIR /app
COPY --from=build /src/uptime-kit ./
COPY --from=build /src/dist ./dist
COPY --from=build /src/drizzle ./drizzle
ENV NODE_ENV=production \
    UPTIME_EDITION=self-hosted \
    UPTIME_STATIC_DIR=/app/dist \
    UPTIME_MIGRATIONS_DIR=/app/drizzle \
    PORT=8080
# Not root. It writes nothing: state is in Postgres.
USER uptime
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- "http://127.0.0.1:$PORT/_health" >/dev/null || exit 1
CMD ["./uptime-kit"]
