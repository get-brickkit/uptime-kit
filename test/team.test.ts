import { expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { member } from "../src/auth-schema";
import { Mailer } from "../src/notify";
import { crudOf, expectStatus, open, type Account } from "./helpers";
import { describeDatabase } from "./db";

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

describeDatabase("teams", () => {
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
        expect(await crudOf(eve, "monitor").list()).toEqual([]);
        expect((await eve.call("/api/uptime/workspace")).org.id).toBe(eve.orgId);
    });
});

describeDatabase("open invitations of a person who may not invite any more", () => {
    /** Eve and Ann join with these roles, and everybody invites somebody. */
    const invited = async (eveRole: "admin" | "owner") => {
        const t = await team();
        const eve = await t.x.signUp("eve@example.com");
        const ann = await t.x.signUp("ann@example.com");
        await t.accept(eve, eveRole);
        await t.accept(ann, "admin");
        const guests = {
            eve: await t.x.signUp("guest-of-eve@example.com"),
            ann: await t.x.signUp("guest-of-ann@example.com"),
            owner: await t.x.signUp("guest-of-owner@example.com"),
        };
        const send = async (from: Account, to: Account, role = "member") =>
            ((await (await t.invite(from, to.email, role)).json()) as { id: string }).id;
        const ids = {
            eve: await send(eve, guests.eve),
            ann: await send(ann, guests.ann),
            owner: await send(t.owner, guests.owner),
        };
        const join = (who: Account, invitationId: string) =>
            who.raw("/api/auth/organization/accept-invitation", { invitationId });
        const members = (await t.x.rows(member)) as (typeof member.$inferSelect)[];
        const eveId = members.find(
            (m) => m.userId === eve.id && m.organizationId === t.owner.orgId,
        )!.id;
        const open = async () => {
            const org = await t.owner.call(
                `/api/auth/organization/get-full-organization?organizationId=${t.owner.orgId}`,
            );
            return org.invitations
                .filter((i: { status: string }) => i.status === "pending")
                .map((i: { email: string }) => i.email)
                .sort();
        };
        const setRole = (role: string) =>
            t.owner.raw("/api/auth/organization/update-member-role", {
                memberId: eveId,
                role,
                organizationId: t.owner.orgId,
            });
        const remove = () =>
            t.owner.raw("/api/auth/organization/remove-member", {
                memberIdOrEmail: eveId,
                organizationId: t.owner.orgId,
            });
        return { ...t, eve, ann, guests, ids, send, join, eveId, open, setRole, remove };
    };
    const OTHERS = ["guest-of-ann@example.com", "guest-of-owner@example.com"];

    for (const [what, role, end] of [
        ["was removed", "admin", (t) => t.remove()],
        ["became a member", "admin", (t) => t.setRole("member")],
        [
            "left by themselves",
            "owner",
            (t) => t.eve.raw("/api/auth/organization/leave", { organizationId: t.owner.orgId }),
        ],
    ] as [
        string,
        "admin" | "owner",
        (t: Awaited<ReturnType<typeof invited>>) => Promise<Response>,
    ][])
        it(`end when the person ${what}, and nobody else's do`, async () => {
            const t = await invited(role);
            await expectStatus(await end(t), 200);
            expect(await t.open()).toEqual(OTHERS);
            await expectStatus(await t.join(t.guests.eve, t.ids.eve), 400);
            await expectStatus(await t.join(t.guests.ann, t.ids.ann), 200);
            await expectStatus(await t.join(t.guests.owner, t.ids.owner), 200);
            // They do not come back with the person.
            if (what === "became a member") await expectStatus(await t.setRole("admin"), 200);
            else await t.accept(t.eve, "admin");
            await expectStatus(await t.join(t.guests.eve, t.ids.eve), 400);
        });

    it("end when an owner becomes an admin, if they invite an owner", async () => {
        const t = await invited("owner");
        const boss = await t.x.signUp("next-boss@example.com");
        const id = await t.send(t.eve, boss, "owner");
        await expectStatus(await t.setRole("admin"), 200);
        expect(await t.open()).toEqual([OTHERS[0], "guest-of-eve@example.com", OTHERS[1]]);
        await expectStatus(await t.join(boss, id), 400);
        await expectStatus(await t.join(t.guests.eve, t.ids.eve), 200);
    });

    it("are refused when the person went before invitations ended with them", async () => {
        const t = await invited("admin");
        await t.x.db.delete(member).where(eq(member.id, t.eveId));
        const look = await t.guests.eve.raw(
            `/api/auth/organization/get-invitation?id=${t.ids.eve}`,
        );
        await expectStatus(look, 400);
        await expectStatus(await t.join(t.guests.eve, t.ids.eve), 400);
        expect(await t.open()).toEqual(OTHERS);
    });

    it("do not stand in the way of a new one", async () => {
        const t = await invited("admin");
        await t.x.db.delete(member).where(eq(member.id, t.eveId));
        const id = await t.send(t.ann, t.guests.eve);
        await expectStatus(await t.join(t.guests.eve, id), 200);
    });

    it("stay as they are when an admin tries to send one for an owner again", async () => {
        const t = await invited("admin");
        const boss = await t.x.signUp("next-boss@example.com");
        const id = await t.send(t.owner, boss, "owner");
        const again = await t.ann.raw("/api/auth/organization/invite-member", {
            email: boss.email,
            role: "member",
            organizationId: t.owner.orgId,
            resend: true,
        });
        await expectStatus(again, 403);
        await expectStatus(await t.join(boss, id), 200);
    });

    it("stay open when somebody else sent them again", async () => {
        const t = await invited("admin");
        const again = await t.ann.raw("/api/auth/organization/invite-member", {
            email: t.guests.eve.email,
            role: "member",
            organizationId: t.owner.orgId,
            resend: true,
        });
        await expectStatus(again, 200);
        await expectStatus(await t.remove(), 200);
        await expectStatus(await t.join(t.guests.eve, t.ids.eve), 200);
    });
});
