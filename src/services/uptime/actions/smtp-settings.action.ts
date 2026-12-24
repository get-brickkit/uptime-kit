import { Schema } from "effect";
import type { Kit } from "../kit";

export const addSmtpSettings = ({ service, mailAdmin, SmtpView, readSmtp }: Kit) =>
    service.action({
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
