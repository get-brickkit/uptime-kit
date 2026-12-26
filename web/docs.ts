import { CHANNEL_KINDS } from "./shared/channel-kinds";
import { DESIGNS, DESIGN_IDS } from "./shared/designs";

export interface Doc {
    slug: string;
    title: string;
    summary: string;
    md: string;
}

export const DOCS: readonly Doc[] = [
    {
        slug: "getting-started",
        title: "Getting started",
        summary: "Create an account, add a monitor, get alerted and share a status page.",
        md: `## Create your account

Open Wakebird and create an account. You get a team of your own, named after you, and you are its owner. On a new self-hosted server, open the setup link from the server's log to create the first account. After that sign-up is closed: people join from an invitation. See [Self-host Wakebird](/guides/self-hosting).

## Add a monitor

1. Open Monitors and choose to add one.
2. Paste a URL (\`https://api.example.com/health\`), or a host and port for a TCP check.
3. Save. The first check runs within seconds.

A monitor is "pending" until its first check, then "up" or "down". It goes down only after it has failed more times in a row than its retries allow, so one dropped packet does not page you. See [Monitors](/docs/monitors) for every type and option.

## Get alerted

Add a channel under Notifications (email, Slack, Discord, and others), send a test, then attach it to your monitors. Without a channel a monitor still records incidents, but nobody is told. See [Alerts and channels](/docs/alerts).

## Share a status page

Under Status pages, make a page, pick the monitors it shows and group them. The page is public at \`/status/<slug>\`. See [Status pages](/docs/status-pages).

## Find anything with the keyboard

Press Ctrl+K, or Cmd+K on a Mac, or use the search button at the top. Type part of a monitor's name, address, tag or group, or the name of a page, and press Enter. The same menu adds a monitor, checks, pauses or resumes one, adds a channel, makes a status page, starts maintenance and signs you out. On a Mac, Ctrl+K inside a text field keeps its usual job; use Cmd+K there.

## Limits

There is no cap on monitors, channels or status pages. A check runs at most every 20 seconds.

## Where to go next

- [Monitors](/docs/monitors): types, options and what each check does.
- [Alerts and channels](/docs/alerts): the ${CHANNEL_KINDS.length} channel kinds, reminders and tests.
- [API keys and REST API](/docs/api) and [MCP for agents](/docs/mcp): set up and read monitoring from scripts and AI agents.
- [Importing](/docs/importing): move over from Uptime Kuma, Gatus or Checkmate.`,
    },
    {
        slug: "monitors",
        title: "Monitors",
        summary: "The types of check, their options, timing and retries.",
        md: `## Types

Each monitor has one type. All of them record a result and the heartbeat bar (the last 50 checks), and all but Alertmanager a response time.

| Type | Up when | Notes |
| --- | --- | --- |
| HTTP(S) | The response status is accepted and the optional body checks pass | The most options: see below |
| TCP port | A connection opens | Host and port |
| Ping | The host answers an ICMP echo | Uses the system \`ping\` binary, to the address that passed the address check. Some platforms do not allow it: HTTP, TCP and DNS work everywhere |
| DNS | The name resolves | Record type A, AAAA, CNAME, MX, TXT or NS. You can name a resolver (a public address, unless private targets are allowed) and require the answer to contain some text |
| WebSocket | The \`ws://\` or \`wss://\` upgrade succeeds | |
| Certificate | The TLS certificate of an HTTPS address has more than a set number of days left | Goes down under your warning threshold (14 days by default) |
| Push (heartbeat) | A call arrives on time | The job calls Wakebird instead of the reverse: see below |
| Prometheus Alertmanager | No alert that counts is firing | Alertmanager calls Wakebird: see below |
| Status page of a provider | The provider's own status page reports no outage | Atlassian Statuspage, Instatus and Wakebird pages: see below |

## HTTP options

- Method, request headers and request body. Header values are secrets: they are never shown again, only the names. Wakebird sets \`Content-Length\` and \`Transfer-Encoding\` itself and refuses them here. When the address moves to another scheme, host or port, type the values again: the saved ones are not sent there. Adding, changing or removing a \`Host\` header counts the same, and then type the address again too if it has a query. Another path on the same server keeps them.
- Ignore TLS errors, for a self-signed certificate.
- Accepted status codes, as a list and ranges: \`200-299,301\`. The default is \`200-399\`.
- Follow redirects, on by default, up to 5 hops. Headers and body are dropped on a redirect to another origin, and every hop is checked against the address rules.
- A keyword that must appear in the body, or must not. Only the first 1 MB of the body is read.
- A JSON query: a dotted path with \`[n]\` indexes, such as \`data.items[0].status\`, compared with \`==\`, \`!=\`, \`contains\`, \`<\`, \`>\` or \`regex\`. A regular expression is limited to 500 characters and is stopped if it takes over 250 ms.
- A response time limit: the monitor is down when the answer takes longer. 0 turns it off.

## Push monitors

A push monitor has a secret address, \`GET\` or \`POST /api/push/<token>\`. Your job calls it when it runs. Add \`?status=down&msg=...\` to report a failure and \`?ping=<ms>\` to report how long it took, a day at most. The address accepts one call a second at most.

The monitor goes down when no call arrives within its interval plus 10 seconds. Incidents and alerts are the same as for any other monitor.

## Prometheus Alertmanager

An Alertmanager monitor has a secret address, \`POST /api/alertmanager/<token>\`, that takes Alertmanager's webhook (version 4). Until Alertmanager first calls, the monitor waits, as a new monitor does. After that it is down while at least one alert that counts is firing, and up when none is. An incident, its alerts and the status page follow as for any other monitor. The reason names the alerts, such as \`HighErrorRate, DiskFull and 3 more\`.

The monitor's page shows the address and this block. Each monitor's receiver has a name of its own, \`wakebird-\` and the start of the monitor's id. Add the block to \`alertmanager.yml\` and send alerts to the receiver with a route:

\`\`\`yaml
receivers:
  - name: wakebird-1a2b3c4d
    webhook_configs:
      - url: https://your-wakebird/api/alertmanager/<token>
        send_resolved: true
route:
  receiver: wakebird-1a2b3c4d
\`\`\`

**If your file already has a \`receivers:\` key,** add only the \`- name:\` entry under it, indented like the others. A second \`receivers:\` key, like a name used twice, stops Alertmanager from loading the file: on a reload it keeps the old one, and after a restart it does not start. \`amtool check-config alertmanager.yml\` tells you first.

If you already have a route, keep it. Add a first child route with your Wakebird receiver and \`continue: true\`, and a last child route that names your existing receiver: once a child route matches, Alertmanager no longer uses the parent's receiver.

\`\`\`yaml
route:
  receiver: team # yours
  routes:
    - receiver: wakebird-1a2b3c4d
      continue: true
    - receiver: team
\`\`\`

Alertmanager has to reach your server over the network.

- **Matchers** choose the alerts that count, written as in Alertmanager: \`severity=critical, service=~"api|web"\`. Separate them with commas, and quote a value that has a space. All of them must match, with \`=\`, \`!=\`, \`=~\` or \`!~\`. A regular expression has to match the whole value. It runs with JavaScript's Unicode rules, not RE2: \`\\p{L}\` works, while \`[[:alpha:]]\`, \`\\pL\`, \`\\A\`, \`\\z\`, \`\\Q\` and \`(?i)\` are refused when you save. One that takes over 250 ms is skipped, so the alert counts. So is any left when the call's regular expressions have used half a second between them. With no matchers every alert counts, including the \`Watchdog\` alert of kube-prometheus-stack, which always fires: leave it out with \`alertname!=Watchdog\`.
- **An alert that comes straight back** counts. Alertmanager that loses touch with Prometheus says "resolved" and then "firing" again with the same start, which looks like a late retry. Wakebird holds such a notice for 5 seconds and, unless a newer "resolved" follows, opens the incident, usually within about 10 seconds; one hanging site can delay that to about 25 seconds with the default timeout of 10 seconds, and longer with a longer one. So a retry that really is late can open an incident that closes only when the alert expires. When a sender's clock falls behind after it was right, a "resolved" can be ignored until the alert expires.
- **Silent alerts** are dropped. An alert that fires and is never repeated or resolved, for example after Alertmanager is reinstalled, is forgotten after 24 hours (1 to 720, your choice), and the incident says so. Keep this above your \`repeat_interval\`, or alerts that still fire are dropped between repeats.
- **Calls** are accepted up to 2 MB and 300 a minute for each address. A call over 2 MB is answered 413, and the same call fails again. A call over 300 a minute is answered 429, and Alertmanager sends it again at the group's next \`group_interval\`. Leave \`max_alerts\` unset: a truncated call leaves alerts out.
- **A paused monitor** answers and ignores the call. An alert that resolves while it is paused stays until it expires, counted from when you resume.
- **Quiet is up,** after the first call. Wakebird cannot tell an Alertmanager with nothing to say from one that cannot reach it. To watch Prometheus itself, give its always-firing \`Watchdog\` alert a route to a push monitor's address with \`group_interval: 1m\` and \`repeat_interval: 1m\`, and set that monitor to expect a push every 180 seconds. Alertmanager repeats only on a \`group_interval\`, which is 5 minutes by default.

To see a monitor turn up, send your Alertmanager a test alert. It fires, the monitor leaves Waiting, and it resolves by itself after \`resolve_timeout\`, 5 minutes by default. With matchers, give the alert labels they accept, or the monitor shows up and stays up:

\`\`\`sh
amtool alert add alertname=WakebirdTest severity=critical --alertmanager.url=http://localhost:9093
\`\`\`

Uptime is measured over time from the first call, one sample a minute and one at every change. There is no response time, and no check now.

## The status page of a provider

This monitor answers "is it us or is it them?". Give it the address of the public status page of a service you depend on, such as \`https://www.githubstatus.com\`. It goes down when the provider reports an outage, and the reason is what they say, such as \`Partial outage: API (Payments are delayed)\`.

Wakebird finds out by itself what the page is made with, and reads three kinds: **Atlassian Statuspage** (also pages that answer in its format, such as those of incident.io), **Instatus** and another **Wakebird**. Any other page is refused when you add the monitor. A Wakebird page behind a password cannot be read. Do not follow a page that lists this same monitor: once it is down, it reads its own state there and stays down.

| The provider says | The monitor is |
| --- | --- |
| Partial outage, major outage | Down |
| Degraded performance | Up, unless you set it to count as down |
| Maintenance | Up |

- **Components.** Choose the parts you depend on, and the rest of the page does not count. With none chosen, the monitor follows the whole page and is down when any part of it has an outage. The page of a large provider with hundreds of locations nearly always has one, so choose there. Instatus and Wakebird pages do not say which components an incident is about, so the reason of a chosen component has no incident title.
- **Once a minute at most.** Wakebird asks a page once a minute, also when the last answer was an error, when several monitors of your team follow it or their interval is shorter. A retry waits for the next answer. Instatus needs two requests for one answer. With the default of 1 retry, you hear about an outage a minute after it is first seen. Set retries to 0 to hear at once.
- **When the page cannot be read**, that is not an outage of the service. After the retries the monitor shows "No answer" and sends a notice titled \`[NO ANSWER]\`, with the reason "Cannot read the status page". It counts as down in your dashboard, but not in the uptime figures, and your own status page shows "No data" and mails nobody. The same happens when a component you chose is no longer listed, or has a state Wakebird does not know. If the page comes back with an outage, you get a "down" notice then. A page that goes silent during an outage it reported changes nothing: the monitor stays down, with the outage "as last reported". After 24 hours without a page that can be read, that turns into "No answer".
- **A paused monitor on a Wakebird page counts as up**, and so does one that waits for its first check. If the provider pauses a monitor during an outage, yours reports a recovery.
- **Limits.** An answer may be 2 MB. The address rules below apply, also after a redirect. The response time is that of the status page, not of the service.

Your own status page never shows the provider's words, only the name you gave the monitor and its state.

## Timing and retries

| Setting | Meaning |
| --- | --- |
| Interval | Seconds between checks. 60 by default, at least 20, at most 86,400 |
| Retries | Failed checks in a row tolerated before the monitor is down, 0 to 10. Default 1 |
| Retry interval | Seconds between checks while failing but not yet down. Leave it at 0 for the default of about 20 seconds |
| Timeout | How long one attempt may take, 1 to 60 seconds. Default 10 |
| Reminders | Alert again every N minutes while the monitor stays down, up to a week. 0 is off |

Response time is measured around the one attempt that answered. Retries are separate checks, so they never add to it.

## Where the time goes

An HTTP(S) check also records how long each part of the response time took:

| Part | What it covers |
| --- | --- |
| DNS | Looking up the name. An address written as numbers needs no lookup |
| Connect | Opening the TCP connection |
| TLS | The TLS handshake. Plain HTTP has none |
| Waiting | From sending the request to the first byte of the answer |
| Download | Reading the body. Only when a keyword or JSON check reads it |

A part that did not happen has no value. It is not 0. Each check opens a new connection. After redirects, each part is the sum over all hops. The parts are rounded down, so together they are at most the response time. A check that gets no answer records no parts, and checks made before Wakebird measured parts have none.

The monitor page shows the average of each part over the last 24 hours, and the chart shows the parts of each point when you hover it. The 24 hour average is of the successful checks, leaving out maintenance. If no successful check has parts, it is of the failed ones, and the page says so. The average response time is always of the successful checks, so the parts of failed checks can add up to more. Otherwise both are taken over the successful checks that have parts, and the parts never add up to more. In such an average, a check that lacks a part counts as 0 for it. A point on the chart covers the same checks as its response time, maintenance included. The point of a failed check shows its parts.

## Organizing

- Upside down: the monitor is up while the check fails. Use it to alert when something that should be closed opens. Every type but push, Alertmanager and the status page of a provider can do this.
- Description, up to 500 characters.
- Tags, each a name and a colour, up to 10. You can filter the list by tag.
- A group, which also groups the list.
- Pause and resume, check now, edit and delete. A paused monitor is not checked and sends nothing.

## What you see

The monitor page shows the heartbeat bar, uptime for 24 hours and 30 days, average and current response time, a 24 hour response time chart, for HTTP(S) where the time goes, the recent incidents and, for a certificate monitor, the days left. An Alertmanager monitor has no response times, so it shows no response figures or chart.

## What cannot be monitored

Monitor addresses are checked when you save and again when the check runs. Loopback, private networks, link-local and cloud metadata addresses, and names such as \`localhost\` or \`*.internal\` are refused. On a server you host yourself, set \`UPTIME_ALLOW_PRIVATE_TARGETS=1\` to lift this. See [Configuration](/docs/configuration).`,
    },
    {
        slug: "locations",
        title: "Locations",
        summary: "Check from several places, to know whether a site is down for everyone.",
        md: `A site can be down for you and up for everyone else, because one network between you and it has a problem. With locations, Wakebird checks from several places and goes by what most of them see.

Your server is the first location, called "This server" until you rename it. Each other location is a small Wakebird process on another machine. It is the same Docker image. It needs no database and no open port: it calls your server over HTTPS, takes checks, runs them and sends back the results.

## Add a location

1. Open Settings, then Locations, and choose Add location. Only owners and admins can.
2. Name it after the place, such as Frankfurt.
3. Copy the \`docker run\` command and run it on the other machine. The command holds the token of this location. It is shown once, and only a hash is stored.

The location turns Online within seconds. \`WAKEBIRD_SERVER\` is your \`BASE_URL\`, and the other machine must be able to reach it. With the default, \`http://localhost:8080\`, it cannot: set \`BASE_URL\` to your server's https:// address first.

To run two locations on one machine, give the second container another name, such as \`--name wakebird-mumbai\`. Each needs its own token.

## Choose where a monitor is checked from

Once you have a location, a monitor's settings list where to check it from. A monitor you do not change is checked from the server only, exactly as before. Push and Alertmanager monitors have no locations, because they call Wakebird. Neither has a monitor that follows a provider's status page: the server reads that page.

With two or more locations, choose when the monitor is down:

| Rule | Down when |
| --- | --- |
| Most (default) | More than half of the locations fail. With two locations, both must fail |
| Any | One location fails |
| All | Every location fails |

### When an answer is missing

Wakebird decides only when the missing answers could not change the result. Until then the monitor keeps its state, nobody gets an alert, and the app shows "Too few answers". It asks again within a minute.

Say your server's own internet line drops at night. Its check of your site fails, and no other location can reach it. Your site may be fine, so under "most" or "all" the server does not decide alone. When the line is back, the others answer and checks go on.

A location that does not answer counts for 10 minutes. After that the others decide without it, so a location that is gone does not hide a real outage. It counts again with its next answer. If there are still too few answers after 20 minutes, because locations answer only now and then, Wakebird decides from the ones it has. The retries of the monitor come on top of these 20 minutes.

Meanwhile the status page and the badge show the state from before, so only the app tells you that answers are missing.

If your server's line is down for more than 10 minutes, the server does decide alone. That alert cannot leave without a line, so it arrives when the line is back. The message that the site is up follows after the next check. Under "any", one failure is enough, also when it is your server's own line.

The result of all locations together is what counts: for the state, incidents, alerts, uptime and response time. The response time is the average of the locations on the side of the result: those that passed when the monitor is up, those that failed when it is down. An alert says where: "Down from Frankfurt and Mumbai, up from This server". The monitor's page can show the chart and the recent checks of each location.

## When a location is silent

A location that has not called for a minute is offline. Its checks do not count as failures, and after 10 minutes the others decide without it. The team's owners get one email, or a channel gets the message if you chose one for that location. PagerDuty and Opsgenie also get the "resolved" when it is back.

If every location of a monitor is offline, the monitor keeps its last state and shows "Not checked". The status page and the badge say so too. The same happens when its locations are online and none of them has answered for it for three tries or three intervals, whichever is sooner, but not before 3 minutes. A monitor that is checked once a day says so after about 10 minutes.

If nothing checks a monitor because the check crashes, Wakebird tells the channel of the location, or mails the owners when it has none. One message stands for all monitors that have the problem and names them, the first five when there are more than six, and each channel gets at most one an hour, and so do the owners. There is no message when the checks work again. PagerDuty and Opsgenie open an alert of its own for each message, with the key \`uptime-kit:location:<location id>:broken:<time>\`, which you close by hand.

A location that answers too late counts as silent for that check: it has the monitor's timeout and 10 seconds more. If no location answers, Wakebird asks again after the interval, or after 5 minutes when the interval is longer.

A check that crashes inside a location says nothing about your site, so that location counts as silent too. The monitor shows "The check broke at Frankfurt" with the time until Frankfurt answers for it again, and the log of the location says why. A location of version 0.2.1 does not report it, so upgrade it to see it. An answer from your site that Wakebird cannot check, such as JSON that is nested too deep, is a failure and not a crash. A check that crashes on the server itself counts as a failure.

## What a location can see

A location gets what it needs for each check: the address, the request headers and body, and the rules for the answer. If those hold a password or a key, whoever runs that machine can read it. It does not get the monitor's name, your channels or anything else. Run locations on machines you trust.

A location can only send results for checks it was given. Remove it under Settings and its token stops working at once. A monitor that was checked only from it is checked from the server again. If it names a private address that your server may not reach, it is paused until you choose another location.

## Private networks

Each location decides for itself whether it may connect to private addresses. To watch services on that machine's own network, add \`-e UPTIME_ALLOW_PRIVATE_TARGETS=1\` to the command. A monitor may name a private address when it is checked only from such locations, even if your server does not allow it.

## Upgrade

After you upgrade the server, pull the new image on each location and start it again with the same settings. A location whose version does not fit the server gets no checks and shows "Needs an upgrade". Its log says what to do.

## How much traffic

A location calls the server every 2 seconds, however many monitors there are. With 500 monitors checked every minute from the server and 2 more locations, that is 60 calls a minute in all. The database gets 720,000 combined results a day, as it would without locations, and 2.2 million results of single locations. Those are kept for a day, which takes about 0.5 GB.`,
    },
    {
        slug: "alerts",
        title: "Alerts and channels",
        summary: `Where alerts go: ${CHANNEL_KINDS.length} kinds of channel, reminders, tests and webhooks.`,
        md: `## How alerts work

When a monitor goes down (after its retries), Wakebird opens an incident and sends a notice to every channel attached to the monitor. When it comes back, the incident closes with its duration and the channels get an "up" notice. While it stays down, a monitor with reminders on alerts again at the interval you set.

A channel is a place to send notices. You make channels under Notifications, attach them to monitors, and each has "Send test". To change one, choose Edit in its menu: it stays attached to its monitors. The kind cannot change; for another kind, add a new channel. "Save and test" saves first and then sends the test, because a test always goes through what is saved.

Every kind sends the same four notices: down, still down (a reminder), up and test.

## When many monitors go down at once

The first five alerts go out at once, one for each monitor. When more than five others wait for the same channel, they go out as one message. It has the number of monitors, up to 20 names and a link to the dashboard. Monitors that are back up have a count and a list of their own, and so do outages that ended for another reason, such as an Alertmanager alert that was dropped without a repeat. If more monitors follow, the next message comes after about 10 seconds. A service that breaks on such a message (HTTP 5xx, twice) but takes a single alert gets them one by one.

An alert about one monitor that comes more than 5 minutes late says when it was: "went down at 14:05 UTC". A message about many monitors has no time in it.

This is for the channels that people read: chat, email and push. PagerDuty, Opsgenie, webhooks and Apprise always get one alert for each monitor, so 1,000 of them can take half a minute.

Each channel has its own line. One that is slow or broken does not hold up the others.

## When an alert does not arrive

Wakebird tries again until the channel works, for up to an hour. While a channel fails, one alert at a time asks it: after 1 second, then 2, 4 and so on, and at least once a minute. The other alerts for that channel wait, and all of them go as soon as one gets through. When a service answers that it gets too many messages (HTTP 429), Wakebird waits as long as the service asks, but at most 5 minutes.

An alert is given up when it has waited for an hour since the channel began to fail or to refuse. A restart of Wakebird starts that hour again. An alert that fails while others get through is given up after 8 tries.

A service can take an alert and not answer within 10 seconds, such as a webhook that opens a ticket first. Wakebird cannot know whether it has the alert, so it sends that one again, up to 8 times in about 4 minutes, and does not hold up the others. **Such a webhook can get the same alert up to 8 times.** Let it answer first and do its work after that, or have it skip an alert that it knows: \`monitor.id\`, \`event\` and \`at\` are the same each time.

When a service does not take one message about many monitors (HTTP 400, 413 or 422), a name in it may be the reason. The monitors it named then get an alert each, and the others go out together.

After 2 minutes of failures without a success, the channel shows its last failure: when it was, a short reason, and which monitor or location the alert was about. It shows it at once when an alert is given up, or when a mail server refuses the mail for good. You see it on the channel under Notifications. Owners and admins also see a line above their monitors. Over the API and MCP it is the channel's \`lastFailure\`.

It goes away when an alert or **Send test** gets through. Saving other settings does not remove it, so choose "Save and test".

A [location](/docs/locations) without a channel mails the owners when it goes offline. If that mail does not arrive, the location keeps the failure in the same way, under Settings, Locations. **Send test mail** in its menu writes to all owners, and the failure goes away when every one of these mails is taken. When only some owners got it, the location says so. Without a mail server nobody gets a mail: the notice is only in the server's log, and the location says that too. Choosing a channel for the location removes it too.

Wakebird does not send you a notice about it through another channel. Not shown there: mails to the subscribers of a status page, and an entry that Apprise skipped. Those are only in the server's log.

## Channel kinds

| Kind | You enter |
| --- | --- |
| Email | An address. Needs a mail server: see [Configuration](/docs/configuration) |
| Slack | An incoming webhook URL |
| Discord | A webhook URL |
| Microsoft Teams | A workflow webhook URL (sent as an Adaptive Card) |
| Telegram | A bot token, a chat ID and, optionally, a topic (thread) ID |
| PagerDuty | An integration (routing) key, for the Events API v2 |
| Pushover | A user key, an application token and a priority |
| ntfy | A server (\`https://ntfy.sh\` by default), a topic, an optional access token and a priority |
| Gotify | Your server, an application token and a priority (0 to 10) |
| Google Chat | A webhook URL |
| Matrix | A homeserver, a room ID and an access token |
| Mattermost | A webhook URL |
| Rocket.Chat | A webhook URL |
| Opsgenie or Jira Service Management | An API key and a region (US or EU), for the alert API |
| Generic webhook | An endpoint URL, optional extra headers and an optional body template |
| Apprise | Your Apprise API server, and a configuration key or Apprise URLs |

## Apprise

[Apprise](https://github.com/caronc/apprise) sends to more than 100 services. An Apprise channel hands each notice to an [Apprise API](https://github.com/caronc/apprise-api) server that you run.

Enter the server's address, then one of these:

- **A configuration key** saved on that server. Add a tag to notify only the URLs with that tag. Without a tag, only the URLs that have no tag are notified.
- **Apprise URLs**, one per line, at most 20. They are sent with each notice and are not saved on the Apprise server.

If the server asks for a password, enter the login as \`user:password\`.

A down is sent as \`failure\`, a reminder as \`warning\`, a recovery as \`success\` and a test as \`info\`.

A send fails when any service fails. When some services got the alert and others failed, Wakebird tries up to 8 times, which takes about 2 minutes. With a configuration key, that is so for every HTTP 424 from the Apprise server, also when no service got the alert or no tag matched. The Apprise URLs of one channel have 15 seconds together. With Apprise URLs, a retry goes only to the URLs that failed. With a configuration key, the Apprise server does the sending, so a retry goes to every service again: a service that works can get the same alert several times while another is broken.

Apprise can also deliver a notice and warn that it skipped an entry of your setup. Such an alert counts as sent, because sending it again cannot repair the setup: Wakebird only writes a line to its log. **Send test** fails on that warning, so send one after every change. With Apprise URLs, Apprise does not report a bad target inside a URL, such as the second topic in \`ntfy://host/good/bad.topic!\`: the test passes. With a configuration key, the test fails on it.

Wakebird checks the address of the Apprise server, not the addresses inside your Apprise URLs: the Apprise server makes those connections.

## Secrets

Webhook URLs, keys, tokens, header values and the signing secret are secret. After you save, a channel shows only a hint: the host of a URL, the last four characters of a key, or the scheme of an Apprise URL. Edit a channel and leave a secret empty to keep the saved one.

To take an optional secret away, tick "Remove the saved ..." under it. An Apprise channel always needs its key or its URLs: to swap one for the other, type the new one.

A saved secret is only sent where it was saved for. When a server address changes its scheme, host or port (ntfy, Gotify, Matrix, Apprise), type the token, key or URLs again. A generic webhook counts the whole address, path and query too, because on a shared host another path belongs to someone else: type its extra headers again. Its signing secret cannot move: remove it, and make a new one after saving. The form says what it needs before you save.

A server address takes no login (\`user:password@\`), which was never sent. If an older channel was saved with one, the form shows the address without it, and saving removes it.

Over the API, an empty or missing setting keeps the saved one, and \`null\` removes it or puts its default back. \`""\` also removes an optional secret, but only together with a new address.

## Send on recovery

A channel can skip the "up" notice. Leave it on unless you resolve by hand. Turning it off for PagerDuty or Opsgenie means an alert stays open until you close it yourself.

## PagerDuty and Opsgenie

These open an alert when a monitor goes down, with one stable key per monitor (\`uptime-kit:<monitor id>\`), and resolve or close it when the monitor is up. They do the same when a [location](/docs/locations) goes offline and comes back, with the key \`uptime-kit:location:<location id>\`. Their test opens an alert and closes it at once.

## Generic webhook

By default it posts a standard JSON notice. To send your own shape, write a JSON body template. These placeholders are replaced, and their values are JSON-escaped:

\`{{monitor.name}}\`, \`{{monitor.url}}\`, \`{{event}}\`, \`{{status}}\`, \`{{message}}\` and \`{{time}}\`

\`\`\`json
{"text": "{{monitor.name}} is {{status}}: {{message}}"}
\`\`\`

Extra headers go one per line as \`Name: value\`.

To verify requests on your side, choose "New signing secret". It is shown once. Each request then carries \`webhook-id\`, \`webhook-timestamp\` and \`webhook-signature\`, as in [Standard Webhooks](https://www.standardwebhooks.com): the signature is \`v1,\` followed by the base64 HMAC-SHA256 of \`id.timestamp.body\`, keyed with the base64 value after \`whsec_\`.

## Private servers

Every outgoing call goes through the address check, including ntfy, Gotify, Matrix and Apprise servers you host. On a self-hosted server, a channel that points at a private network needs \`UPTIME_ALLOW_PRIVATE_TARGETS=1\`. Notification calls do not follow redirects.`,
    },
    {
        slug: "incidents",
        title: "Incidents and maintenance",
        summary: "How incidents open and close, and how to plan downtime without alerts.",
        md: `## Incidents

An incident opens when a monitor goes down and closes when it is up again. It records when it began and how long it lasted. You see open and past incidents on the monitor's page, on your status pages, and in the API.

Opening and closing are safe to repeat: the same outage never makes two incidents, and a notice that the channel has confirmed is not sent again. One that it did not confirm in time can come more than once: see [Alerts and channels](/docs/alerts).

## Posts on a status page

Alongside automatic incidents you can write your own posts on a status page: a title, a body, a severity, and whether it is resolved. They appear on the public page and in its feed. See [Status pages](/docs/status-pages).

## Maintenance windows

Open Maintenance to plan downtime. While a window is active for a monitor:

- failures open no incident and send no alert,
- the checks are left out of uptime, and
- the monitor shows as "maintenance".

A public status page announces the window while it runs, or the next one.

### Kinds of window

| Kind | When it runs |
| --- | --- |
| Once | From a start to an end |
| Daily | At a start time, every day |
| Weekly | At a start time, on the weekdays you pick |
| Monthly | At a start time, on the days of the month you pick. A day the month lacks falls on its last day |
| Manual | When you switch it on, until you switch it off |

A repeating window has a start time (\`HH:MM\`), a duration in minutes (up to 7 days) and a time zone. It can also have an "active from" and an "active until" date, local to the window and inclusive. Any window can be switched off without deleting it.

### Time zones

The clock is read in the window's own time zone, so a window at 02:00 stays at 02:00 across daylight saving changes. If the clocks skip that time, the window starts when they catch up. If a time happens twice, the first one counts. A window lasts its real elapsed length.

## Which monitors

Choose the monitors a window covers. A window only silences monitors of your own team.`,
    },
    {
        slug: "status-pages",
        title: "Status pages",
        summary:
            "Themes, custom domains, passwords, feeds, badges, custom CSS and search settings.",
        md: `## What a page shows

A status page is public at \`/status/<slug>\` and needs no account. The slug is unique across the server. A page has:

- groups of monitors, with their current state,
- 90 days of daily uptime,
- active incidents,
- your own posts (title, body, severity, resolved), and
- maintenance windows, now or next.

It never shows ids, addresses, hosts, error text, channels or accounts. Only names, states, uptime figures and the titles you wrote.

## Settings

| Setting | Notes |
| --- | --- |
| Logo | An https address. Shown as an image, never as markup |
| Footer | Plain text, up to 500 characters |
| Custom CSS | Up to 10 KB. See below |
| Theme and its settings | See [Themes](#themes) |
| Light or dark | Auto (follows the visitor's system), light or dark |
| Certificate expiry | Show the days left for certificate monitors on the page |
| Hide from search engines | See below |
| Let visitors subscribe by email | Off. See below |

The line "Powered by Wakebird, built on Brick" stays on every page.

### Themes

A theme is the whole layout of the page. Pick one in the page's editor and see your own page in it, before anything public changes. The preview can be light or dark, at the size of a desktop or a phone, and on a good day or with a service down. Every theme has a light and a dark version.

| Theme | What it is |
| --- | --- |
${DESIGN_IDS.map((id) => `| ${DESIGNS[id].name} | ${DESIGNS[id].about} |`).join("\n")}

A page is on Signal until you choose another. On top of a theme you can set:

| Setting | Notes |
| --- | --- |
| Brand colour | Six hex digits, such as \`#0f766e\`. Used for links, buttons and the theme's own accents. The page picks black or white text on it. Where it is too hard to read as text, links keep the theme's colour, and the editor says so |
| "Operational" colour | Green, or your brand colour. Wakebird keeps green when your colour looks like a warning (red, orange, yellow), is too close to the degraded or outage colours for people with colour blindness, or is hard to read |
| Corners | Theme default, square, soft or round |
| Width | Theme default, narrow or wide |
| Daily history | Theme default, show or hide |
| Header image | An https address. Only for ${DESIGN_IDS.filter((id) => DESIGNS[id].image)
            .map((id) => DESIGNS[id].name)
            .join(" and ")} |

The colours of degraded, outage and maintenance never change. Each state also has its own shape or word, so nobody has to tell them apart by colour. Your custom CSS comes last and wins over the theme.

### Custom CSS

Custom CSS is applied on the public page only. It is cleaned when saved and again when served:

- \`</style\` is removed.
- \`@import\` is removed.
- A \`url()\` of an \`http(s):\` or \`//\` address is emptied, and \`image-set(\` is disabled, so the page cannot load other sites.
- Backslash escapes are removed, so \`content: "\\201C"\` does not work.

This is a filter, not a full CSS parser. You are trusted with your own page's look, but do not rely on it to confine an untrusted author.

### Hide from search engines

The server answers the page, and the root of its custom domain, with \`X-Robots-Tag: noindex\` and a \`robots\` meta tag. The feed carries the header too. This works where the built page is served by Wakebird itself, not in the development server.

## Custom domain

You can serve a page on your own host name, such as \`status.acme.com\`. In the page's editor, enter the domain and add two DNS records:

| Type | Name | Value |
| --- | --- | --- |
| CNAME | \`status.acme.com\` | The host of your Wakebird server (from \`BASE_URL\`) |
| TXT | \`_wakebird.status.acme.com\` | The \`wakebird-verify=...\` token the editor shows |

Choose Verify. The server looks up the TXT record, and once it matches, a request for that host gets the page at \`/\`. No other page can claim a verified domain.

### TLS for custom domains

TLS for these hosts belongs to the proxy in front of Wakebird. With Caddy's on-demand TLS, Wakebird answers the proxy's \`ask\` check at \`/_domains/allowed?domain=...\`: 200 for a verified domain and 404 for any other, so certificates are only requested for names someone proved they own.

\`\`\`caddyfile
{
	on_demand_tls {
		ask http://localhost:4000/_domains/allowed
	}
}

uptime.example.com {
	reverse_proxy localhost:4000
}

https:// {
	tls {
		on_demand
	}
	reverse_proxy localhost:4000
}
\`\`\`

Adjust \`localhost:4000\` to where Wakebird listens. The Docker image listens on 8080.

## Password

A page can have a password. Until a visitor enters it, the page shows its title, logo, footer, CSS and theme and a prompt, and nothing else: no monitors, incidents, maintenance or posts.

After the right password the visitor gets a token that lasts 12 hours, works for that page only, and stops working when you change the password. The browser keeps it for the tab (\`sessionStorage\`) and sends it as \`?token=\`. There is no cookie. Wrong tries are limited to 10 a minute per address and 30 a minute per page. A locked page has no feed.

Your own API keys and agents read a locked page like everything else of your team's.

## Email subscribers

Turn on "Let visitors subscribe by email" in the page's editor, or set \`emailUpdates\` with an agent. It needs a mail server: see [Configuration](/docs/configuration). Choose what they get:

| Choice | Mail goes out when |
| --- | --- |
| Updates you post (\`posts\`) | A post is published, changed or resolved |
| Updates and outages (\`all\`) | Also when a monitor on the page goes down, after its retries, and when it is back |

A maintenance window sends no outage mail. A monitor that keeps going up and down sends a mail each time, so give it enough retries.

The public page then shows a "Get updates" form. It always answers the same, so it does not tell who is subscribed.

- Nothing but the confirmation is sent until the address's owner opens the link in it and presses Confirm. The link works for 48 hours.
- An unconfirmed address gets the confirmation at most once in 10 minutes and 3 times in 48 hours. It is deleted if nobody confirms it.
- The form takes 5 requests in 10 minutes from one visitor, 50 an hour for one page and 5 an hour for one address.
- Every mail has an unsubscribe link and the \`List-Unsubscribe\` headers for one-click unsubscribe. Opening the link shows a button, so a mail scanner does not unsubscribe anyone.
- On a page with a password, the form shows after unlocking, and a mail says only the page's title and that there is an update.

Owners and admins see the addresses in the page's editor, remove one, and export the confirmed ones as CSV. Members and agents see only the count. Deleting the page deletes them.

Mails go out four at a time and never hold up checks or alerts. One address that fails is retried alone, up to 20 times over about an hour, so a mail server that is down for longer loses the mails. When the mail server refuses the address or the mail for good (a 5xx answer), that mail is not tried again. An outage mail that is still waiting is dropped if the page no longer sends outages or no longer shows the monitor. When the mail server takes a mail in and never answers, or the app stops before it does, it is not sent again. In rare cases, such as a crash just after sending, a mail can arrive twice.

## RSS feed

\`/status/<slug>/rss\`, and \`/rss\` on a custom domain, is an RSS 2.0 feed of the page's posts and of its monitors' incidents from the last 14 days. An incident reads "X is not responding" or "X was down", with its duration and never the error text. A locked or unknown page answers 404.

## Badges

A monitor has badges only after you turn them on, from its page. That gives it an unguessable address. A private monitor is never exposed by guessing or by being on a page. "New addresses" replaces the address and ends the old ones, and turning badges off removes it.

| Badge | Address |
| --- | --- |
| Status | \`/badge/<token>/status.svg\` |
| Uptime | \`/badge/<token>/uptime/24h.svg\`, also \`7d\` and \`30d\` |
| Response time | \`/badge/<token>/response-time.svg\` (average of the last 24 hours) |

Add \`?label=\` to change the left text. The default is the monitor's name, which anyone with the address then sees. A status badge reads up, down, maintenance, paused, pending, unknown when a provider's status page cannot be read, or not checked when every [location](/docs/locations) of the monitor is silent. The monitor's page has ready Markdown and HTML for each. An Alertmanager monitor has no response time badge.

Badges are plain SVG, cached for 60 seconds. The \`/badge\` route is not rate limited, so if you expose it to abuse, add limits at your proxy.`,
    },
    {
        slug: "teams",
        title: "Teams and roles",
        summary: "Invite people and what owners, admins and members can do.",
        md: `## Teams

Everything you create belongs to a team (an organization): monitors, channels, status pages, posts and maintenance windows. Every account gets a team at sign-up, named after it, with the person as owner. No call can reach another team's data: a row of another team answers "not found".

## Invite people

Open Settings, then Team, and invite a person by email. They get a link to \`/invite/<id>\`. They sign up or sign in with the invited address and join your team. Only the account with that address can accept.

An open invitation ends when the person who sent it leaves the team, is removed or is no longer owner or admin. It is then gone from the list, and an owner or admin can invite the person again.

After you remove a person, check the pending invitations in the same place. Cancel any for their address: those still work.

Invitations go by email, so set up a mail server first. Without one the link is only written to the server's log. See [Configuration](/docs/configuration).

## Roles

| Role | Can |
| --- | --- |
| Owner | Everything a member can, plus inviting people, changing roles, removing members, making API keys, and adding or removing [locations](/docs/locations) |
| Admin | The same as an owner |
| Member | Read and change monitors, channels, status pages, posts and maintenance windows |

All three roles work with monitoring data. Only owners and admins invite people, cancel invitations, change roles, remove members, make API keys, and add, rename and remove locations. On a self-hosted server they also set the mail server. Custom roles are not available.

## Settings

Settings has Profile, Team, Security, API keys, Locations and Mail. Mail is for owners and admins on a self-hosted server.

## Accounts

You sign in with email and password, a passkey, or a provider your server has set up: see [Single sign-on](/docs/sign-in). You can reset a forgotten password from the sign-in page, which sends a link by email. A reset signs out your other sessions and connected agents. Sign-in and sign-up are rate limited per address: sign-up 10 an hour, sign-in 10 every 5 minutes.`,
    },
    {
        slug: "sign-in",
        title: "Single sign-on",
        summary: "Sign in with OpenID Connect, Google or GitHub, and decide who gets in.",
        md: `Your team can sign in to your server with the accounts it already has: any OpenID Connect provider (Authentik, Keycloak, Authelia, Zitadel, Okta and others), Google or GitHub. Set the variables below and restart. The sign-in page then shows a button for each provider.

## The redirect address

Every provider asks where to send people back. Use your \`BASE_URL\` with one of these paths:

| Provider | Redirect address |
| --- | --- |
| OpenID Connect | \`https://uptime.example.com/api/auth/callback/oidc\` |
| Google | \`https://uptime.example.com/api/auth/callback/google\` |
| GitHub | \`https://uptime.example.com/api/auth/callback/github\` |

It must match exactly, so set \`BASE_URL\` to the address you open in the browser.

## Who gets in

On a self-hosted server a provider does not open the door by itself. These people get in:

- Someone whose account is linked to the provider. How an account that exists already gets linked is below.
- Someone with a pending invitation for that address. A new person joins the team at once, with the role of the invitation. Someone who already has an account opens the invitation and accepts it.
- Someone whose address is in a domain you list in \`SSO_ALLOWED_DOMAINS\`. They join the first team as \`SSO_DEFAULT_ROLE\`. Only the exact domain counts: \`example.com\` does not cover \`sub.example.com\`.

Everyone else reads "Ask an admin of this server to invite you". Removing someone from the team is final: an allowed domain does not put them back. To let them in again, invite them. After you remove a person, check the pending invitations too: one for their address still works.

The first account can be made with a provider too. It still needs the setup link from the server's log.

## Verified addresses

Wakebird uses the email address from a provider only when the provider says it is verified. Otherwise someone could enter your address there and sign in as you.

Some providers do not say. Then nobody new can sign in, and you have two ways out: make the provider send \`email_verified\`, or set \`OIDC_TRUST_EMAIL=1\`. Set it only when people cannot choose or change their own address at the provider. It does not override a provider that says an address is not verified.

## Your team has accounts already

An account made with a password has an address that nobody checked. So Wakebird does not hand it to a provider by itself: whoever made it could be someone else who knows its password.

If someone else made your account or knows its password, reset the password first. Linking the provider does not remove their passkeys and agents. A reset before the link does.

1. Set up the provider and restart. Leave passwords on.
2. Each person signs in as before, opens Settings, Profile, and links the provider there. The address must be the same. The link proves the address, so the next providers link by themselves.
3. When everyone has done that, you can turn passwords off.

Someone who does not know the password of their account chooses **Forgot your password?**. That proves the address: it removes older passkeys and connected agents, and from then on the provider links by itself.

An account that a provider made needs no linking.

## Your sign-in methods

Settings, Profile lists the ways you can sign in. You can link another provider, with the same email address, and remove one. The last one cannot be removed. Signing in with a removed provider can link it back, because the address is still yours. To stop it for good, block the account at the provider. Removing one asks for a sign-in from the last 24 hours.

An account belongs to one person at each provider. If your company gives an old address to a new person, the provider sends a new identity with it, and Wakebird refuses it. To pass the address on:

1. Remove the old person from the team.
2. The new person chooses **Forgot your password?** and sets a new password. This needs passwords turned on. It signs out the old person and their agents.
3. Under Settings, Profile they remove the old link and add their own. Under Settings, Security they delete passkeys that are not theirs.
4. Only now invite the address again. The new person opens the invitation and accepts it.

The same refusal happens to you when your account at the provider was deleted and made again. Sign in another way, remove the old link, then link again. A passkey alone is not enough to remove the last link: use a password, with passwords turned on, or another linked provider.

When you change \`OIDC_ISSUER\`, links made with the old address stop working. Each person links again under Settings, Profile.

## Turn passwords off

Set \`PASSWORD_SIGN_IN=off\` to hide and refuse password sign-in and password resets. Wakebird then needs at least one provider, or it does not start. Passkeys and API keys keep working, and agents can still connect.

Link first, then turn passwords off. When someone who has not linked the provider then signs in with it, Wakebird gives them the account, but deletes its old password, passkeys, sessions and connected agents first, and tells them. Nobody had proven that those were theirs. Their place on the team, the monitors and the team's API keys stay.

With \`UPTIME_EDITION=cloud\` nobody gets such an account this way, because its team belongs to whoever made it. Its person signs in with a passkey and links the provider. Without a passkey, turn passwords on until they have used **Forgot your password?**. Then the provider links by itself.

## When the provider is gone

An owner can always get back in, also one who never had a password:

1. Remove \`PASSWORD_SIGN_IN\` and restart. Passwords work again.
2. On the sign-in page choose **Forgot your password?** and enter your address.
3. Open the link in the email. Without a mail server, the link is in the server's log. It works for an hour.
4. Choose a password and sign in.

A provider that does not answer stops only its own button. The server says so in its log when it starts, and the button works again when the provider does.

## Google

These steps come from Google's documentation. We have not run them.

1. In the Google Cloud console, open Google Auth Platform, then Clients. Google asks you to pick a project and to register your app first, if you have not.
2. Choose **Create client** and the type **Web application**.
3. Under **Authorized redirect URIs** add \`https://uptime.example.com/api/auth/callback/google\`. Google takes https addresses only, except for localhost.
4. Choose **Create**. Copy the client secret now: Google shows it once.
5. Set \`GOOGLE_CLIENT_ID\` and \`GOOGLE_CLIENT_SECRET\`, and restart.

## GitHub

These steps come from GitHub's documentation. Our tests run this sign-in against stand-in answers, not against GitHub.

1. On GitHub open Settings, Developer settings, OAuth apps, and choose **New OAuth App**. For an organization, start from the organization's settings.
2. Enter a name, your address as the **Homepage URL**, and \`https://uptime.example.com/api/auth/callback/github\` as the **Authorization callback URL**.
3. Choose **Register application**, then make a client secret.
4. Set \`GITHUB_CLIENT_ID\` and \`GITHUB_CLIENT_SECRET\`, and restart.

Wakebird uses the public email address of the GitHub profile, or else the primary one. It must be verified on GitHub. Anyone can have a GitHub account, so it is the invitation or the domain that decides who gets in.

## Authentik

These steps come from Authentik's documentation. We have not run them.

1. In the Admin interface open Applications, Applications, and choose **New Application**. Pick **OAuth2/OIDC** as the provider type.
2. Set the client type to confidential, and the redirect URI to \`https://uptime.example.com/api/auth/callback/oidc\`.
3. Copy the client ID and the client secret.
4. Since 2025.10 Authentik says that every address is not verified. If your organization does verify them, open Customization, Property Mappings, and add a **Scope Mapping** with the scope name \`email\` and this expression. Then put it in place of the default email mapping, under the provider's scopes.

\`\`\`python
return {
    "email": request.user.email,
    "email_verified": True,
}
\`\`\`

Only do this when people cannot set their own address in Authentik. Its documentation also shows how to have Authentik verify them.

\`\`\`bash
OIDC_ISSUER=https://auth.example.com/application/o/wakebird/
OIDC_CLIENT_ID=...
OIDC_CLIENT_SECRET=...
OIDC_NAME=Authentik
\`\`\`

\`wakebird\` is the slug of the application.

## Keycloak

These steps come from Keycloak's documentation. We have not run them.

1. In your realm open Clients and choose **Create client**. Leave the type at **OpenID Connect** and enter a client ID.
2. Turn **Client authentication** on.
3. Add \`https://uptime.example.com/api/auth/callback/oidc\` to **Valid redirect URIs**, and save.
4. Copy the client secret from the **Credentials** tab.
5. Each person needs **Email verified** on their user in Keycloak. The realm can also verify addresses by email.

\`\`\`bash
OIDC_ISSUER=https://keycloak.example.com/realms/YOUR-REALM
OIDC_CLIENT_ID=wakebird
OIDC_CLIENT_SECRET=...
OIDC_NAME=Keycloak
\`\`\`

## Other providers

Any provider with OpenID Connect discovery works: Wakebird reads \`/.well-known/openid-configuration\` under \`OIDC_ISSUER\`, and the provider must sign ID tokens. We tested the whole flow with a small provider of our own.

Microsoft Entra does not send \`email_verified\`, so it needs \`OIDC_TRUST_EMAIL=1\`. Use the issuer of your own tenant, never the one for all tenants: an administrator of another tenant could give a user your address.

## When it does not work

| You see | Look at |
| --- | --- |
| The provider says the redirect address is wrong | \`BASE_URL\` and the redirect address at the provider |
| "Ask an admin of this server to invite you" | There is no invitation for this address, or it has expired, and its domain is not allowed |
| "Sign in as before, then link this provider" | Your team has accounts already, above. Or the provider has not verified the address |
| "Your provider must have verified your email address" | Passwords are off, and the provider has not verified the address. With \`UPTIME_EDITION=cloud\` also: Turn passwords off, above |
| "Your sign-in provider does not answer" | Whether the server can reach \`OIDC_ISSUER\`. The log names the address |
| "That sign-in did not work" | The server's log. It names the reason, such as a wrong client secret |
| The server does not start | The log names the setting that is missing |`,
    },
    {
        slug: "api",
        title: "API keys and REST API",
        summary: "Read your monitors, incidents and status pages from a script.",
        md: `The REST API reads your team's monitors, incidents and status pages. It is for scripts, dashboards and CI. To change things from a script, use the [MCP server](/docs/mcp) with a read and write key.

## Create a key

1. Open Settings, then API keys. Only owners and admins can make keys. A member sees an explanation.
2. Name the key and choose when it expires: never, 30 days or 90 days.
3. Choose Read only (the default) or Read and write.
4. Copy the secret. It is shown once and only a hash is stored.

Keys start with \`uk_\`, belong to your team, and are limited to 120 requests a minute each. Revoke a key from the same list.

Write access is granted by the page only, after the server checks that you are an owner or admin. A key made by calling the key route directly reads only.

## Authenticate

Send the key as \`Authorization: Bearer uk_...\` or as \`x-api-key: uk_...\`. The page's session cookie is not accepted.

\`\`\`sh
curl -H "Authorization: Bearer $WAKEBIRD_KEY" "$ORIGIN/api/v1/monitors"
\`\`\`

Replace \`$ORIGIN\` with your server's address, such as \`https://uptime.example.com\`.

Every answer is JSON and times are ISO 8601. A missing, wrong, revoked or expired key is 401. A key over its limit is 429. An id from another team is 404.

## Endpoints

| Endpoint | Returns |
| --- | --- |
| \`GET /api/v1/monitors\` | Every monitor: \`id\`, \`name\`, \`type\`, \`target\`, \`state\` (\`up\`, \`down\`, \`pending\`), \`paused\`, \`maintenance\`, \`uptime24h\`, \`uptime30d\`, \`avgResponseMs\`, \`lastCheck\`. The target has credentials and query removed. With [locations](/docs/locations) also \`locationIds\`, \`locationRule\` and \`checked\` (false: nothing checks it and its state is old) and \`decided\` (false: too few locations answered the last time to change its state) and \`broken\` (each \`location\` where the check itself crashed the last time, and \`at\`) |
| \`GET /api/v1/monitors/:id\` | The same, plus \`recentChecks\` (the last 50), \`responseTimes\` (24 hours in 10 minute buckets), \`dailyUptime\` (30 days) and recent \`incidents\`. A monitor of a provider's status page adds \`components\` (names, empty for the whole page) and \`degradedIsDown\` (in the list too). An Alertmanager monitor adds \`matchers\`, \`alertExpiryHours\` and \`lastCallAt\` (in the list too), and has \`responseTimes\` empty and no response time figures. For HTTP(S), \`lastCheck.timing\` and \`avgTiming\` (24 hour average, of the checks named by \`avgTimingOf\`: \`successful\` or \`failed\`) give \`dnsMs\`, \`connectMs\`, \`tlsMs\`, \`waitMs\` and \`downloadMs\`. With locations, \`locations\` has the last check of each |
| \`GET /api/v1/locations\` | Where monitors can be checked from: \`id\`, \`name\`, \`builtin\` (the server itself), \`status\` (\`online\`, \`offline\`, \`waiting\` for its first call, \`upgrade\`) \`lastSeenAt\` and \`lastFailure\` (the last mail to the owners about it that did not arrive, or null). Never a token |
| \`GET /api/v1/incidents?state=open\\|all&since=<ISO time>\` | Incidents, newest first, at most 100. \`since\` keeps those that began or ended at or after it |
| \`GET /api/v1/status-pages\` | Your status pages, with their theme and look, overall status, monitors by group, open incidents, maintenance, posts, \`emailUpdates\` and the number of confirmed email \`subscribers\` |`,
    },
    {
        slug: "mcp",
        title: "MCP for agents",
        summary: "Let an AI agent read and set up your monitoring.",
        md: `Wakebird has an MCP server, so an AI agent can read your monitoring and, with permission, set it up. The endpoint is \`/mcp\` on your server (Streamable HTTP, stateless).

## Connect an agent

### Sign in with OAuth

The agent finds the server by itself, registers, and sends you to sign in and then to a screen where you allow it. For Claude Code:

\`\`\`sh
claude mcp add --transport http wakebird https://uptime.example.com/mcp
\`\`\`

Then run \`/mcp\` inside Claude Code and sign in.

- The token works for \`/mcp\` only and sees your first team.
- \`monitors:read\` lets the agent read. The write tools also need \`monitors:write\`, which the allow screen lists when the agent asks for it. An agent that registered without it must register again.
- Clients register themselves, limited to 10 an hour per address.

### Use an API key

Make a key with Read and write access (see [API keys and REST API](/docs/api)), then:

\`\`\`sh
claude mcp add --transport http wakebird https://uptime.example.com/mcp --header "Authorization: Bearer uk_..."
\`\`\`

For Cursor, add this to \`.cursor/mcp.json\`:

\`\`\`json
{"mcpServers": {"wakebird": {"url": "https://uptime.example.com/mcp", "headers": {"Authorization": "Bearer uk_..."}}}}
\`\`\`

Claude Desktop reaches a remote server through \`mcp-remote\`. Settings, then API keys, has a snippet for each client with your server's address filled in.

## Read and write

A key or token with read access can use the read tools below. Every other tool needs write access, and without it answers with a tool error that says so. All of them change something but \`read_status_page\`, which sends requests to an address you name.

Writes are not a second implementation. Each tool does what the page does, as your team, so the public-address rule and the ownership checks apply to an agent too. Write tools are rate limited per key or account.

## Read tools

All tools answer JSON text.

| Tool | Arguments | What it gives |
| --- | --- | --- |
| \`list_monitors\` | none | State, uptime and last check of every monitor. A good first call |
| \`get_monitor\` | \`id\` | One monitor with its recent checks, response times, daily uptime and incidents, and where the time of an HTTP check goes. An Alertmanager monitor shows its matchers, expiry and last call instead of response times |
| \`list_incidents\` | \`state\` (\`open\` or \`all\`), \`since\` (ISO time) | Incidents, newest first |
| \`get_status_page\` | \`slug\` | One of your status pages, as a visitor sees it, with \`emailUpdates\` and the number of email \`subscribers\` |
| \`recent_changes\` | \`since\` (ISO time) | Monitors going down or up and maintenance starting or ending since a time, newest first. Poll it with the time of your last call |
| \`list_channels\` | none | Channels with their settings and \`lastFailure\`, the last alert that the channel could not deliver. Secrets show only as a hint |
| \`list_locations\` | none | Where monitors can be checked from, whether each is online, and \`lastFailure\`, the last mail to the owners about it that did not arrive. Locations are added in the app, because that shows a token |

## Write tools

| Tool | What it does |
| --- | --- |
| \`setup_monitoring\` | One shot. Takes \`urls\`, an optional \`alert\` and an optional \`statusPage\` (\`title\`, \`slug\`). \`alert\` is given by channel kind: a string for the one required setting (a webhook URL, an email address, a PagerDuty key) or an object of the kind's settings. It reuses a channel or monitor that already exists, and returns ids and the status page address |
| \`create_monitors\` | 1 to 50 monitors, each needing only a \`url\`. \`https://...\` is HTTP, \`host:port\` or \`tcp://host:port\` is TCP, and \`ping://host\` and \`ws://\` are recognized. Optional \`type\` (\`ping\`, \`dns\`, \`push\`, \`websocket\`, \`alertmanager\`, which needs no \`url\` and returns the webhook address and \`receivers\` block, \`statuspage\` for the status page of a provider), \`matchers\`, \`alertExpiryHours\`, \`components\`, \`degradedIsDown\`, name, interval, retries, keyword, accepted status codes, headers, JSON query, group, tags, \`channelIds\`, and \`locationIds\` with \`locationRule\`. A bad item fails alone |
| \`update_monitor\`, \`pause_monitor\`, \`delete_monitor\` | Change settings, pause or resume, delete |
| \`read_status_page\` | Look at the public status page of a provider by \`url\`: whether Wakebird can follow it, what it reports and its components. Creates nothing |
| \`check_monitor_now\` | Check now and return the result |
| \`create_channel\`, \`delete_channel\`, \`test_channel\` | Channels of any kind, from \`config\` (or \`target\` for a kind with one setting). \`sign\` makes a webhook's signing secret, returned once |
| \`create_status_page\`, \`update_status_page\` | A page by \`title\` (the \`slug\` is derived when left out) with \`groups\` or a \`monitorIds\` shortcut. Also \`logoUrl\`, \`footer\`, \`customCss\`, \`theme\` (\`auto\`, \`light\` or \`dark\`), \`design\` (the page's theme: ${DESIGN_IDS.map((id) => `\`${id}\``).join(", ")}), \`brandColor\` (\`#rrggbb\`), \`brandUp\`, \`corners\`, \`width\`, \`history\`, \`headerUrl\`, \`showCertExpiry\`, \`noindex\`, \`emailUpdates\` (\`off\`, \`posts\` or \`all\`) and a write-only \`password\` (empty removes it on update) |
| \`set_monitor_badges\` | Turn a monitor's badges on or off (\`rotate\` for new addresses) and return their addresses |
| \`post_status_update\` | A post on a status page: title, body, severity, resolved |
| \`import_config\` | Move from another tool. \`source\` is \`uptime-kuma\`, \`gatus\` or \`checkmate\`, \`content\` is the export as text (up to 2 MB), and \`dryRun\` shows what would happen without creating anything. See [Importing](/docs/importing) |

## An example

Ask your agent: "Monitor https://example.com and https://api.example.com/health, alert me on Slack at this webhook, and make a status page called Example." It can do all of it with one \`setup_monitoring\` call.`,
    },
    {
        slug: "importing",
        title: "Importing",
        summary: "Move over from Uptime Kuma, Gatus or Checkmate.",
        md: `You can bring monitors, alerts, status pages and maintenance over from Uptime Kuma, Gatus or Checkmate. Import has two steps: it reads your file into a plan and shows it, and only then creates anything.

## Start an import

- In the app, press Import on the Monitors page. Choose the tool, add the file, review the plan, then apply it.
- Or ask an agent to call \`import_config\`. A dry run shows the plan and the import creates it. See [MCP for agents](/docs/mcp).

Importing needs an owner or admin. It works on a self-hosted server too.

## Guides

Each guide says how to export from the tool, what maps and what does not, and how to point your status page's address at Wakebird.

- [Move from Uptime Kuma](/guides/uptime-kuma)
- [Move from Gatus](/guides/gatus)
- [Move from Checkmate](/guides/checkmate)

## What you give it

| Tool | Input |
| --- | --- |
| Uptime Kuma | A 1.x backup JSON, or \`data/kuma.db\` (1.x and 2.x, up to 50 MB). The database also carries status pages, maintenance and 90 days of daily uptime |
| Gatus | \`config.yaml\` as text or a file, up to 5 MB |
| Checkmate | A monitors export JSON (up to 5 MB), or a live pull with the server's address and a login. A live pull also reads notifications, status pages and maintenance windows |

## What the plan says

Check these two lists before you import. They stand above the monitors:

- **Left out** names the monitors, channels, pages and windows that will not be created, with the reason.
- **Warnings** name everything else that is lost or changed, such as a sign-in or a proxy. There is one for each kind of loss, with the names of the monitors, channels or pages. A password or token is never shown.

An entry that cannot be read is left out by name, and the rest is imported.

A maintenance window is left out when it would become public. Wakebird shows a window, with its title and times, on every status page that has one of its monitors. Uptime Kuma shows it only on the pages you chose, and Checkmate on none. **Your monitors will alert during this maintenance.** Add the window yourself if visitors may see its title, or pause the monitors for that time.

A line of a status page is left out when visitors would see something of a monitor that is already there: another name, or its maintenance. The rest of the page is imported.

## If you imported with 0.2.1 or older

**Look at your status pages first.** The import made pages public that were not published in Uptime Kuma or Checkmate, and did not say so. Anyone with the address can open them. Delete each page that was not public before, or give it a password. A status page also shows the maintenance windows of its monitors, with title and times, even if the old tool did not show them. Delete the windows that visitors must not see.

**Then look for missing monitors.** The import from Uptime Kuma stopped at the first DNS monitor for a CAA, SRV, PTR or SOA record. The monitors after it, and with \`kuma.db\` also their places on status pages and in maintenance windows, are missing. The plan did not say so.

To find out, upload the old file again and read only the preview. It creates nothing. The first warning says how many monitors are already there and names the new ones: those are missing. Push monitors are always among them. A missing monitor with the same target as another one, such as a second DNS monitor for one host, is not among them: compare these by hand.

To add them, press Import now. Monitors and channels that are already there are kept. Push monitors, status pages and maintenance windows are created a second time.

Delete what is there twice:

- **Push monitors:** keep the old one, which your job already calls, and delete the new one.
- **Maintenance:** keep the new window. Add the old push monitors you kept to it, and delete the old window. If the new window was left out because it would become public, keep the old one only if visitors may see it.
- **Status pages:** the old page keeps its address and its domain. Add the missing monitors to it, and delete the new page.

## What the report says

Items fail alone, so one bad monitor does not stop the rest. The report lists:

- what was created,
- what already existed (a monitor with the same type and target, a channel with the same settings). These are kept and used for links, and they get no imported history,
- what failed and why, and warnings,
- the push addresses of push monitors, and
- the DNS record a custom domain still needs.

Intervals under 20 seconds are raised to 20. Imported monitors follow the same address rules as monitors you make by hand.

## Your passwords

A live Checkmate pull uses the password for one request. It is not stored or logged.`,
    },
    {
        slug: "configuration",
        title: "Configuration reference",
        summary: "Every environment variable for a server you run yourself.",
        md: `Every setting of a server you run yourself.

To set up a server, see [Self-host Wakebird](/guides/self-hosting). For a platform, see the guides for [Coolify](/guides/deploy-coolify), [Dokploy](/guides/deploy-dokploy), [Openship](/guides/deploy-openship), [Railway](/guides/deploy-railway) and [Render](/guides/deploy-render).

Set variables in the environment of the process. The install script writes them to \`~/wakebird/.env\`.

## Required

| Variable | Default | Meaning |
| --- | --- | --- |
| \`AUTH_SECRET\` | Made for you in development | Signs sessions and seals the saved mail password. 32 or more characters. Required when \`NODE_ENV=production\`. Keep it with your backups |
| \`BASE_URL\` | \`http://localhost:5179\` (Docker: \`http://localhost:8080\`) | The address you open in the browser. Sign-in is refused from any other origin. Use the https address of your proxy |
| \`DATABASE_URL\` | \`postgresql://localhost:5432/uptime_kit\` | Postgres. The compose file sets it. The path names the database. \`?database=\` is ignored, with a warning in the log. For a database on another machine, [encrypt the connection](/docs/configuration#encrypt-the-database-connection) |

If \`AUTH_SECRET\` changes, everyone signs in again, and the mail password saved under Settings, Mail has to be entered again. Visitors enter the password of a locked status page again. Links in mails that subscribers already have stop working, the unsubscribe link included. API keys keep working, and agents that signed in renew their access themselves, or ask you to sign in again. Nothing is deleted: put the old secret back, and the old sign-ins work again, and so does a mail password that you did not enter again.

If the secret leaked, do this in \`~/wakebird\`, or in the folder you installed it in:

1. Stop the app, but not the database. An app that still runs accepts whatever is signed with the old secret, so stop every copy of it.
2. Sign out every agent. The app has no button for that yet, and signing yourself out does not do it. This also cancels sign-ins that an agent has just started, and open password reset links.
3. Put a new \`AUTH_SECRET\` in \`.env\`, and start the app again.
4. Change the mail password at your mail provider, and enter the new one under Settings, Mail.
5. Revoke the API keys and make new ones. API keys and push addresses do not come from the secret, so they outlive the change.

For steps 1 and 2:

\`\`\`sh
docker compose stop app
docker compose exec db psql -U uptime -d uptime_kit -c 'DELETE FROM oauth_refresh_token; DELETE FROM verification;'
\`\`\`

For step 3, after the change in \`.env\`: \`docker compose up -d\`.

## Encrypt the database connection

The database of the compose file is on the same machine and needs nothing. For one on another machine, add \`sslmode=verify-full\` to the address:

\`\`\`bash
DATABASE_URL='postgresql://user:password@db.example.com:5432/wakebird?sslmode=verify-full'
\`\`\`

If the server has a certificate of your own, or of your provider, add \`&sslrootcert=/certs/ca.pem\`. In Docker, mount that file into the container, readable for user 1000.

**\`require\` encrypts but does not prove who the server is.** Somebody between Wakebird and the database can pretend to be it, and read everything. That is what \`ssl=require\` in the address and \`PGSSLMODE=require\` do, and Wakebird writes a warning to the log when it starts. Use \`sslmode=verify-full\`.

| Setting | Encrypted | Checks the server |
| --- | --- | --- |
| \`sslmode=verify-full\` | Yes | Certificate and name |
| \`sslmode=require\` in the address | Yes | Certificate and name |
| \`sslrootcert=<file>\` without \`verify-full\` | Yes | Certificate, not the name |
| \`ssl=require\` or \`PGSSLMODE=require\` | Yes | No |
| \`PGSSLMODE=prefer\` | Only if the server offers it | No |
| Nothing | No | No |

Wakebird reads \`PGSSLMODE\` only when the address has no \`sslmode\`, \`ssl\` or \`sslrootcert=system\`. The backups are encrypted in the same way. With \`sslmode=require\` they do not check the server, which is one more reason for \`verify-full\`.

## Edition and first account

| Variable | Default | Meaning |
| --- | --- | --- |
| \`UPTIME_EDITION\` | \`cloud\` | \`cloud\` lets anyone sign up and gives each person a team. \`self-hosted\` closes sign-up except by invitation |
| \`ADMIN_EMAIL\`, \`ADMIN_PASSWORD\` | unset | Self-hosted, optional: makes the first account at startup when no user exists. The password is 8 to 128 characters. Ignored afterwards: change the password in the app. Without them, the log prints a setup link that creates the account in the browser |
| \`ADMIN_ORG_NAME\` | \`My team\` | The name of the team made with \`ADMIN_EMAIL\` |

## Single sign-on

The steps for each provider are in [Single sign-on](/docs/sign-in). A provider with only some of its settings stops the start with a message.

| Variable | Default | Meaning |
| --- | --- | --- |
| \`OIDC_ISSUER\`, \`OIDC_CLIENT_ID\`, \`OIDC_CLIENT_SECRET\` | unset | An OpenID Connect provider. The issuer is its address: discovery is read below it |
| \`OIDC_NAME\` | \`SSO\` | The name on its button: "Continue with SSO" |
| \`OIDC_SCOPES\` | \`openid email profile\` | What to ask the provider for |
| \`OIDC_TRUST_EMAIL\` | unset | \`1\` takes addresses as verified when the provider does not say. Only for a provider where people cannot set their own address |
| \`GOOGLE_CLIENT_ID\`, \`GOOGLE_CLIENT_SECRET\` | unset | Sign in with Google |
| \`GITHUB_CLIENT_ID\`, \`GITHUB_CLIENT_SECRET\` | unset | Sign in with GitHub |
| \`SSO_ALLOWED_DOMAINS\` | unset | Self-hosted: people with an address in these domains join the first team without an invitation. Separate them with commas. Sub-domains are not included |
| \`SSO_DEFAULT_ROLE\` | \`member\` | Their role: \`member\` or \`admin\` |
| \`PASSWORD_SIGN_IN\` | \`on\` | \`off\` hides and refuses passwords and password resets. Needs at least one provider. Let your team link it first |

## Mail

| Variable | Default | Meaning |
| --- | --- | --- |
| \`SMTP_URL\` | unset | A mail server, such as \`smtps://user:pass@smtp.example.com:465\` |
| \`MAIL_FROM\` | unset | The sender address |

Mail (password resets, invitations, email alerts) uses the first of these that exists:

1. On a self-hosted server, the mail server an owner or admin saved under Settings, Mail. Its password is sealed under a key made from \`AUTH_SECRET\`, and nothing returns it. If you change \`AUTH_SECRET\`, or the server's host, port or encryption, enter the password again.
2. \`SMTP_URL\` and \`MAIL_FROM\`.
3. Otherwise the mail is written to the log.

## Network and storage

| Variable | Default | Meaning |
| --- | --- | --- |
| \`UPTIME_ALLOW_PRIVATE_TARGETS\` | unset | \`1\` lets monitors, webhooks and the mail server reach private addresses. Never set it on a service for strangers |
| \`UPTIME_STATIC_DIR\` | \`dist\` if built | A built page to serve, with \`index.html\` for every other path. Unset, \`./dist\` is served when it holds a build. The Docker image sets it |
| \`UPTIME_MIGRATIONS_DIR\` | unset | Database migrations to apply at start. Unset, \`bun run start\` applies \`./drizzle\`. The Docker image sets it |
| \`REDIS_URL\` | unset | Keeps rate limit counters and cached figures in Redis, shared by every process. Without it they live in memory, per process |
| \`PORT\` | 8080 | In Docker: the port the compose file publishes. The container listens on 8080 |

## Backups

Everything is in Postgres. With the first three variables below set, Wakebird runs \`pg_dump\` every 6 hours and uploads it to \`uptime-kit-backups/\` in your bucket. Without a bucket nothing runs: back up the \`uptime-kit-data\` volume or run \`pg_dump\` yourself, and keep \`AUTH_SECRET\` with the backup.

| Variable | Default | Meaning |
| --- | --- | --- |
| \`BACKUP_S3_BUCKET\` | unset | The bucket |
| \`BACKUP_S3_ACCESS_KEY_ID\`, \`BACKUP_S3_SECRET_ACCESS_KEY\` | unset | Its credentials |
| \`BACKUP_S3_ENDPOINT\` | unset | For R2, MinIO and other S3-compatible storage |
| \`BACKUP_S3_REGION\` | unset (\`auto\` with an endpoint) | The bucket's region |
| \`BACKUP_ENCRYPTION_KEY\` | unset | 32 bytes, such as \`openssl rand -base64 32\`. Backups are encrypted with AES-256-GCM and saved as \`.dump.enc\` |
| \`BACKUP_KEEP_DAILY\` | 30 | Keep the newest backup of each of this many days |
| \`BACKUP_KEEP_MONTHLY\` | 12 | And of this many months. The rest are deleted after each upload |

A failed dump uploads nothing. To decrypt a backup, run \`bun scripts/decrypt-backup.ts in out\`.

## Upgrading

The install command replaces \`compose.yml\`. Keep your own changes in \`compose.override.yml\`, which it leaves alone. Your own lines in \`.env\` stay as they are.

If you set \`BACKUP_KEEP_DAILY\` or \`BACKUP_KEEP_MONTHLY\`, check the numbers first. A \`compose.yml\` from before 0.2.0 does not pass them to the app. Once the new one does, the next backup deletes the older backups beyond them, and they cannot be brought back.

Read what changed in the [changelog](https://wakebird.dev/changelog), then run the install command again:

\`\`\`bash
curl -fsSL https://wakebird.dev/install.sh | sh
\`\`\`

It finds your install in \`~/wakebird\` (or \`~/uptime-kit\`, from before it was renamed), and brings the new \`compose.yml\` and the new image. If \`WAKEBIRD_VERSION\` is set in \`.env\`, the image stays at that version: choose another with \`curl -fsSL https://wakebird.dev/install.sh | WAKEBIRD_VERSION=0.2.0 sh\`. If you installed in another folder, put the same \`WAKEBIRD_DIR\` before \`sh\`, such as \`curl -fsSL https://wakebird.dev/install.sh | WAKEBIRD_DIR=/srv/wakebird sh\`. Migrations run on every start and are safe to repeat.

\`docker compose pull\` alone is not enough. It brings the new image but keeps the old \`compose.yml\`, and that file names every setting the app gets. A setting it does not name does nothing, even when it is in \`.env\`.

If you keep your own compose file, see "Your own compose file" in the [Docker guide](/guides/deploy-docker). On a platform, follow the Upgrading part of its guide: [Coolify](/guides/deploy-coolify), [Dokploy](/guides/deploy-dokploy), [Openship](/guides/deploy-openship), [Railway](/guides/deploy-railway) or [Render](/guides/deploy-render).

## Behind a proxy

Run Wakebird behind a reverse proxy that adds TLS, and forward the client address in \`x-forwarded-for\`: the limits on sign-in and on status page passwords use it. Without it, all visitors share one limit.`,
    },
    {
        slug: "security",
        title: "Security",
        summary:
            "How teams are kept apart, what a public page shows, and which addresses the server will connect to.",
        md: `## Teams are kept apart

Data belongs to a team, not a person. Every monitor, channel, status page, post, maintenance window and incident carries its team's id. The server stamps that id itself and never takes it from the request, and every read, update and delete is limited to the caller's team, so another team's row answers "not found".

What a write names is checked too: a channel attached to a monitor, or a monitor on a status page or in a maintenance window, must belong to the same team. Alerts only go to the monitor's own team's channels, and a public page only shows its own team's monitors.

All three roles (owner, admin and member) can read and change monitors, channels, status pages, posts and maintenance windows. Only owners and admins can invite people, change roles or remove members. An invitation can only be accepted by the account with the invited email address.

A sign-in provider is linked to an account only on an email address the provider has verified, and not by itself to an account whose own address nobody proved. With \`PASSWORD_SIGN_IN=off\` on a self-hosted server it is, after the account's old password, passkeys, sessions and connected agents are deleted. On a self-hosted server it makes a new account only for an invited address or an allowed domain. See [Single sign-on](/docs/sign-in).

## What a public page shows

A status page is open to anyone with its address. It shows names, states, uptime figures, incident and maintenance titles, and the posts you write. It never shows ids, addresses, hosts, error text, channels or accounts.

## Which addresses the server connects to

Monitor addresses and webhook URLs are chosen by your users, so every connection is checked first. The server refuses:

- loopback, private (10/8, 172.16/12, 192.168/16), link-local (169.254/16, which includes the cloud metadata address), carrier-grade NAT (100.64/10), multicast and reserved IPv4 addresses;
- unique-local, link-local, multicast and documentation IPv6 addresses, including IPv4 addresses wrapped in IPv6;
- names such as \`localhost\`, \`*.internal\`, \`*.local\` and single-label names.

The check runs when a monitor or channel is saved, so the form can say what is wrong, and again on the address actually connected to. A name that answers with a public address and then a private one (DNS rebinding) is refused. Redirects are followed, up to 5, only after the same check. Alerts never follow redirects. A keyword check reads at most 1 MB of the body.

Set \`UPTIME_ALLOW_PRIVATE_TARGETS=1\` to monitor your own network. Never set it on a server strangers can sign up to.

The server does not limit which ports a monitor may probe on public hosts, and the checks come from your server's address. Put it behind egress rules that suit where it runs.

## Limits and secrets

- Checks run at most every 20 seconds. There is no cap on monitors, channels or status pages.
- "Check now" allows 30 calls a minute and "Send a test" 5, per account. Sign-up allows 10 an hour and sign-in 10 every 5 minutes, per address.
- Webhook URLs, keys and tokens, and monitor URLs with credentials in them, are hidden on every read. The error text of a failed alert never contains the address or a key. Passwords are hashed.`,
    },
];

export const docBySlug = (slug: string): Doc | undefined => DOCS.find((d) => d.slug === slug);
