# Changelog

Write the next release as a new section at the top, then run the release workflow on GitHub (Actions → release →
Run workflow). It builds the image, then publishes the release with that section as its notes. A version that is
already released is skipped.

## 0.1.3

**The tidy-up. We went back for the things 0.1.2 left on the floor.**

### 🧹 Stuck incidents, finally closed

In 0.1.2 we said that incidents already stuck open would stay open, and we said sorry. That bothered us. So this update
closes them for you, at the moment your site came back. If something is down right now, its incident stays open, as it
should.

### 🔑 One guesser no longer locks everyone out

Does your status page have a password, and does Uptime Kit sit behind a proxy such as Caddy? Then ten tries by any one
person kept every visitor out for up to a minute. Now each visitor gets their own ten tries.

Your proxy has to pass on the visitor's address in `x-forwarded-for`. Caddy already does. For others, see
[the docs](https://uptime.brickkit.dev/docs).

### 🥦 Vegetables

Brick, the framework that Uptime Kit runs on, fixed three security problems. Uptime Kit does not use the parts that had
them, but you get the fixed version anyway.

### Before you upgrade

Nothing to prepare. The stuck incidents close by themselves the first time the new version starts.

## 0.1.2

**Uptime Kit went on a diet, and learned to count to one.**

### 🪶 Smaller and lighter

The server is now compiled to machine code before it reaches you, instead of carrying a JavaScript engine around just
in case.

- **The download is a third smaller**: 42 MB, down from 64 MB.
- **It uses less than half the memory**: 39 MB, down from 86 MB, after the same short test session.

That small server in the corner that already runs too many things? It just got some room back. (We measured on ARM. Your
numbers will differ a little.)

### 🔔 One outage, one incident

Picture it: your site goes down. You panic and press **Check now**, at the very moment the scheduled check is running.
Both find the site down, and both want to be the one to tell you. So you could get two alerts and two incidents, and
one of them stayed open long after your site was back.

Now the two checks talk to each other. You get one alert and one incident, and it closes when your site is up again.
Go ahead, press **Check now**.

An incident that is already stuck open from before stays open. Sorry about that one.

### Before you upgrade

Nothing to prepare. Your monitors, history, settings and sign-in all stay.

## 0.1.1

- Sign-in now holds when another app that uses Better Auth runs on a parent domain, such as `example.com` next to
  `uptime.example.com`. Everyone signs in once more after this update.

## 0.1.0

The first self-hosted release.

- One-line install: `curl -fsSL https://uptime.brickkit.dev/install.sh | sh`, which also upgrades.
- HTTP(S), TCP, ping, DNS, WebSocket, push and certificate checks, with retries, reminders and maintenance windows.
- Alerts to 15 channel kinds, including email, Slack, Discord, Teams, Telegram and PagerDuty.
- Public status pages with custom domains, passwords, RSS and badges.
- Teams with roles, a REST API and an MCP server for AI agents.
- Imports from Uptime Kuma, Gatus and Checkmate.
- Optional encrypted backups every 6 hours to S3 or R2.
