import { Effect, Schema, Layer } from "effect";
import * as Brick from "@brickkit/core";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { and, eq, isNotNull } from "drizzle-orm";
import { authSecret as developmentSecret, createAuth } from "../../auth";
import { createChecks } from "../../check";
import { defaultTxt, type TxtLookup } from "../../domains";
import { SETTINGS_ID, createMailer } from "../../mail";
import { Mailer, MailerConsole, Notifier, notifierLayer } from "../../notify";
import { Probe, probeLayer } from "../../probe";
import { createQueries } from "../../queries";
import { PAGE_THEMES } from "../../schema";
import { instanceSettings } from "./tables/instance-settings.table";
import { statusPages } from "./resources/status-page/status-pages.table";
import { defaultNet, type Net } from "../../ssrf";
import { createImporter } from "../../import";
import { Actor } from "./actor";
import { uptimeService } from "./uptime.service";

export interface MonitorAppOptions {
    databaseUrl?: string;
    maxConnections?: number;
    dispatch?: Brick.DispatchOptions;
    authSecret?: string;
    baseURL?: string;
    net?: Net;
    txt?: TxtLookup;
    probe?: Layer.Layer<Probe>;
    notifier?: Layer.Layer<Notifier>;
    mailer?: Layer.Layer<Mailer>;
    edition?: Edition;
    staticDir?: string;
}

export const EDITIONS = ["cloud", "self-hosted"] as const;
export type Edition = (typeof EDITIONS)[number];

export const editionFromEnv = (): Edition => {
    const value = process.env.UPTIME_EDITION ?? "cloud";
    if (!(EDITIONS as readonly string[]).includes(value))
        throw new Error(`UPTIME_EDITION must be ${EDITIONS.join(" or ")}, not "${value}"`);
    return value as Edition;
};

export function createKit(options: MonitorAppOptions) {
    const edition = options.edition ?? editionFromEnv();
    const net = options.net ?? defaultNet();
    const secret = options.authSecret ?? developmentSecret();
    const cache = Brick.Storage({
        driver: process.env.REDIS_URL ? Brick.redis() : Brick.memory(),
    });
    const databaseUrl =
        options.databaseUrl ?? process.env.DATABASE_URL ?? "postgresql://localhost:5432/uptime_kit";
    // Brick's own `ctx.db` (and a CRUD hook's `tx`) runs queries as Effects. The app's code and Better Auth
    // await their queries, so they share a promise-based Drizzle client on a pool of their own.
    const client = postgres(databaseUrl, { max: options.maxConnections ?? 10 });
    const db: any = drizzle({ client });

    const smtp = options.mailer
        ? undefined
        : createMailer({ db, secret, net, selfHosted: edition === "self-hosted" });
    const mailer = options.mailer ?? smtp?.layer ?? MailerConsole;
    const layer = Layer.mergeAll(
        options.probe ?? probeLayer(net),
        options.notifier ?? notifierLayer(net).pipe(Layer.provide(mailer)),
    );
    const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.provide(effect, layer);

    const sendMail = (mail: { to: string; subject: string; text: string }) =>
        Effect.runPromise(
            Effect.gen(function* () {
                const m = yield* Mailer;
                yield* m.send(mail);
            }).pipe(
                Effect.provide(mailer),
                Effect.mapError((e) => new Error(e.reason)),
            ),
        );

    const railway = process.env.RAILWAY_PUBLIC_DOMAIN;
    const baseURL =
        options.baseURL ??
        (process.env.BASE_URL ||
            (railway && `https://${railway}`) ||
            process.env.RENDER_EXTERNAL_URL ||
            "http://localhost:5179");
    const appHost = new URL(baseURL).hostname.toLowerCase();
    const txt = options.txt ?? defaultTxt;
    const auth = createAuth({
        db,
        secret,
        baseURL,
        selfHosted: edition === "self-hosted",
        sendMail,
    });

    const { service, database } = uptimeService({
        databaseUrl,
        maxConnections: options.maxConnections ?? 10,
        cache,
        auth,
        db,
    });

    const checking = createChecks({ db, brickDb: database.Database, events: service.events });
    const queries = createQueries(db);

    const pageForDomain = (domain: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select({ slug: statusPages.slug })
                .from(statusPages)
                .where(
                    and(eq(statusPages.domain, domain), isNotNull(statusPages.domainVerifiedAt)),
                );
            return (row?.slug as string | undefined) ?? null;
        });

    const ownPage = (id: string, org: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select()
                .from(statusPages)
                .where(and(eq(statusPages.id, id), eq(statusPages.orgId, org)));
            return row as typeof statusPages.$inferSelect | undefined;
        });

    const mailAdmin = Effect.gen(function* () {
        if (edition !== "self-hosted") return yield* new Brick.NotFound({ message: "Not found" });
        if (!(yield* Actor).org.role.split(",").some((r) => r === "owner" || r === "admin"))
            return yield* new Brick.Forbidden({
                message: "Only an owner or admin can change the mail server",
            });
    });
    const SmtpView = Schema.Struct({
        host: Schema.String,
        port: Schema.Int,
        secure: Schema.Boolean,
        user: Schema.String,
        hasPassword: Schema.Boolean,
        from: Schema.String,
        updatedAt: Schema.NullOr(Schema.Number),
    });
    const readSmtp = () =>
        Effect.promise(async (): Promise<typeof SmtpView.Type> => {
            const [row] = await db
                .select()
                .from(instanceSettings)
                .where(eq(instanceSettings.id, SETTINGS_ID));
            return {
                host: row?.smtpHost ?? "",
                port: row?.smtpPort ?? 587,
                secure: row?.smtpSecure ?? false,
                user: row?.smtpUser ?? "",
                hasPassword: Boolean(row?.smtpPasswordEnc),
                from: row?.mailFrom ?? "",
                updatedAt: row?.updatedAt ?? null,
            };
        });

    const lockRow = (slug: string) =>
        Effect.promise(async () => {
            const [row] = await db
                .select({
                    id: statusPages.id,
                    title: statusPages.title,
                    logoUrl: statusPages.logoUrl,
                    footer: statusPages.footer,
                    customCss: statusPages.customCss,
                    theme: statusPages.theme,
                    passwordHash: statusPages.passwordHash,
                })
                .from(statusPages)
                .where(eq(statusPages.slug, slug));
            return row as
                | {
                      id: string;
                      title: string;
                      logoUrl: string;
                      footer: string;
                      customCss: string;
                      theme: (typeof PAGE_THEMES)[number];
                      passwordHash: string | null;
                  }
                | undefined;
        });

    const importer = createImporter({ db, net, baseURL, store: cache });

    // The app exists only once the caller has made it from `appOptions`; what runs Effects on it waits for it.
    const live: { app?: Brick.App } = {};
    const runPromise: Brick.App["runPromise"] = (effect) => live.app!.runPromise(effect);

    return {
        service,
        database,
        db,
        auth,
        net,
        cache,
        edition,
        baseURL,
        appHost,
        secret,
        txt,
        smtp,
        sendMail,
        run,
        queries,
        checking,
        importer,
        databaseUrl,
        pageForDomain,
        ownPage,
        lockRow,
        mailAdmin,
        SmtpView,
        readSmtp,
        runPromise,
        attach: (app: Brick.App) => {
            live.app = app;
        },
    };
}

export type Kit = ReturnType<typeof createKit>;
