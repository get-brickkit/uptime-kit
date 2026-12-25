import { DOCKER_MD } from "./self-hosting";

export const REPO_URL = "https://github.com/get-brickkit/wakebird";

export interface Deploy {
    slug: string;
    name: string;
    summary: string;
    title: string;
    button?: { label: string; href: string };
    md: string;
}

const BACKUPS = `## Backups (optional)

Add \`BACKUP_S3_BUCKET\`, \`BACKUP_S3_ACCESS_KEY_ID\`, \`BACKUP_S3_SECRET_ACCESS_KEY\` and, for R2 or MinIO, \`BACKUP_S3_ENDPOINT\`. Wakebird then saves a database backup to the bucket every 6 hours. Set \`BACKUP_ENCRYPTION_KEY\` (\`openssl rand -base64 32\`) to encrypt them, and keep a copy of the key: without it they cannot be read.`;

const account = (where: string) => `## Create your account

While there is no account, the app writes a setup link to its log at each start. ${where} Open the link and enter your name, email, password and team name.

Anyone who has the link can create the first account, so do not share it. The newest link is the one that works, and it stops working once the account exists. For a scripted install, set \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\` instead.`;

const LOST_BACKUPS =
    "the next backup deletes the older backups beyond them, and they cannot be brought back.";

const LIMITS_START_TO_COUNT = `A compose file from before 0.2.0 does not pass them to the app. Once the new file does, ${LOST_BACKUPS}`;

const upgradeCompose = (limits: string, deploy: string) => `## Upgrading

1. Read what changed in the [changelog](https://wakebird.dev/changelog).
2. If you deploy from a fork or a copy of the repository, bring it up to date.
3. If you set \`BACKUP_KEEP_DAILY\` or \`BACKUP_KEEP_MONTHLY\`, check the numbers before you deploy. ${limits}
4. Set \`WAKEBIRD_VERSION\` in the environment to the new version, such as \`0.2.0\`. Without it the server can keep using the \`latest\` image it already has.
5. ${deploy}`;

const upgradeBuild = (deploy: string) => `## Upgrading

1. Read what changed in the [changelog](https://wakebird.dev/changelog).
2. If you deploy from a fork, bring it up to date.
3. ${deploy}

There is no compose file here: the app gets every variable you set.`;

const SECRET = `\`AUTH_SECRET\`: 32 or more random characters, such as the output of \`openssl rand -hex 32\`.`;

export const DEPLOYS: readonly Deploy[] = [
    {
        slug: "docker",
        name: "Your own server",
        title: "Run Wakebird with Docker",
        summary: "Any machine with Docker: one script asks the questions and starts it.",
        md: DOCKER_MD,
    },
    {
        slug: "render",
        name: "Render",
        title: "Run Wakebird on Render",
        summary: "One click: the Blueprint makes the app and its database.",
        button: { label: "Deploy to Render", href: `https://render.com/deploy?repo=${REPO_URL}` },
        md: `## Steps

1. Choose **Deploy to Render** above, or in Render choose New, then Blueprint, and pick the repository.
2. Render makes the database and \`AUTH_SECRET\` itself. Wait for the deploy.

${account("Open the service's Logs and search for `/setup`.")}

The Blueprint uses the Starter plan. A free service sleeps when nobody visits it, and a sleeping service checks nothing.

## Your own domain

Add it under the service's Settings, Custom Domains, then set \`BASE_URL\` to \`https://\` and that domain.

${upgradeBuild("Open the service, and choose Manual Deploy, then Deploy latest commit. Render deploys by itself only from a repository that is connected to your account.")}

${BACKUPS}`,
    },
    {
        slug: "railway",
        name: "Railway",
        title: "Run Wakebird on Railway",
        summary: "The app from the repository, next to a Railway Postgres.",
        md: `## Steps

1. In Railway choose New Project, then Deploy from GitHub repo, and pick the repository. \`railway.json\` tells it to build the Dockerfile.
2. In the same project choose New, then Database, then Postgres.
3. Open the app's Variables and add:
   - \`DATABASE_URL\` set to \`\${{Postgres.DATABASE_URL}}\`
   - ${SECRET}
4. Under Settings, Networking, choose Generate Domain. Then redeploy the app, so the setup link and sign-in use that address.

${account("Open the app's deploy logs and search for `/setup`.")}

The address Railway gives the app is used for sign-in on its own. With your own domain, set \`BASE_URL\` to it.

${upgradeBuild("Open the command palette (Ctrl+K, or Cmd+K on a Mac) and choose Deploy Latest Commit. Redeploy in the menu of an older deployment builds the same old version again.")}

${BACKUPS}`,
    },
    {
        slug: "coolify",
        name: "Coolify",
        title: "Run Wakebird on Coolify",
        summary: "A Docker Compose resource on your Coolify server.",
        md: `## Steps

1. In your project choose New Resource, then Public Repository (or your Git provider), and enter the repository.
2. Set Build Pack to **Docker Compose** and the compose file to \`/docker/compose.yml\`.
3. Under Environment Variables set:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`POSTGRES_PASSWORD\`: another random value.
4. Give the \`app\` service the domain \`https://uptime.example.com:8080\` (the port tells Coolify where the app listens), then Deploy.

${account("Open the logs of the `app` service and search for `/setup`.")}

${upgradeCompose(`On Coolify they count as soon as they are set: ${LOST_BACKUPS}`, "Choose Redeploy. Coolify reads the compose file from the repository again.")}

${BACKUPS}`,
    },
    {
        slug: "dokploy",
        name: "Dokploy",
        title: "Run Wakebird on Dokploy",
        summary: "A Compose service on your Dokploy server.",
        md: `## Steps

1. In your project choose Create Service, then Compose.
2. Under General pick your Git provider and the repository, and set the compose path to \`./docker/compose.yml\`.
3. Under Environment set:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`POSTGRES_PASSWORD\`: another random value.
4. Under Domains add your domain for the service \`app\`, port 8080, with HTTPS on. Then Deploy.

${account("Open the Logs tab, pick the `app` container and search for `/setup`.")}

${upgradeCompose(LIMITS_START_TO_COUNT, "Choose Deploy. Dokploy fetches the repository again, with the new compose file. That file names every setting the app gets, so a new setting does nothing before this.")}

${BACKUPS}`,
    },
    {
        slug: "openship",
        name: "Openship",
        title: "Run Wakebird on Openship",
        summary: "A Compose project on your Openship server.",
        md: `## Steps

1. Add a project from the repository. Openship deploys Docker Compose files as they are: choose \`docker/compose.yml\`.
2. Set the environment:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`POSTGRES_PASSWORD\`: another random value.
3. Point your domain at the \`app\` service on port 8080 and deploy.

${account("Open the logs of the `app` service and search for `/setup`.")}

${upgradeCompose(LIMITS_START_TO_COUNT, "Deploy the project again from the newest commit, so that it uses the new compose file.")}

${BACKUPS}`,
    },
];

export const deployBySlug = (slug: string) => DEPLOYS.find((d) => d.slug === slug);
