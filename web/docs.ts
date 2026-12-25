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

## Limits

There is no cap on monitors, channels or status pages. A check runs at most every 20 seconds.

## Where to go next

- [Monitors](/docs/monitors): types, options and what each check does.
- [Alerts and channels](/docs/alerts): the 15 channel kinds, reminders and tests.
- [API keys and REST API](/docs/api) and [MCP for agents](/docs/mcp): set up and read monitoring from scripts and AI agents.
- [Importing](/docs/importing): move over from Uptime Kuma, Gatus or Checkmate.`,
    },
    {
        slug: "monitors",
        title: "Monitors",
        summary: "The types of check, their options, timing and retries.",
        md: `## Types

Each monitor has one type. All of them record a result, a response time and the heartbeat bar (the last 50 checks).

| Type | Up when | Notes |
| --- | --- | --- |
| HTTP(S) | The response status is accepted and the optional body checks pass | The most options: see below |
| TCP port | A connection opens | Host and port |
| Ping | The host answers an ICMP echo | Uses the system \`ping\` binary, to the address that passed the address check. Some platforms do not allow it: HTTP, TCP and DNS work everywhere |
| DNS | The name resolves | Record type A, AAAA, CNAME, MX, TXT or NS. You can name a resolver (a public address, unless private targets are allowed) and require the answer to contain some text |
| WebSocket | The \`ws://\` or \`wss://\` upgrade succeeds | |
| Certificate | The TLS certificate of an HTTPS address has more than a set number of days left | Goes down under your warning threshold (14 days by default) |
| Push (heartbeat) | A call arrives on time | The job calls Wakebird instead of the reverse: see below |

## HTTP options

- Method, request headers and request body. Header values are secrets: they are never shown again, only the names.
- Ignore TLS errors, for a self-signed certificate.
- Accepted status codes, as a list and ranges: \`200-299,301\`. The default is \`200-399\`.
- Follow redirects, on by default, up to 5 hops. Headers and body are dropped on a redirect to another origin, and every hop is checked against the address rules.
- A keyword that must appear in the body, or must not. Only the first 1 MB of the body is read.
- A JSON query: a dotted path with \`[n]\` indexes, such as \`data.items[0].status\`, compared with \`==\`, \`!=\`, \`contains\`, \`<\`, \`>\` or \`regex\`. A regular expression is limited to 500 characters and is stopped if it takes over 250 ms.
- A response time limit: the monitor is down when the answer takes longer. 0 turns it off.

## Push monitors

A push monitor has a secret address, \`GET\` or \`POST /api/push/<token>\`. Your job calls it when it runs. Add \`?status=down&msg=...\` to report a failure and \`?ping=<ms>\` to report how long it took. The address accepts one call a second at most.

The monitor goes down when no call arrives within its interval plus 10 seconds. Incidents and alerts are the same as for any other monitor.

## Timing and retries

| Setting | Meaning |
| --- | --- |
| Interval | Seconds between checks. At least the team's minimum (60 by default, 20 at the least on a self-hosted server), at most 86,400 |
| Retries | Failed checks in a row tolerated before the monitor is down, 0 to 10. Default 1 |
| Retry interval | Seconds between checks while failing but not yet down. Leave it at 0 for the default of about 20 seconds |
| Timeout | How long one attempt may take, 1 to 60 seconds. Default 10 |
| Reminders | Alert again every N minutes while the monitor stays down, up to a week. 0 is off |

Response time is measured around the one attempt that answered. Retries are separate checks, so they never add to it.

## Organizing

- Upside down: the monitor is up while the check fails. Use it to alert when something that should be closed opens. Every type but push can do this.
- Description, up to 500 characters.
- Tags, each a name and a colour, up to 10. You can filter the list by tag.
- A group, which also groups the list.
- Pause and resume, check now, edit and delete. A paused monitor is not checked and sends nothing.

## What you see

The monitor page shows the heartbeat bar, uptime for 24 hours and 30 days, average and current response time, a 24 hour response time chart, the recent incidents and, for a certificate monitor, the days left.

## What cannot be monitored

Monitor addresses are checked when you save and again when the check runs. Loopback, private networks, link-local and cloud metadata addresses, and names such as \`localhost\` or \`*.internal\` are refused. On a server you host yourself, set \`UPTIME_ALLOW_PRIVATE_TARGETS=1\` to lift this. See [Configuration](/docs/configuration).`,
    },
    {
        slug: "alerts",
        title: "Alerts and channels",
        summary: "Where alerts go: 15 kinds of channel, reminders, tests and webhooks.",
        md: `## How alerts work

When a monitor goes down (after its retries), Wakebird opens an incident and sends a notice to every channel attached to the monitor. When it comes back, the incident closes with its duration and the channels get an "up" notice. While it stays down, a monitor with reminders on alerts again at the interval you set.

A channel is a place to send notices. You make channels under Notifications, attach them to monitors, and each has "Send test".

Every kind sends the same four notices: down, still down (a reminder), up and test.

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

## Secrets

Webhook URLs, keys, tokens, header values and the signing secret are secret. After you save, a channel shows only a hint: the host of a URL or the last four characters of a key. Edit a channel and leave a secret empty to keep the saved one.

## Send on recovery

A channel can skip the "up" notice. Leave it on unless you resolve by hand. Turning it off for PagerDuty or Opsgenie means an alert stays open until you close it yourself.

## PagerDuty and Opsgenie

These open an alert when a monitor goes down, with one stable key per monitor (\`uptime-kit:<monitor id>\`), and resolve or close it when the monitor is up. Their test opens an alert and closes it at once.

## Generic webhook

By default it posts a standard JSON notice. To send your own shape, write a JSON body template. These placeholders are replaced, and their values are JSON-escaped:

\`{{monitor.name}}\`, \`{{monitor.url}}\`, \`{{event}}\`, \`{{status}}\`, \`{{message}}\` and \`{{time}}\`

\`\`\`json
{"text": "{{monitor.name}} is {{status}}: {{message}}"}
\`\`\`

Extra headers go one per line as \`Name: value\`.

To verify requests on your side, choose "New signing secret". It is shown once. Each request then carries \`webhook-id\`, \`webhook-timestamp\` and \`webhook-signature\`, as in [Standard Webhooks](https://www.standardwebhooks.com): the signature is \`v1,\` followed by the base64 HMAC-SHA256 of \`id.timestamp.body\`, keyed with the base64 value after \`whsec_\`.

## Private servers

Every outgoing call goes through the address check, including ntfy, Gotify and Matrix servers you host. On a self-hosted server, a channel that points at a private network needs \`UPTIME_ALLOW_PRIVATE_TARGETS=1\`. Notification calls do not follow redirects.`,
    },
    {
        slug: "incidents",
        title: "Incidents and maintenance",
        summary: "How incidents open and close, and how to plan downtime without alerts.",
        md: `## Incidents

An incident opens when a monitor goes down and closes when it is up again. It records when it began and how long it lasted. You see open and past incidents on the monitor's page, on your status pages, and in the API.

Opening and closing are safe to repeat: the same outage never makes two incidents, and a notice is not sent twice for the same incident and channel.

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
        summary: "Custom domains, passwords, feeds, badges, custom CSS and search settings.",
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
| Theme | Auto (follows the visitor's system), light or dark |
| Certificate expiry | Show the days left for certificate monitors on the page |
| Hide from search engines | See below |

The line "Powered by Wakebird, built on Brick" stays on every page.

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

## RSS feed

\`/status/<slug>/rss\`, and \`/rss\` on a custom domain, is an RSS 2.0 feed of the page's posts and of its monitors' incidents from the last 14 days. An incident reads "X is not responding" or "X was down", with its duration and never the error text. A locked or unknown page answers 404.

## Badges

A monitor has badges only after you turn them on, from its page. That gives it an unguessable address. A private monitor is never exposed by guessing or by being on a page. "New addresses" replaces the address and ends the old ones, and turning badges off removes it.

| Badge | Address |
| --- | --- |
| Status | \`/badge/<token>/status.svg\` |
| Uptime | \`/badge/<token>/uptime/24h.svg\`, also \`7d\` and \`30d\` |
| Response time | \`/badge/<token>/response-time.svg\` (average of the last 24 hours) |

Add \`?label=\` to change the left text. The default is the monitor's name, which anyone with the address then sees. A status badge reads up, down, maintenance, paused or pending. The monitor's page has ready Markdown and HTML for each.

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

After you remove a person, check the pending invitations in the same place. Cancel any for their address, and any they sent that you do not know: those still work.

Invitations go by email, so set up a mail server first. Without one the link is only written to the server's log. See [Configuration](/docs/configuration).

## Roles

| Role | Can |
| --- | --- |
| Owner | Everything a member can, plus inviting people, changing roles, removing members and making API keys |
| Admin | The same as an owner |
| Member | Read and change monitors, channels, status pages, posts and maintenance windows |

All three roles work with monitoring data. Only owners and admins invite people, cancel invitations, change roles, remove members, and make API keys. On a self-hosted server they also set the mail server. Custom roles are not available.

## Settings

Settings has Profile, Team, Security, API keys and Mail. Mail is for owners and admins on a self-hosted server.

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

Everyone else reads "Ask an admin of this server to invite you". Removing someone from the team is final: an allowed domain does not put them back. To let them in again, invite them. After you remove a person, check the pending invitations too: one for their address, or one they sent, still works.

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
| \`GET /api/v1/monitors\` | Every monitor: \`id\`, \`name\`, \`type\`, \`target\`, \`state\` (\`up\`, \`down\`, \`pending\`), \`paused\`, \`maintenance\`, \`uptime24h\`, \`uptime30d\`, \`avgResponseMs\`, \`lastCheck\`. The target has credentials and query removed |
| \`GET /api/v1/monitors/:id\` | The same, plus \`recentChecks\` (the last 50), \`responseTimes\` (24 hours in 10 minute buckets), \`dailyUptime\` (30 days) and recent \`incidents\` |
| \`GET /api/v1/incidents?state=open\\|all&since=<ISO time>\` | Incidents, newest first, at most 100. \`since\` keeps those that began or ended at or after it |
| \`GET /api/v1/status-pages\` | Your status pages, with overall status, monitors by group, open incidents, maintenance and posts |`,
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

A key or token with read access can use the first six tools. Every other tool changes something, and without write access it answers with a tool error that says so.

Writes are not a second implementation. Each tool does what the page does, as your team, so the public-address rule and the ownership checks apply to an agent too. Write tools are rate limited per key or account.

## Read tools

All tools answer JSON text.

| Tool | Arguments | What it gives |
| --- | --- | --- |
| \`list_monitors\` | none | State, uptime and last check of every monitor. A good first call |
| \`get_monitor\` | \`id\` | One monitor with its recent checks, response times, daily uptime and incidents |
| \`list_incidents\` | \`state\` (\`open\` or \`all\`), \`since\` (ISO time) | Incidents, newest first |
| \`get_status_page\` | \`slug\` | One of your status pages, as a visitor sees it |
| \`recent_changes\` | \`since\` (ISO time) | Monitors going down or up and maintenance starting or ending since a time, newest first. Poll it with the time of your last call |
| \`list_channels\` | none | Channels with their settings. Secrets show only as a hint |

## Write tools

| Tool | What it does |
| --- | --- |
| \`setup_monitoring\` | One shot. Takes \`urls\`, an optional \`alert\` and an optional \`statusPage\` (\`title\`, \`slug\`). \`alert\` is given by channel kind: a string for the one required setting (a webhook URL, an email address, a PagerDuty key) or an object of the kind's settings. It reuses a channel or monitor that already exists, and returns ids and the status page address |
| \`create_monitors\` | 1 to 50 monitors, each needing only a \`url\`. \`https://...\` is HTTP, \`host:port\` or \`tcp://host:port\` is TCP, and \`ping://host\` and \`ws://\` are recognized. Optional \`type\` (\`ping\`, \`dns\`, \`push\`, \`websocket\`), name, interval, retries, keyword, accepted status codes, headers, JSON query, group, tags and \`channelIds\`. A bad item fails alone |
| \`update_monitor\`, \`pause_monitor\`, \`delete_monitor\` | Change settings, pause or resume, delete |
| \`check_monitor_now\` | Check now and return the result |
| \`create_channel\`, \`delete_channel\`, \`test_channel\` | Channels of any kind, from \`config\` (or \`target\` for a kind with one setting). \`sign\` makes a webhook's signing secret, returned once |
| \`create_status_page\`, \`update_status_page\` | A page by \`title\` (the \`slug\` is derived when left out) with \`groups\` or a \`monitorIds\` shortcut. Also \`logoUrl\`, \`footer\`, \`customCss\`, \`theme\`, \`showCertExpiry\`, \`noindex\` and a write-only \`password\` (empty removes it on update) |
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

- In the app, open Import from the sidebar. Choose the tool, add the file, review the plan, then apply it.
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
| \`DATABASE_URL\` | \`postgresql://localhost:5432/uptime_kit\` | Postgres. The compose file sets it |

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

1. On a self-hosted server, the mail server an owner or admin saved under Settings, Mail. Its password is sealed under a key made from \`AUTH_SECRET\`, and nothing returns it. If you change \`AUTH_SECRET\`, enter the password again.
2. \`SMTP_URL\` and \`MAIL_FROM\`.
3. Otherwise the mail is written to the log.

## Network and storage

| Variable | Default | Meaning |
| --- | --- | --- |
| \`UPTIME_ALLOW_PRIVATE_TARGETS\` | unset | \`1\` lets monitors, webhooks and the mail server reach private addresses. Never set it on a service for strangers |
| \`UPTIME_STATIC_DIR\` | unset | A built page (\`dist/\`) to serve, with \`index.html\` for every other path. The Docker image sets it |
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

Run the install command again, or \`docker compose pull && docker compose up -d\` in \`~/wakebird\` (\`~/uptime-kit\` if you installed it before it was renamed). Migrations run on every start and are safe to repeat.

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
