# Changelog

Write the next release as a new section at the top, then run the release workflow on GitHub (Actions → release →
Run workflow). It builds the image, then publishes the release with that section as its notes. A version that is
already released is skipped.

## 0.1.6

**Wakebird went through airport security and had to leave a lot of things in the tray.**

### 🪶 A smaller download

The server came with an image editor, a WebAssembly engine, a second Postgres driver and a guide to where words end in
Thai. It used none of them. They are gone.

- The image you download went from 42.6 MB to 33.4 MB.
- The program inside went from 75 MB to 59 MB on ARM, and from 74 MB to 57 MB on x64.
- Every feature is still there. We ran the old and the new one through the same 114 steps and compared the answers.

### 🐘 It asks the database once

To draw the dashboard, Wakebird asked Postgres about each monitor, one by one, like a child on a long drive. With 25
monitors that was 80 questions. Now it is a handful, and it stays a handful when you add more.

- **The dashboard takes about 80% less processor time**, measured with 25 monitors. Monitor pages and public status pages
  got the same treatment.
- **It sits in about 50 MB of memory instead of 74 MB** when nothing is going on.
- It does not start faster. It took about a tenth of a second before, and it still does.

### 🔒 Encrypted means all of it

If your `DATABASE_URL` ends in `?ssl=true` or `?ssl=require`, only some of the connections to your database were
encrypted. Now all of them are. `?sslmode=require` was always right and stays the same.

### Before you upgrade

Most people have nothing to prepare. Your monitors, history, settings and sign-in all stay.

Check one thing if your `DATABASE_URL` has `ssl=require`, or you set `PGSSLMODE` or `PGSSL`: Wakebird now checks the
certificate of your database, and does not start if it cannot trust it. If your database has a self-signed certificate,
mount that certificate into the container and set `NODE_EXTRA_CA_CERTS` to its path before you upgrade.

## 0.1.5

**The response time chart went to the optician.**

### 📈 A chart you can read without squinting

The old chart had steps such as 175 ms, a time axis that said "-18h", and enough dots to knit a sweater. We drew it
again.

- **Round numbers and real clock times.** 100, 200, 300 ms. 6:00 PM. No mental arithmetic at 3 in the morning.
- **Point at it.** You get the time and the response of that moment. (Mouse and touch only for now. Keyboard, we owe you
  one.)
- **An outage is one red band** across the time it lasted, in steps of 10 minutes. We hope you never see one.
- **Fast monitors get to show off.** Say your database answers in 9 ms. The old chart drew that as a flat line on the
  floor. Now the scale fits the monitor, so you can see it wiggle.

### 🙈 The sidebar learned to hide

Collapse the sidebar, and it should show only icons. Ours left bits of its labels sticking out, like a kid behind a
curtain. Now it hides properly.

### Before you upgrade

Nothing to prepare. Your monitors, history, settings and sign-in all stay.

## 0.1.4

**Uptime Kit is now called Wakebird. Same app, better name.**

There are several other projects called UptimeKit, so we picked a name of our own: the bird that wakes you when your
site goes down.

### 🐦 What changed

- The site and docs are at [wakebird.dev](https://wakebird.dev). The old address sends you there.
- The image is `ghcr.io/get-brickkit/wakebird`. The old image name keeps getting new versions too.
- The repository is `get-brickkit/wakebird`. GitHub forwards the old address.
- Checks now send `wakebird/1.0` as their user agent. If a firewall allows `uptime-kit/1.0` by name, change it there.
- A new status page domain is verified with a `_wakebird` TXT record. Domains you already verified stay verified.

### Before you upgrade

Run the install command again and it upgrades the install you have, in the folder it is in. If you pinned a version, it
stops and asks you to choose a new one. If you pinned it on Coolify, Dokploy or Openship, set `WAKEBIRD_VERSION` first:
`UPTIME_KIT_VERSION` is no longer read. Your accounts, monitors, history, API keys and backups stay, and nobody is signed out.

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
