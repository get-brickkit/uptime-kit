import { Effect, Schema } from "effect";
import { eq } from "drizzle-orm";
import { user } from "../tables/user.table";
import { Actor } from "../actor";
import type { Kit } from "../kit";

export const addSmtpTest = ({ service, db, smtp, sendMail, mailAdmin }: Kit) =>
    service.action({
        name: "smtpTest",
        description: "Send a test email to the caller's address",
        input: Schema.Struct({}),
        output: Schema.Struct({ ok: Schema.Boolean, error: Schema.NullOr(Schema.String) }),
        rateLimit: { per: "actor", max: 5, windowMs: 60_000 },
        execute: function* () {
            yield* mailAdmin;
            if (smtp && !(yield* Effect.promise(() => smtp.configured())))
                return { ok: false, error: "No mail server is configured" as string | null };
            const id = (yield* Actor).user.id;
            const [me] = yield* Effect.promise((): Promise<{ email: string }[]> =>
                db.select({ email: user.email }).from(user).where(eq(user.id, id)),
            );
            return yield* Effect.tryPromise({
                try: () =>
                    sendMail({
                        to: me!.email,
                        subject: "Uptime Kit test email",
                        text: "If you can read this, the mail server settings work.",
                    }),
                catch: (e) => e,
            }).pipe(
                Effect.as({ ok: true, error: null as string | null }),
                Effect.catch((e) =>
                    Effect.succeed({
                        ok: false,
                        error: e instanceof Error ? e.message : "The mail could not be sent",
                    }),
                ),
            );
        },
    });
