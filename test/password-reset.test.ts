import { expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { Mailer } from "../src/notify";
import { describeDatabase } from "./db";
import { expectStatus, open } from "./helpers";

describeDatabase("a password reset", () => {
    it("signs out every session the account had, and leaves only the new password", async () => {
        const mails: { text: string }[] = [];
        const x = await open({
            mailer: Layer.succeed(Mailer, {
                send: (mail) => Effect.sync(() => void mails.push(mail)),
            }),
        });
        const first = await x.signUp("ada@example.com");
        const second = await x.signIn("ada@example.com", "correct horse battery");
        for (const session of [first, second])
            await expectStatus(await session.raw("/api/uptime/overview"), 200);

        await expectStatus(
            await x.send("/api/auth/request-password-reset", "POST", { email: "ada@example.com" }),
            200,
        );
        const token = /\/reset-password\/([^?\s]+)/.exec(mails.at(-1)!.text)![1];
        await expectStatus(
            await x.send("/api/auth/reset-password", "POST", {
                newPassword: "battery staple correct",
                token,
            }),
            200,
        );

        for (const session of [first, second])
            await expectStatus(await session.raw("/api/uptime/overview"), 401);
        await x.signIn("ada@example.com", "battery staple correct");
        await expect(x.signIn("ada@example.com", "correct horse battery")).rejects.toThrow("401");
    });
});
