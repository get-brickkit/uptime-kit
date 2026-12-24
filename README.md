# Uptime Kit

A self-hosted uptime monitor: checks for your sites, APIs and servers, alerts on Slack, email and 13 other channels, and public status pages. Built on [Brick](https://brickkit.dev).

```sh
curl -fsSL https://uptime.brickkit.dev/install.sh | sh
```

Docs: [uptime.brickkit.dev/docs](https://uptime.brickkit.dev/docs). In the code they are `web/docs.ts`, `web/self-hosting.ts` and `web/deploy.ts`.

## Develop

You need [Bun](https://bun.sh) and Postgres.

```sh
bun install
bun run db:up          # Postgres in Docker on localhost:5433
cp .env.example .env
bun run db:migrate
bun run dev            # API on :4000, page on :5179
```

Tests use a database of their own, which they empty before each test:

```sh
TEST_DATABASE_URL=postgresql://uptime:uptime@localhost:5433/uptime_kit_test bun run test
```

Also: `bun run typecheck`, `lint`, `format`, `build`, `db:generate`.

## License

[MIT](LICENSE)
