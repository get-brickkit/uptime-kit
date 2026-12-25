<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/logo-dark.svg">
    <img src="public/logo-light.svg" alt="" width="72" height="72">
  </picture>
</p>

<h1 align="center">Wakebird</h1>

<p align="center">
  Self-hosted uptime monitoring that your AI agent can set up.<br>
  Checks, alerts and status pages on your own server. One 38 MB image and Postgres.
</p>

<p align="center">
  <a href="https://wakebird.dev">Website</a> · <a href="https://wakebird.dev/docs">Docs</a> · <a href="https://wakebird.dev/demo">Sample status page</a> · <a href="https://wakebird.dev/guides/uptime-kuma">Move from Uptime Kuma</a>
</p>

![A person asks an agent to watch three sites and make a status page with the Midnight theme. The agent makes three calls to Wakebird. Three monitors appear, all up, and the status page is live.](.github/readme/agent.gif)

**Coming from Uptime Kuma?** Give Wakebird your `kuma.db` to [bring your monitors, alerts and status pages](#bring-your-data-from-uptime-kuma). You also get checks from several places, setup by an agent, and teams with roles.

## Install

On a server with Docker:

```sh
curl -fsSL https://wakebird.dev/install.sh | sh
```

The script asks for your address and an optional mail server, then starts Wakebird and Postgres. It prints a setup link: open it to create your account. It also asks whether Wakebird may watch addresses on your own network, such as 192.168.x.x.

To upgrade, run it again. `docker compose pull` alone keeps the old compose file, and new settings then do nothing.

There are guides for [Docker](https://wakebird.dev/guides/deploy-docker), [Coolify](https://wakebird.dev/guides/deploy-coolify), [Dokploy](https://wakebird.dev/guides/deploy-dokploy), [Openship](https://wakebird.dev/guides/deploy-openship), [Railway](https://wakebird.dev/guides/deploy-railway) and [Render](https://wakebird.dev/guides/deploy-render).

## Is it down, or is it just you?

Check a site from several places. By default, Wakebird calls it down only when most of them fail. You can also choose any or all. The alert says where. A location is the same image on another machine, with no database and no open port. For HTTP checks you also see where the time goes: DNS, connecting, TLS, waiting or download.

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/monitor-dark.webp"><img src=".github/readme/monitor-light.webp" alt="One monitor, down from Frankfurt and Mumbai and up from This server, with a response time chart and a bar that splits the time into DNS, connect, TLS, waiting and download"></picture>

## A status page that looks like yours

Pick one of ten themes, set your brand colour and use your own domain. No CSS needed. Here are six of them:

<picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/themes-dark.webp"><img src=".github/readme/themes-light.webp" alt="The same status page, with everything up, in six themes: Midnight, Hello, Paper, Banner, Headline and Grid"></picture>

## What you get

<table>
  <tr>
    <td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/dashboard-dark.webp"><img src=".github/readme/dashboard-light.webp" alt="The dashboard: eight monitors in two groups, one of them down"></picture></td>
    <td width="50%"><picture><source media="(prefers-color-scheme: dark)" srcset=".github/readme/channels-dark.webp"><img src=".github/readme/channels-light.webp" alt="The menu with the 16 kinds of alert channel you can add"></picture></td>
  </tr>
</table>

- **Checks:** HTTP(S) with keyword and JSON rules, TCP, ping, DNS, WebSocket, push heartbeats and certificate expiry, as often as every 20 seconds.
- **Other people's outages:** follow the public status page of a provider (Atlassian Statuspage, Instatus or another Wakebird). Prometheus Alertmanager can send its alerts in too.
- **Alerts:** 16 kinds of channel, such as Slack, Discord, Teams, Telegram, email, PagerDuty and webhooks. [Apprise](https://github.com/caronc/apprise) adds many more, if you run its API server. You get one alert when a monitor goes down and one when it is back.
- **Status pages:** incident updates, email subscribers, an RSS feed, up to 90 days of history, and a password if you want one.
- **Maintenance windows:** once, daily, weekly or monthly, in your time zone. Planned work does not count as downtime.
- **Teams:** invitations, roles, passkeys, API keys, and [single sign-on](https://wakebird.dev/docs/sign-in) with OpenID Connect, Google or GitHub.
- **Backups:** every 6 hours to your S3 or R2 bucket, encrypted when you set a key.

<p align="center"><sub>The pictures show sample data.</sub></p>

## Let your agent set it up

Wakebird has an MCP server at `/mcp`. Connect Claude Code, then run `/mcp` inside it to sign in:

```sh
claude mcp add --transport http wakebird https://YOUR-SERVER/mcp
```

Then ask for what you want:

> Monitor example.com and api.example.com/health, alert me on Slack at this webhook, and make a status page called Example.

You choose whether the agent can only read or can also change things. [Cursor and other clients](https://wakebird.dev/docs/mcp) work too.

## Bring your data from Uptime Kuma

Give Wakebird your `kuma.db`. It brings over your monitors, alerts, status pages, maintenance windows and 90 days of daily uptime. You see the full plan before anything is created, with what cannot come along.

[Uptime Kuma guide](https://wakebird.dev/guides/uptime-kuma) · [Gatus guide](https://wakebird.dev/guides/gatus) · [Checkmate guide](https://wakebird.dev/guides/checkmate)

## What it does not do

- **No checks in a real browser,** and none for Docker containers, databases by query, MQTT, gRPC, SNMP or game servers.
- **No SMS or phone calls of its own.** Use a channel that makes them, such as PagerDuty.
- **It cannot tell you that its own server is down.** Locations check your sites, but the server sends the alerts. Watch Wakebird from somewhere else.
- **No one-time codes at sign-in.** There are passkeys.
- **The interface is in English only.**
- **There is no hosted version.** You run it yourself.

## Built on Brick

Wakebird is a [Brick](https://brickkit.dev) app: one Bun process and one Postgres database, with no Redis and no separate worker unless you add a location. When a check fails, the event is saved in the same transaction as the monitor's new state, so a crash cannot lose an alert. This is the listener that opens an incident:

```ts
export const openIncident = uptime.listener({
    name: "open-incident",
    on: uptime.events.monitorDown,
    run: function* ({ payload: p }) {
        const db = yield* Db;
        // …insert the incident
    },
});
```

The tables, listeners, schedules, API and MCP tools are in [`src/services/uptime`](src/services/uptime). If you want to build something like this, [start with Brick](https://brickkit.dev/docs).

## Develop

You need [Bun](https://bun.sh) and Postgres.

```sh
bun install
bun run db:up          # Postgres in Docker on localhost:5433
cp .env.example .env
bun run db:migrate
bun run dev            # API on :4000, page on :5179
```

To run it as a server does, without Vite: `bun run build`, then `bun run start` (API and page on one port, and it applies `drizzle/` first).

Sample data for screenshots and local work, with a signed-in session for Playwright in `.data/demo-session.json`:

```sh
bun scripts/demo.ts
```

It prints a sign-in for `demo@acme.example`. Its monitors point at addresses that do not exist and are never checked. It refuses a database with monitors or users of your own. `--reset` empties the database first, and needs `demo`, `dev` or `test` as a word in its name, as in `uptime_dev`.

Tests use a database of their own, which they empty before each test:

```sh
TEST_DATABASE_URL=postgresql://uptime:uptime@localhost:5433/uptime_kit_test bun run test
```

Also: `bun run typecheck`, `lint`, `format`, `build`, `db:generate`.

[CONTRIBUTING.md](CONTRIBUTING.md) has the checks, the layout, and how to add an alert channel or a monitor type.

## License

[MIT](LICENSE)
