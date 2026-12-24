import { Effect, Schema } from "effect";
import * as Brick from "@brickkit/core";
import { SETTINGS_ID, encryptSecret } from "../../../mail";
import { instanceSettings } from "../tables/instance-settings.table";
import { refuseTarget } from "../../../ssrf";
import { Actor } from "../actor";
import { HOST } from "../shared";
import type { Kit } from "../kit";

const FROM = /^([^<>\r\n]*<)?[^\s<>@,;]+@[^\s<>@,;]+>?$/;

export const addSaveSmtpSettings = ({
    service,
    db,
    net,
    secret,
    smtp,
    mailAdmin,
    SmtpView,
    readSmtp,
}: Kit) =>
    service.action({
        name: "saveSmtpSettings",
        description:
            "Set the mail server. Leave the password out to keep it; send an empty one to clear it.",
        method: "PUT",
        input: Schema.Struct({
            host: Schema.String.check(
                Schema.isMinLength(1),
                Schema.isMaxLength(253),
                Schema.isPattern(HOST),
            ),
            port: Schema.Int.check(
                Schema.isGreaterThanOrEqualTo(1),
                Schema.isLessThanOrEqualTo(65535),
            ),
            secure: Schema.Boolean,
            user: Schema.String.check(Schema.isMaxLength(255)),
            password: Schema.optional(Schema.String.check(Schema.isMaxLength(1000))),
            from: Schema.String.check(Schema.isMinLength(3), Schema.isMaxLength(320)),
        }),
        output: SmtpView,
        execute: function* ({ input }) {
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
            yield* Effect.promise(() =>
                db
                    .insert(instanceSettings)
                    .values({ id: SETTINGS_ID, ...fields })
                    .onConflictDoUpdate({ target: instanceSettings.id, set: fields }),
            );
            smtp?.invalidate();
            return yield* readSmtp();
        },
    });
