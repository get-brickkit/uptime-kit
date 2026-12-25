import { describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { Html } from "foldkit";
import { Message, SESSION, emptyModel, update, type ModelType } from "../web/app";
import { channelFields, channelPayload, removeKey } from "../web/forms";
import { AppRoute } from "../web/route";
import type { Channel } from "../web/schemas";
import { CHANNEL_KINDS, CHANNEL_SPECS, type ChannelKind } from "../web/shared/channel-kinds";
import { notifications } from "../web/view/admin";
import { maskConfig, normalizeConfig } from "../src/channels";
import { Mailer, notifierLayer } from "../src/notify";
import { channels } from "../src/schema";
import { hasDatabase } from "./db";
import { crudOf, expectStatus, fakeNet, open } from "./helpers";

const SECRET = "OLD-SECRET-VALUE";
const OLD = "https://old.example.test";
const EVIL = "https://evil.example.test";

/** What a channel of this kind holds: all it requires, and its first optional secret. */
function storedConfig(kind: ChannelKind) {
    const { fields } = CHANNEL_SPECS[kind];
    const optional = fields.find((f) => f.secret && !f.required);
    const value = ({ name, input, secret }: (typeof fields)[number]) =>
        input === "url"
            ? `${OLD}/${name}`
            : input === "email"
              ? "ops@example.test"
              : name === "headers"
                ? `Authorization: ${SECRET}`
                : secret
                  ? SECRET
                  : name;
    const input = Object.fromEntries(
        fields
            .filter((f) => (f.required && f.fallback === undefined) || f === optional)
            .map((f) => [f.name, value(f)]),
    );
    const made = normalizeConfig(kind, input);
    expect([kind, made.problem]).toEqual([kind, null]);
    return made.config!;
}

/** The channel as the browser gets it. */
const shown = (kind: ChannelKind, config: Record<string, string>): Channel => ({
    id: "c1",
    name: "On call",
    kind,
    config: maskConfig(config),
    sendOnRecovery: false,
});

const page = (c: Channel, extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(AppRoute.Notifications(), 0),
    session: SESSION.SignedIn,
    adminLoaded: true,
    channels: [c],
    ...extra,
});
const opened = (c: Channel, typed: Record<string, string> = {}): ModelType =>
    Object.entries(typed).reduce(
        (m, [name, value]) =>
            update(m, Message.UpdatedField({ key: `channelset.${name}`, value })).model,
        update(page(c), Message.ClickedEditChannel({ id: c.id })).model,
    );
const save = (m: ModelType, test = false) =>
    update(m, Message.SubmittedChannelSettings({ id: "c1", test }));
const names = (r: { commands?: readonly { name: string }[] }) =>
    r.commands?.map((c) => c.name) ?? [];

const drawn = (m: ModelType) => JSON.stringify(notifications(Html.inertHtml as never, m));

const sent = (c: Channel, typed: Record<string, string> = {}) => {
    const built = channelPayload(opened(c, typed).fields, c);
    if (!built.ok) throw new Error(built.error);
    return (built.value as { data: { config: Record<string, string | null> } }).data.config;
};

const ntfy = shown("ntfy", { server: OLD, topic: "ops", token: SECRET, priority: "4" });
const hook = shown("webhook", {
    url: `${OLD}/hook`,
    headers: `Authorization: ${SECRET}`,
    bodyTemplate: '{"a": 1}',
    secret: `whsec_${SECRET}`,
});

describe("the channel edit form", () => {
    for (const kind of CHANNEL_KINDS)
        it(`${kind}: opens with what is saved, has no secret in it, and changes nothing when saved as it is`, () => {
            const config = storedConfig(kind);
            const c = shown(kind, config);
            const m = opened(c);
            expect(m.editing).toBe("c1");
            expect(JSON.stringify(m.fields)).not.toContain(SECRET);
            expect(drawn(m)).not.toContain(SECRET);

            const built = channelPayload(m.fields, c);
            expect(built).toMatchObject({
                ok: true,
                value: { id: "c1", data: { name: "On call", sendOnRecovery: false } },
            });
            const { data } = (built as any).value;
            expect("kind" in data).toBe(false);
            expect(normalizeConfig(kind, data.config, config)).toEqual({ config, problem: null });
        });

    it("does not take over what is typed in the add form, nor leave its own behind", () => {
        const add = update(page(ntfy), Message.ClickedAddChannel({ kind: "slack" })).model;
        const draft = update(add, Message.UpdatedField({ key: "channel.name", value: "draft" }));
        const m = update(draft.model, Message.ClickedEditChannel({ id: "c1" })).model;
        expect(m.fields).toMatchObject({ "channel.name": "draft", "channelset.name": "On call" });

        const typed = update(
            m,
            Message.UpdatedField({ key: "channelset.token", value: "half" }),
        ).model;
        const closed = update(typed, Message.ClickedCancelEdit()).model;
        expect(closed.editing).toBeNull();
        const again = update(closed, Message.ClickedEditChannel({ id: "c1" })).model;
        expect(again.fields["channelset.token"]).toBeUndefined();
    });

    it("leaves out an empty secret, and takes one away only when asked", () => {
        expect("token" in sent(ntfy)).toBe(false);
        expect(sent(ntfy, { "remove.token": "yes" }).token).toBeNull();
        expect(sent(ntfy, { "remove.token": "yes", token: "new" }).token).toBe("new");
        expect(sent(hook, { "remove.secret": "yes" }).secret).toBeNull();
        expect(removeKey("token")).toBe("channelset.remove.token");
    });

    it("sends the address and what changed, and leaves the rest to the server", () => {
        expect(sent(ntfy)).toEqual({ server: OLD });
        expect(sent(ntfy, { topic: "new" })).toEqual({ server: OLD, topic: "new" });
    });

    it("takes a public setting away when its field is emptied, and still asks for a required one", () => {
        expect(sent(hook, { bodyTemplate: "" }).bodyTemplate).toBeNull();
        expect(sent(ntfy, { server: "" }).server).toBeNull();
        const m = opened(ntfy, { topic: " " });
        expect(channelPayload(m.fields, ntfy)).toEqual({ ok: false, error: "Topic is required" });
    });

    it("says before saving which secrets a new address needs again", () => {
        const before = drawn(opened(ntfy));
        expect(before).toContain("Leave this empty to keep it");
        expect(before).toContain("Without a login (user:password@), which is never sent");
        expect(before).not.toContain("Another server");

        const moved = drawn(opened(ntfy, { server: EVIL }));
        expect(moved).toContain(
            "Another server: type the access token again. What is saved is not sent there.",
        );
        expect(moved).toContain("The server address changed, so enter this again or remove it.");
        for (const typed of <Record<string, string>[]>[
            { server: `${OLD}/other-path` },
            { server: EVIL, token: "new" },
            { server: EVIL, "remove.token": "yes" },
        ])
            expect(drawn(opened(ntfy, typed))).not.toContain("Another server");

        const hooked = drawn(opened(hook, { url: `${OLD}/new` }));
        expect(hooked).toContain("Another address: type the extra headers again.");
        expect(hooked).toContain("the signing secret cannot move there");
    });

    it("an emptied server is the default one, so a saved token is asked for again", () => {
        expect(drawn(opened(ntfy, { server: "" }))).toContain("Another server");
        const saved = { server: OLD, topic: "ops", token: SECRET, priority: "4" };
        expect(normalizeConfig("ntfy", { server: null }, saved).problem).toContain("again");
        expect(normalizeConfig("ntfy", { server: null, token: null }, saved).config).toEqual({
            server: "https://ntfy.sh",
            topic: "ops",
            priority: "4",
        });
    });

    for (const [way, saved, words] of [
        ["a key", { key: SECRET, tag: "ops" }, "configuration key"],
        [
            "a list of URLs",
            { urls: `json://one.test/${SECRET}\njson://two.test/${SECRET}` },
            "Apprise URLs",
        ],
    ] as const)
        it(`apprise with ${way}: kept as it is, asked again for a new server, only the login removable`, () => {
            const config = { server: OLD, ...saved, login: `me:${SECRET}` };
            const c = shown("apprise", config);
            expect(normalizeConfig("apprise", sent(c), config)).toEqual({ config, problem: null });
            expect(drawn(opened(c)).match(/Remove the saved [a-zA-Z ]+/g)).toEqual([
                "Remove the saved login",
            ]);
            const moved = drawn(opened(c, { server: EVIL }));
            expect(moved).toContain(`Another server: type the ${words} and the login again.`);
            expect(moved).toContain("The server address changed, so enter this again.");
            expect(
                normalizeConfig("apprise", sent(c, { server: EVIL }), config).problem,
            ).toStartWith(`Enter the ${words} and the login again`);
        });

    it("apprise: typing the other way to send replaces the saved one, also on a new server", () => {
        const config = { server: OLD, key: SECRET };
        const c = shown("apprise", config);
        const typed = { server: EVIL, urls: "ntfy://topic" };
        const switched = drawn(opened(c, typed));
        expect(switched).toContain("Removed when you save.");
        expect(switched).not.toContain("Another server");
        expect(normalizeConfig("apprise", sent(c, typed), config).config).toEqual({
            server: EVIL,
            urls: "ntfy://topic",
        });
    });

    it("apprise: typing URLs drops the saved key with its tag, and typing a key keeps the tag", () => {
        const config = { server: OLD, key: SECRET, tag: "ops" };
        const c = shown("apprise", config);
        const save = (typed: Record<string, string>) =>
            normalizeConfig("apprise", sent(c, typed), config);
        expect(save({ urls: "ntfy://topic" })).toEqual({
            config: { server: OLD, urls: "ntfy://topic" },
            problem: null,
        });
        expect(save({ key: "other" }).config).toEqual({ server: OLD, key: "other", tag: "ops" });
        expect(save({ tag: "" }).config).toEqual({ server: OLD, key: SECRET });
        // A tag typed together with URLs is not dropped in silence.
        expect(save({ urls: "ntfy://topic", tag: "new" }).problem).toContain("tag");
    });

    it("keeps what was typed when the save fails, and shows the error", () => {
        const m = save(opened(ntfy, { token: "typed" })).model;
        expect(m.busy).toEqual(["channelset:c1"]);
        const failed = update(
            m,
            Message.FailedRequest({
                scope: "channelset:c1",
                error: "The address was refused",
                unauthorized: false,
            }),
        ).model;
        expect([failed.editing, failed.fields["channelset.token"], failed.busy]).toEqual([
            "c1",
            "typed",
            [],
        ]);
        expect(drawn(failed)).toContain("The address was refused");
    });

    it("tests only after the save went through", () => {
        const pressed = save(opened(ntfy), true);
        expect(names(pressed)).toEqual(["RunMutation"]);
        const { op, scope } = pressed.commands![0]!.args as { op: string; scope: string };
        const done = update(pressed.model, Message.SucceededMutation({ op, scope }));
        expect(names(done)).toEqual(["LoadWorkspace", "LoadMonitors", "LoadAdmin", "TestChannel"]);
        expect(done.model).toMatchObject({ editing: null, busy: ["test:c1"] });
        expect(Object.keys(done.model.fields)).toEqual([]);

        const plain = save(opened(ntfy));
        const args = plain.commands![0]!.args as { op: string; scope: string };
        const saved = update(plain.model, Message.SucceededMutation(args));
        expect(names(saved)).not.toContain("TestChannel");
    });

    it("knows of a signing secret made a moment ago", () => {
        const made = update(page(hook), Message.CreatedChannelSecret({ name: "n", secret: "s" }));
        expect(names(made)).toEqual(["LoadAdmin"]);
    });

    it("a late answer does not close or empty the form of another channel", () => {
        const other = { ...ntfy, id: "c2", name: "Second" };
        const m = save({ ...opened(ntfy), channels: [ntfy, other] }).model;
        const second = update(m, Message.ClickedEditChannel({ id: "c2" })).model;
        const late = update(
            second,
            Message.SucceededMutation({ op: "updateChannel", scope: "channelset:c1" }),
        ).model;
        expect([late.editing, late.fields["channelset.name"]]).toEqual(["c2", "Second"]);
        const monitor = Message.SucceededMutation({ op: "updateMonitor", scope: "form:list" });
        expect(update(second, monitor).model.editing).toBe("c2");
    });

    it("opens on what was saved, before the list has loaded again", () => {
        const m = save(opened(ntfy, { name: "New name" })).model;
        const answer = { ...ntfy, name: "New name", config: { ...ntfy.config, priority: "5" } };
        for (const op of ["updateChannel", "saveAndTestChannel"]) {
            const done = update(
                m,
                Message.SucceededMutation({ op, scope: "channelset:c1", answer }),
            ).model;
            expect(done.editing).toBeNull();
            const again = update(done, Message.ClickedEditChannel({ id: "c1" })).model;
            expect(again.fields).toMatchObject({
                "channelset.name": "New name",
                "channelset.priority": "5",
            });
        }
    });

    it("does not open again on the old values while it still saves", () => {
        const closed = update(save(opened(ntfy)).model, Message.ClickedCancelEdit()).model;
        const early = update(closed, Message.ClickedEditChannel({ id: "c1" })).model;
        expect(early.editing).toBeNull();
        const done = Message.SucceededMutation({ op: "updateChannel", scope: "channelset:c1" });
        const later = update(update(early, done).model, Message.ClickedEditChannel({ id: "c1" }));
        expect(later.model.editing).toBe("c1");
    });
});

describe.skipIf(!hasDatabase)("saving the channel edit form", () => {
    async function app() {
        const seen: { url: string; headers: Record<string, string> }[] = [];
        const x = await open({
            notifier: notifierLayer(
                fakeNet({}, () => true),
                async (_net, url, o) => {
                    seen.push({ url, headers: o.headers! });
                    return { status: 200 };
                },
            ).pipe(Layer.provide(Layer.succeed(Mailer, { send: () => Effect.void }))),
        });
        const a = await x.signUp();
        const channel = crudOf(a, "channel");
        const make = async (kind: string, config: Record<string, string>) =>
            (await a.call("/api/uptime/channel", { name: "c", kind, config })).id as string;
        const stored = async (id: string) =>
            (await x.rows(channels)).find((c: any) => c.id === id)!.config as Record<
                string,
                string
            >;
        const read = async (id: string) => (await (await channel.get(id)).json()) as Channel;
        /** Opens the form on what the server answers, types, and sends what the form would. */
        const edit = async (id: string, typed: Record<string, string> = {}) => {
            const c = await read(id);
            const fields = Object.fromEntries(
                Object.entries(typed).map(([name, value]) => [`channelset.${name}`, value]),
            );
            const built = channelPayload({ ...channelFields(c), ...fields }, c);
            if (!built.ok) throw new Error(built.error);
            return channel.update(id, built.value.data);
        };
        const test = async (id: string) => {
            seen.length = 0;
            expect(await a.call("/api/uptime/test-channel", { id })).toMatchObject({ ok: true });
            return seen[0]!;
        };
        return { x, a, make, stored, read, edit, test };
    }

    it("a token can be kept, replaced and taken away, and none goes to a new server by itself", async () => {
        const { make, stored, edit, test } = await app();
        const id = await make("ntfy", { server: OLD, topic: "ops", token: SECRET });
        await expectStatus(await edit(id, { priority: "5" }), 200);
        expect(await stored(id)).toMatchObject({ token: SECRET, priority: "5" });

        const refused = await edit(id, { server: EVIL });
        await expectStatus(refused, 400);
        expect(((await refused.json()) as any).message).toStartWith(
            "Enter the access token again: the server address changed.",
        );
        expect(await stored(id)).toMatchObject({ server: OLD, token: SECRET });
        await expectStatus(await edit(id, { server: "" }), 400);

        await expectStatus(await edit(id, { server: EVIL, token: "NEW" }), 200);
        expect((await test(id)).headers).toMatchObject({ authorization: "Bearer NEW" });
        await expectStatus(await edit(id, { "remove.token": "yes" }), 200);
        expect("token" in (await stored(id))).toBe(false);
        expect("authorization" in (await test(id)).headers).toBe(false);
    });

    it("a required secret cannot be taken away", async () => {
        const { a, make, stored } = await app();
        const id = await make("gotify", { server: OLD, appToken: SECRET });
        const response = await crudOf(a, "channel").update(id, { config: { appToken: null } });
        await expectStatus(response, 400);
        expect((await stored(id)).appToken).toBe(SECRET);
    });

    it("a webhook moves without its headers and signing secret once both are removed", async () => {
        const { a, make, stored, edit, test } = await app();
        const id = await make("webhook", {
            url: `${OLD}/hook`,
            headers: `X-Key: ${SECRET}`,
            bodyTemplate: '{"a": 1}',
        });
        await a.call("/api/uptime/rotate-channel-secret", { id });
        const url = `${EVIL}/hook`;
        await expectStatus(await edit(id, { url }), 400);
        await expectStatus(await edit(id, { url, "remove.headers": "yes" }), 400);
        await expectStatus(await edit(id, { url, "remove.secret": "yes" }), 400);
        expect((await stored(id)).url).toBe(`${OLD}/hook`);
        await expectStatus(
            await edit(id, {
                url,
                bodyTemplate: "",
                "remove.headers": "yes",
                "remove.secret": "yes",
            }),
            200,
        );
        expect(await stored(id)).toEqual({ url });
        const request = await test(id);
        expect(request.url).toBe(url);
        expect(JSON.stringify(request)).not.toContain(SECRET);
        expect(request.headers["webhook-signature"]).toBeUndefined();
    });

    it("an old address with a login is shown without it, and any save drops it and keeps the token", async () => {
        const { x, make, stored, read, edit } = await app();
        const id = await make("gotify", { server: OLD, appToken: SECRET });
        const legacy = { ...(await stored(id)), server: "https://me:PASSWORD@old.example.test" };
        await (x.db as any).update(channels).set({ config: legacy }).where(eq(channels.id, id));

        const c = await read(id);
        expect(channelFields(c)["channelset.server"]).toBe(OLD);
        const form = drawn({ ...opened({ ...c, id: "c1" }) });
        expect(form).not.toContain("PASSWORD");
        expect(form).toContain("If one was saved here, saving removes it.");
        await expectStatus(await edit(id, { priority: "8" }), 200);
        expect(await stored(id)).toEqual({ server: OLD, appToken: SECRET, priority: "8" });
    });

    it("another team cannot edit the channel", async () => {
        const { x, make, stored } = await app();
        const id = await make("ntfy", { topic: "ops" });
        const eve = await x.signUp("eve@example.com");
        await expectStatus(
            await crudOf(eve, "channel").update(id, { config: { topic: null } }),
            404,
        );
        expect((await stored(id)).topic).toBe("ops");
    });
});
