import { describe, expect, it } from "bun:test";
import { Effect, Layer } from "effect";
import { Mailer } from "../src/notify";
import { crudOf, expectStatus, open, type Account } from "./helpers";
import { hasDatabase } from "./db";

/** A team of an owner and a member who accepted an invitation. Mail is captured, not sent. */
async function team() {
    const mails: { to: string; text: string }[] = [];
    const mailer = Layer.succeed(Mailer, {
        send: (mail) => Effect.sync(() => void mails.push(mail)),
    });
    const x = await open({ mailer });
    const owner = await x.signUp("boss@example.com");
    const invite = (from: Account, email: string, role: string) =>
        from.raw("/api/auth/organization/invite-member", {
            email,
            role,
            organizationId: owner.orgId,
        });
    const accept = async (who: Account, role: string) => {
        const sent = await invite(owner, who.email, role);
        const { id } = (await sent.json()) as { id: string };
        await expectStatus(
            await who.raw("/api/auth/organization/accept-invitation", { invitationId: id }),
            200,
        );
        return id;
    };
    return { x, owner, mails, invite, accept };
}

describe.skipIf(!hasDatabase)("teams", () => {
    it("gives every account an organization it owns, and works in it", async () => {
        const x = await open();
        const a = await x.signUp("ann@example.com");
        const workspace = await a.call("/api/uptime/workspace");
        expect(workspace).toMatchObject({
            userId: a.id,
            role: "owner",
            org: { id: a.orgId, name: "ann's team" },
        });
        expect(workspace.orgs).toHaveLength(1);
    });

    it("mails the invitation with a link to /invite/<id>, and the invitee joins and shares the data", async () => {
        const { x, owner, mails, accept } = await team();
        await x.addMonitor(owner, { name: "shared" });
        const eve = await x.signUp("eve@example.com");
        expect(await crudOf(eve, "monitor").list()).toEqual([]);
        const id = await accept(eve, "member");
        expect(mails.at(-1)).toMatchObject({ to: "eve@example.com" });
        expect(mails.at(-1)!.text).toContain(`/invite/${id}`);
        // The accept made the team active; her own team is still hers.
        expect((await crudOf(eve, "monitor").list()).map((m) => m.name)).toEqual(["shared"]);
        const workspace = await eve.call("/api/uptime/workspace");
        expect(workspace).toMatchObject({ role: "member", org: { id: owner.orgId } });
        expect(workspace.orgs).toHaveLength(2);
    });

    it("lets a member create, edit, delete and post incident updates, whoever made the row", async () => {
        const { x, owner, accept } = await team();
        const eve = await x.signUp("eve@example.com");
        await accept(eve, "member");
        const theirs = await x.addMonitor(owner, { name: "owners" });
        const mine = await x.addMonitor(eve, { name: "members" });
        await expectStatus(await crudOf(eve, "monitor").update(theirs.id, { name: "x" }), 200);
        const page = await eve.call<{ id: string }>("/api/uptime/status-page", {
            slug: "team-status",
            title: "T",
            groups: [],
        });
        await expectStatus(
            await crudOf(owner, "status-post").create({ pageId: page.id, title: "p" }),
            200,
        );
        await expectStatus(
            await crudOf(eve, "status-post").create({ pageId: page.id, title: "q" }),
            200,
        );
        await expectStatus(await crudOf(eve, "monitor").remove(theirs.id), 200);
        expect((await crudOf(owner, "monitor").list()).map((m) => m.id)).toEqual([mine.id]);
    });

    it("keeps a member from inviting, changing roles or removing anyone", async () => {
        const { x, owner, invite, accept } = await team();
        const eve = await x.signUp("eve@example.com");
        await accept(eve, "member");
        const ann = await x.signUp("ann@example.com");
        await expectStatus(await invite(eve, "new@example.com", "member"), 403);
        const full = (await (
            await owner.raw(
                `/api/auth/organization/get-full-organization?organizationId=${owner.orgId}`,
            )
        ).json()) as { members: { id: string; userId: string }[] };
        const boss = full.members.find((m) => m.userId === owner.id)!;
        const her = full.members.find((m) => m.userId === eve.id)!;
        await expectStatus(
            await eve.raw("/api/auth/organization/update-member-role", {
                memberId: her.id,
                role: "owner",
                organizationId: owner.orgId,
            }),
            403,
        );
        const removal = await eve.raw("/api/auth/organization/remove-member", {
            memberIdOrEmail: boss.id,
            organizationId: owner.orgId,
        });
        expect(removal.status).toBeGreaterThanOrEqual(400);
        // An admin may invite, and an outsider is no member at all.
        await expectStatus(
            await owner.raw("/api/auth/organization/update-member-role", {
                memberId: her.id,
                role: "admin",
                organizationId: owner.orgId,
            }),
            200,
        );
        await expectStatus(await invite(eve, "new@example.com", "member"), 200);
        await expectStatus(await invite(ann, "other@example.com", "member"), 400);
    });

    it("cuts a removed member off at once, and the invitation is for its email only", async () => {
        const { x, owner, invite, accept } = await team();
        const eve = await x.signUp("eve@example.com");
        const ann = await x.signUp("ann@example.com");
        await accept(eve, "member");
        await x.addMonitor(owner, { name: "shared" });
        const sent = (await (await invite(owner, "someone@example.com", "member")).json()) as {
            id: string;
        };
        await expectStatus(
            await ann.raw("/api/auth/organization/accept-invitation", { invitationId: sent.id }),
            403,
        );
        await expectStatus(
            await owner.raw("/api/auth/organization/remove-member", {
                memberIdOrEmail: eve.email,
                organizationId: owner.orgId,
            }),
            200,
        );
        // Her session still names the team, but it falls back to her own.
        expect(await crudOf(eve, "monitor").list()).toEqual([]);
        expect((await eve.call("/api/uptime/workspace")).org.id).toBe(eve.orgId);
    });
});
