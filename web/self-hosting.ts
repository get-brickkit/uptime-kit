export const SELF_HOST_MD = `## Sign in and invite your team

1. On a new server, open the setup link from the log. It looks like \`BASE_URL/setup#…\`. Enter your name, email, password and team name. You are signed in as the owner.
2. Sign-up is closed on a self-hosted server: people join by invitation. Open Settings, Team and invite them by email.
3. An invited person signs up with the invited address and joins your team as a member or admin.

Your team can also sign in with the accounts it has: OpenID Connect (Authentik, Keycloak and others), Google or GitHub. See [Single sign-on](/docs/sign-in).

## Set up mail

Without a mail server, invitation and reset links are only written to the log. Owners and admins can enter the server under Settings, Mail and send a test email from there. Or set \`SMTP_URL\` and \`MAIL_FROM\` before starting.

Status pages can also let visitors subscribe by email, once a mail server is set. See [Status pages](/docs/status-pages).

A relay on your own network (10.x, 192.168.x) also needs \`UPTIME_ALLOW_PRIVATE_TARGETS=1\`.

## Monitor your own network

By default, monitors cannot reach private and internal addresses. On your own server you can lift that with \`UPTIME_ALLOW_PRIVATE_TARGETS=1\`, so it can watch routers, internal services and anything else behind your firewall.

## Settings

The install script writes these to \`~/wakebird/.env\`. On a platform, set them in its environment settings.

| Variable | Needed | What it does |
| --- | --- | --- |
| \`AUTH_SECRET\` | Yes | 32 or more random characters. It signs sessions and seals the saved mail password, so keep it with your backups. |
| \`BASE_URL\` | Yes, unless \`http://localhost:8080\` | The address you open in the browser. Sign-in is refused from any other origin. Use the https:// address of your proxy. |
| \`DATABASE_URL\` | On a platform | Your Postgres. The \`compose.yml\` of the install script sets it to its own database, and ignores a value in \`.env\`. For one on another machine, add \`?sslmode=verify-full\`: see [encrypt the database connection](/docs/configuration#encrypt-the-database-connection). |
| \`ADMIN_EMAIL\`, \`ADMIN_PASSWORD\` | No | For scripted installs: makes the first account at startup, instead of the setup link. Ignored once an account exists. |
| \`ADMIN_ORG_NAME\` | No | The team's name for that account. My team by default. |
| \`SMTP_URL\`, \`MAIL_FROM\` | No | A mail server, such as \`smtps://user:pass@smtp.example.com:465\`. Or enter it in the app under Settings, Mail. |
| \`OIDC_ISSUER\`, \`OIDC_CLIENT_ID\`, \`OIDC_CLIENT_SECRET\`, \`OIDC_NAME\` | No | Sign in with your OpenID Connect provider. For Google, GitHub and who gets in, see [Single sign-on](/docs/sign-in). |
| \`PASSWORD_SIGN_IN\` | No | \`off\` to allow only a provider or a passkey. |
| \`UPTIME_ALLOW_PRIVATE_TARGETS\` | No | 1 to monitor addresses on your own network, and to use a mail server on a private address. |
| \`BACKUP_S3_BUCKET\`, \`BACKUP_S3_ACCESS_KEY_ID\`, \`BACKUP_S3_SECRET_ACCESS_KEY\`, \`BACKUP_S3_ENDPOINT\` | No | A bucket for a database backup every 6 hours. The endpoint is for R2 or MinIO; leave it out for AWS. |
| \`BACKUP_ENCRYPTION_KEY\` | No | Encrypts the backups (\`openssl rand -base64 32\`). Keep a copy: without it they cannot be read. |
| \`BACKUP_KEEP_DAILY\`, \`BACKUP_KEEP_MONTHLY\` | No | How many daily and monthly backups to keep, 30 and 12 by default. |
| \`PORT\` | No | The port the app is published on, 8080 by default. |
| \`WAKEBIRD_OFFLINE_AFTER_SEC\` | No | How many seconds a location may be silent before it counts as offline, 60 by default. |

## Check from other places

Another machine can run checks for your server, so you know whether a site is down for everyone. Add it under Settings, Locations: you get the command to run there. It sets these variables, and no others are needed.

| Variable | What it does |
| --- | --- |
| \`WAKEBIRD_ROLE\` | \`worker\` makes the image a location instead of a server. |
| \`WAKEBIRD_SERVER\` | Your server's address. Use https://: the token and your monitors' request headers go over it. |
| \`WAKEBIRD_WORKER_TOKEN\` | The token from Settings, Locations. |
| \`UPTIME_ALLOW_PRIVATE_TARGETS\` | 1 to let this location check addresses on its own network. |

[Locations](/docs/locations) explains the rest. A location keeps no data, so there is nothing to back up there.

## Backups

Everything lives in Postgres. Give the install script an S3 or R2 bucket (or set the \`BACKUP_\` settings above) and Wakebird saves an encrypted backup there every 6 hours, keeping one a day for 30 days and one a month for a year. Keep \`~/wakebird/.env\` somewhere safe as well: it holds the key that decrypts the backups and \`AUTH_SECRET\`.

To restore, download a backup, decrypt it, and load it into an empty database:

\`\`\`bash
BACKUP_ENCRYPTION_KEY=... bun scripts/decrypt-backup.ts backup.dump.enc backup.dump
pg_restore --no-owner --clean --if-exists --dbname "$DATABASE_URL" backup.dump
\`\`\`

If the address has \`sslmode=verify-full\` and no \`sslrootcert\`, put \`PGSSLROOTCERT=system\` before \`pg_restore\` (version 16 or newer), so it trusts the public certificates.

Without a bucket, take a dump yourself:

\`\`\`bash
docker compose -f docker/compose.yml exec db pg_dump -U uptime -Fc uptime_kit > wakebird.dump
\`\`\`

## Coming from another tool?

Your server can import monitors from other tools. See the guides for [Uptime Kuma](/guides/uptime-kuma), [Gatus](/guides/gatus) and [Checkmate](/guides/checkmate).`;

export const DOCKER_MD = `## What you need

- A Linux server, or any machine with Docker and Docker Compose.
- A host name pointing at the server, if you want HTTPS (you should).
- A mail server for invitations, password resets and email alerts. It can be added later.

## Run the install script

On the server, run:

\`\`\`bash
curl -fsSL https://wakebird.dev/install.sh | sh
\`\`\`

It asks for the address you will open and an optional mail server. It makes the secrets itself and saves everything in \`~/wakebird\`: \`compose.yml\` and \`.env\` (readable only by you). Then it pulls the image, starts the app with Postgres 17 on a named volume, and prints a setup link. Open it to create your account. Run it again to change an answer: it keeps the secrets, so nobody is signed out, and it leaves your own lines in \`.env\` as they are.

Set \`WAKEBIRD_DIR\` to install somewhere else. Without a terminal it takes every answer from the environment, such as \`BASE_URL\`. A script that needs the account too can set \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\`. Put variables before \`sh\`, not before \`curl\`, or the script does not see them:

\`\`\`bash
curl -fsSL https://wakebird.dev/install.sh | WAKEBIRD_DIR=/srv/wakebird ADMIN_EMAIL=you@example.com sh
\`\`\`

On start the container applies the database migrations, then serves the app and its API on port 8080.

## Create your account

While there is no account, each start writes a new setup link to the log. To read it again, run this in \`~/wakebird\`:

\`\`\`bash
docker compose logs app | grep /setup
\`\`\`

The link holds a one-time token. Anyone who has it can create the first account, so do not share it. The newest link is the one that works, and it stops working once the account exists.

## Put HTTPS in front

Run a reverse proxy such as Caddy in front of port 8080, and set \`BASE_URL\` to its https:// address. This Caddyfile also serves status pages on your own domains, and only asks for certificates for domains a team has verified.

\`\`\`Caddyfile
{
	on_demand_tls {
		ask http://localhost:8080/_domains/allowed
	}
}

uptime.example.com {
	reverse_proxy localhost:8080
}

# Status pages on your customers' own domains, once verified.
https:// {
	tls {
		on_demand
	}
	reverse_proxy localhost:8080
}
\`\`\`

Make sure the proxy passes the visitor's address in \`x-forwarded-for\`, so the limits on sign-in and on status page passwords apply per visitor. Caddy does this by default.

## Upgrading

The install command replaces \`compose.yml\`, and it removes the lines it does not know from \`.env\`. Keep your own changes in \`compose.override.yml\`, which it leaves alone.

If you set \`BACKUP_KEEP_DAILY\` or \`BACKUP_KEEP_MONTHLY\`, check the numbers first. A \`compose.yml\` from before 0.2.0 does not pass them to the app. Once the new one does, the next backup deletes the older backups beyond them, and they cannot be brought back.

Run the install command again:

\`\`\`bash
curl -fsSL https://wakebird.dev/install.sh | sh
\`\`\`

It keeps your answers and secrets, fetches the latest \`compose.yml\`, pulls the new image and restarts. If you installed in another folder, put the same \`WAKEBIRD_DIR\` before \`sh\`. Migrations run on every start and are safe to repeat.

Do not upgrade with \`docker compose pull\` alone. It brings the new image but keeps the old \`compose.yml\`, and that file names every setting the app gets. With one from before 0.2.0, the settings for sign-in with a provider and for how many backups to keep do nothing, even when they are in \`.env\`.

It follows the latest release. To stay on one, set \`WAKEBIRD_VERSION\` in \`~/wakebird/.env\`, such as \`WAKEBIRD_VERSION='0.1.4'\`, or pass it to the install command: \`curl -fsSL https://wakebird.dev/install.sh | WAKEBIRD_VERSION=0.1.4 sh\`. Running the install command again keeps it. The [changelog](https://wakebird.dev/changelog) lists the versions and what to do before you upgrade to each one.

### Your own compose file

The install command replaces \`compose.yml\` in its folder. Put your own changes in \`compose.override.yml\` next to it: Docker Compose reads both, and the install command leaves that file alone. Write the values for it in that file too, not in \`.env\`.

If you wrote your own compose file, or copied ours to another place, do this at each upgrade:

1. Compare it with the [current compose file](https://wakebird.dev/compose.yml). Copy what is new under \`environment\` of the \`app\` service. Keep your volume and database names as they are.
2. If you set \`BACKUP_KEEP_DAILY\` or \`BACKUP_KEEP_MONTHLY\`, check the numbers. Once your file passes them to the app, the next backup deletes the older backups beyond them, and they cannot be brought back.
3. In the folder of the file, run \`docker compose pull\`, then \`docker compose up -d\`.

### From Uptime Kit

Wakebird was called Uptime Kit until version 0.1.4. Run the install command: it finds \`~/uptime-kit\` and upgrades it in place, with your accounts, monitors and history. If you had pinned a version with \`UPTIME_KIT_VERSION\`, it stops and asks you to choose one with \`WAKEBIRD_VERSION\`, because Wakebird starts at 0.1.4. On Coolify, Dokploy or Openship, set \`WAKEBIRD_VERSION\` before you deploy again: the old variable is no longer read. If you wrote your own compose file, change the image to \`ghcr.io/get-brickkit/wakebird\` and keep the volume and database names as they are.`;
