/** One page per place to run Uptime Kit, linked from the self-hosting guide. */
import { DOCKER_MD } from "./self-hosting";

export const REPO_URL = "https://github.com/get-brickkit/uptime-kit";

export interface Deploy {
    slug: string;
    name: string;
    summary: string;
    /** The page's heading. */
    title: string;
    /** A one-click start, where the platform has one. */
    button?: { label: string; href: string };
    md: string;
}

const BACKUPS = `## Backups (optional)

Add \`BACKUP_S3_BUCKET\`, \`BACKUP_S3_ACCESS_KEY_ID\`, \`BACKUP_S3_SECRET_ACCESS_KEY\` and, for R2 or MinIO, \`BACKUP_S3_ENDPOINT\`. Uptime Kit then saves a database backup to the bucket every 6 hours. Set \`BACKUP_ENCRYPTION_KEY\` (\`openssl rand -base64 32\`) to encrypt them, and keep a copy of the key: without it they cannot be read.`;

const SECRET = `\`AUTH_SECRET\`: 32 or more random characters, such as the output of \`openssl rand -hex 32\`.`;

export const DEPLOYS: readonly Deploy[] = [
    {
        slug: "docker",
        name: "Your own server",
        title: "Run Uptime Kit with Docker",
        summary: "Any machine with Docker: one script asks the questions and starts it.",
        md: DOCKER_MD,
    },
    {
        slug: "render",
        name: "Render",
        title: "Run Uptime Kit on Render",
        summary: "One click: the Blueprint makes the app and its database.",
        button: { label: "Deploy to Render", href: `https://render.com/deploy?repo=${REPO_URL}` },
        md: `## Steps

1. Choose **Deploy to Render** above, or in Render choose New, then Blueprint, and pick the repository.
2. Enter \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\` for your first account. Render makes the database and \`AUTH_SECRET\` itself.
3. Wait for the deploy, then open the \`onrender.com\` address and sign in.

The Blueprint uses the Starter plan. A free service sleeps when nobody visits it, and a sleeping service checks nothing.

## Your own domain

Add it under the service's Settings, Custom Domains, then set \`BASE_URL\` to \`https://\` and that domain.

${BACKUPS}`,
    },
    {
        slug: "railway",
        name: "Railway",
        title: "Run Uptime Kit on Railway",
        summary: "The app from the repository, next to a Railway Postgres.",
        md: `## Steps

1. In Railway choose New Project, then Deploy from GitHub repo, and pick the repository. \`railway.json\` tells it to build the Dockerfile.
2. In the same project choose New, then Database, then Postgres.
3. Open the app's Variables and add:
   - \`DATABASE_URL\` set to \`\${{Postgres.DATABASE_URL}}\`
   - ${SECRET}
   - \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\`: your first account.
4. Under Settings, Networking, choose Generate Domain. Open it and sign in.

The address Railway gives the app is used for sign-in on its own. With your own domain, set \`BASE_URL\` to it.

${BACKUPS}`,
    },
    {
        slug: "coolify",
        name: "Coolify",
        title: "Run Uptime Kit on Coolify",
        summary: "A Docker Compose resource on your Coolify server.",
        md: `## Steps

1. In your project choose New Resource, then Public Repository (or your Git provider), and enter the repository.
2. Set Build Pack to **Docker Compose** and the compose file to \`/docker/compose.yml\`.
3. Under Environment Variables set:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\`: your first account.
   - \`POSTGRES_PASSWORD\`: another random value.
4. Give the \`app\` service the domain \`https://uptime.example.com:8080\` (the port tells Coolify where the app listens), then Deploy.

${BACKUPS}`,
    },
    {
        slug: "dokploy",
        name: "Dokploy",
        title: "Run Uptime Kit on Dokploy",
        summary: "A Compose service on your Dokploy server.",
        md: `## Steps

1. In your project choose Create Service, then Compose.
2. Under General pick your Git provider and the repository, and set the compose path to \`./docker/compose.yml\`.
3. Under Environment set:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\`: your first account.
   - \`POSTGRES_PASSWORD\`: another random value.
4. Under Domains add your domain for the service \`app\`, port 8080, with HTTPS on. Then Deploy.

${BACKUPS}`,
    },
    {
        slug: "openship",
        name: "Openship",
        title: "Run Uptime Kit on Openship",
        summary: "A Compose project on your Openship server.",
        md: `## Steps

1. Add a project from the repository. Openship deploys Docker Compose files as they are: choose \`docker/compose.yml\`.
2. Set the environment:
   - ${SECRET}
   - \`BASE_URL\`: the address you will open, such as \`https://uptime.example.com\`.
   - \`ADMIN_EMAIL\` and \`ADMIN_PASSWORD\`: your first account.
   - \`POSTGRES_PASSWORD\`: another random value.
3. Point your domain at the \`app\` service on port 8080 and deploy.

${BACKUPS}`,
    },
];

export const deployBySlug = (slug: string) => DEPLOYS.find((d) => d.slug === slug);
