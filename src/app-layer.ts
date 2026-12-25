import { background } from "@brickkit/core";
import { Effect, Layer, Redacted } from "effect";
import { createReadApi } from "./api";
import { authSecret as developmentSecret, createAuth } from "./auth";
import { createChecks } from "./check";
import { defaultTxt, type TxtLookup } from "./domains";
import { createImporter } from "./import";
import { createMailer } from "./mail";
import { Mailer, Notifier, notifierLayer } from "./notify";
import { makePace } from "./pace";
import { openDatabase } from "./pg";
import { Probe, probeLayer } from "./probe";
import { createQueries } from "./queries";
import { ssoFromEnv, type Sso } from "./sso";
import { defaultNet, type Net } from "./ssrf";
import { createWriteApi } from "./writes";
import {
    Auth,
    Checks,
    Db,
    EDITIONS,
    Importer,
    Network,
    Pace,
    Queries,
    Reads,
    Settings,
    Smtp,
    Writes,
    type Edition,
} from "./services/uptime/context";
import { cache, database, databaseUrl, tls, uptime } from "./services/uptime/uptime.service";

export interface MonitorAppOptions {
    maxConnections?: number;
    authSecret?: string;
    baseURL?: string;
    net?: Net;
    txt?: TxtLookup;
    probe?: Layer.Layer<Probe>;
    notifier?: Layer.Layer<Notifier>;
    mailer?: Layer.Layer<Mailer>;
    edition?: Edition;
    sso?: Sso;
}

export const editionFromEnv = (): Edition => {
    const value = process.env.UPTIME_EDITION ?? "cloud";
    if (!(EDITIONS as readonly string[]).includes(value))
        throw new Error(`UPTIME_EDITION must be ${EDITIONS.join(" or ")}, not "${value}"`);
    return value as Edition;
};

export function appLayer(options: MonitorAppOptions = {}) {
    const settings = Layer.effect(Settings)(
        Effect.gen(function* () {
            const railway = process.env.RAILWAY_PUBLIC_DOMAIN;
            const baseURL =
                options.baseURL ??
                (process.env.BASE_URL ||
                    (railway && `https://${railway}`) ||
                    process.env.RENDER_EXTERNAL_URL ||
                    "http://localhost:5179");
            return {
                edition: options.edition ?? editionFromEnv(),
                databaseUrl: Redacted.value(yield* databaseUrl),
                baseURL,
                appHost: new URL(baseURL).hostname.toLowerCase(),
                secret: options.authSecret ?? developmentSecret(),
                sso: options.sso ?? ssoFromEnv(process.env),
            };
        }),
    );

    const db = Layer.effect(Db)(
        Effect.flatMap(databaseUrl, (url) =>
            openDatabase(url, options.maxConnections ?? 10, tls.ssl),
        ),
    );

    const network = Layer.sync(Network)(() => ({
        net: options.net ?? defaultNet(),
        txt: options.txt ?? defaultTxt,
    }));

    const mail = Layer.unwrap(
        Effect.gen(function* () {
            if (options.mailer)
                return Layer.merge(
                    options.mailer,
                    Layer.succeed(Smtp)({
                        configured: async () => true,
                        ready: async () => true,
                        invalidate: () => {},
                    }),
                );
            const { net } = yield* Network;
            const { secret, edition } = yield* Settings;
            const smtp = createMailer({
                db: yield* Db,
                secret,
                net,
                selfHosted: edition === "self-hosted",
            });
            return Layer.mergeAll(
                smtp.layer,
                Layer.succeed(Smtp)(smtp),
                // Brick ends background work before it waits for the deliveries in flight.
                background("mail", Effect.never.pipe(Effect.ensuring(Effect.sync(smtp.stop)))),
            );
        }),
    );

    const pace = Layer.unwrap(
        Effect.sync(() => {
            const made = makePace();
            return Layer.merge(
                Layer.succeed(Pace)(made),
                // Alerts that wait for their turn stay in the outbox, and do not hold up the stop.
                background("alerts", Effect.never.pipe(Effect.ensuring(Effect.sync(made.stop)))),
            );
        }),
    );

    const auth = Layer.effect(Auth)(
        Effect.gen(function* () {
            const mailer = yield* Mailer;
            const { secret, baseURL, edition, sso } = yield* Settings;
            return createAuth({
                sso,
                db: yield* Db,
                secret,
                baseURL,
                selfHosted: edition === "self-hosted",
                sendMail: (mail) =>
                    Effect.runPromise(
                        mailer.send(mail).pipe(Effect.mapError((e) => new Error(e.reason))),
                    ),
            });
        }),
    );

    const queries = Layer.effect(Queries)(Effect.map(Effect.service(Db), createQueries));
    const checks = Layer.effect(Checks)(
        Effect.map(Effect.service(Db), (db) =>
            createChecks({ db, brickDb: database.Database, events: uptime.events }),
        ),
    );
    const importer = Layer.effect(Importer)(
        Effect.gen(function* () {
            const { net } = yield* Network;
            const { baseURL } = yield* Settings;
            return createImporter({ db: yield* Db, net, baseURL, store: cache });
        }),
    );
    const writes = Layer.effect(Writes)(
        Effect.gen(function* () {
            const { baseURL } = yield* Settings;
            return createWriteApi({ db: yield* Db, baseURL });
        }),
    );
    const reads = Layer.effect(Reads)(
        Effect.gen(function* () {
            const { baseURL } = yield* Settings;
            return createReadApi(yield* Queries, baseURL);
        }),
    );
    const probe =
        options.probe ??
        Layer.unwrap(Effect.map(Effect.service(Network), ({ net }) => probeLayer(net)));
    const notifier =
        options.notifier ??
        Layer.unwrap(Effect.map(Effect.service(Network), ({ net }) => notifierLayer(net)));

    return reads.pipe(
        Layer.provideMerge(
            Layer.mergeAll(auth, queries, checks, importer, writes, probe, notifier, pace),
        ),
        Layer.provideMerge(mail),
        Layer.provideMerge(Layer.mergeAll(settings, db, network)),
    );
}
