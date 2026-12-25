import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { SETTINGS_ID, encryptSecret } from "../../../mail";
import { instanceSettings } from "../tables/instance-settings.table";
import { refuseTarget } from "../../../ssrf";
import { Actor } from "../actor";
import { HOST } from "../shared";
import { Db, Network, Settings, Smtp } from "../context";
import { SmtpView, mailAdmin, readSmtp } from "../helpers";
import { uptime } from "../uptime.service";

const FROM = /^([^<>\r\n]*<)?[^\s<>@,;]+@[^\s<>@,;]+>?$/;

export const saveSmtpSettings = uptime.action({
    name: "saveSmtpSettings",
    description:
        "Set the mail server. Leave the password out to keep it; send an empty one to clear it. A new host, port or encryption needs the password again.",
    method: "PUT",
    input: Schema.Struct({
        host: Schema.String.check(
            Schema.isMinLength(1),
            Schema.isMaxLength(253),
            Schema.isPattern(HOST),
        ),
        port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
        secure: Schema.Boolean,
        user: Schema.String.check(Schema.isMaxLength(255)),
        password: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
        from: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
    }),
    output: SmtpView,
    execute: function* ({ input }) {
        const db = yield* Db;
        const { net } = yield* Network;
        const { secret } = yield* Settings;
        const smtp = yield* Smtp;
        yield* mailAdmin;
        const from = input.from.trim();
        if (!FROM.test(from))
            return yield* new Brick.BadRequest({
                message: "From must be an address, or Name <address>",
            });
        const host = input.host.trim();
        const refused = yield* Effect.promise(() => refuseTarget(net, host));
        if (refused)
            return yield* new Brick.BadRequest({
                message:
                    "That address is private or reserved. Set UPTIME_ALLOW_PRIVATE_TARGETS=1 on the server to use a mail server on your network",
            });
        const fields = {
            smtpHost: host,
            smtpPort: input.port,
            smtpSecure: input.secure,
            smtpUser: input.user,
            mailFrom: from,
            updatedAt: Date.now(),
            updatedBy: (yield* Actor).user.id,
            ...(input.password === undefined
                ? {}
                : {
                      smtpPasswordEnc:
                          input.password === "" ? null : encryptSecret(secret, input.password),
                  }),
        };
        // The condition is part of the write, so a password saved meanwhile cannot follow this server.
        const written = yield* Effect.promise((): Promise<unknown[]> =>
            db
                .insert(instanceSettings)
                .values({ id: SETTINGS_ID, ...fields })
                .onConflictDoUpdate({
                    target: instanceSettings.id,
                    set: fields,
                    setWhere:
                        input.password === undefined
                            ? or(
                                  isNull(instanceSettings.smtpPasswordEnc),
                                  and(
                                      sql`lower(${instanceSettings.smtpHost}) = ${host.toLowerCase()}`,
                                      eq(instanceSettings.smtpPort, input.port),
                                      eq(instanceSettings.smtpSecure, input.secure),
                                  ),
                              )
                            : undefined,
                })
                .returning({ id: instanceSettings.id }),
        );
        if (written.length === 0)
            return yield* new Brick.BadRequest({
                message:
                    "Enter the password again: the mail server changed. Send an empty password to save without one",
            });
        smtp.invalidate();
        return yield* readSmtp();
    },
});
