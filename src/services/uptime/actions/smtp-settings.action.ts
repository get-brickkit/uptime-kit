import { Schema } from "effect";
import { SmtpView, mailAdmin, readSmtp } from "../helpers";
import { uptime } from "../uptime.service";

export const smtpSettings = uptime.action({
    name: "smtpSettings",
    description: "The mail server settings. The password is never returned.",
    method: "GET",
    input: Schema.Struct({}),
    output: SmtpView,
    execute: function* () {
        yield* mailAdmin;
        return yield* readSmtp();
    },
});
