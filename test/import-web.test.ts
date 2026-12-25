import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { Option } from "effect";
import { GUIDES, guideBySlug, guideMarkdown } from "../web/guides";
import { Message, SESSION, emptyModel, screenOf, update, view, type ModelType } from "../web/app";
import { AppRoute, needsAccount, urlToRoute } from "../web/route";
import type { ImportPreview, ImportReport } from "../web/schemas";

const url = (pathname: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.none(),
});
const names = (r: { commands?: readonly { name: string }[] }) =>
    r.commands?.map((c) => c.name) ?? [];

const textOf = (model: ModelType): { title: string; text: string } => {
    const doc = view(model, Html.inertHtml as never);
    const out: string[] = [];
    const walk = (n: any) => {
        if (!n) return;
        if (typeof n.text === "string") out.push(n.text);
        for (const c of n.children ?? []) walk(c);
    };
    walk(doc.body);
    return { title: doc.title, text: out.join("\n") };
};

const out = (route: AppRoute, extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(route, 0),
    session: SESSION.SignedOut,
    instance: {
        edition: "cloud",
        signUpOpen: true,
        setupNeeded: false,
        appUrl: "https://app.test",
        domainSlug: null,
        passwordSignIn: true,
        providers: [],
    },
    ...extra,
});
const owner = (extra: Partial<ModelType> = {}): ModelType => ({
    ...emptyModel(AppRoute.Import(), 0),
    session: SESSION.SignedIn,
    user: { id: "u", email: "a@b.co", name: "a" },
    workspace: { userId: "u", org: { id: "o", name: "Acme" }, role: "owner", orgs: [], mail: true },
    ...extra,
});

const PREVIEW: ImportPreview = {
    token: "tok",
    source: "gatus",
    counts: { monitors: 2, channels: 1, pages: 0, windows: 1, historyDays: 0 },
    monitors: [
        { name: "web", type: "http", target: "https://example.org", group: "core" },
        { name: "db", type: "tcp", target: "", group: "" },
    ],
    channels: [{ name: "Slack", kind: "slack" }],
    pages: [],
    windows: [{ title: "Maintenance", kind: "weekly" }],
    warnings: ["The discord alert uses a placeholder."],
    skipped: [{ kind: "monitor", name: "broker", reason: "ssh endpoints are not supported" }],
};
const REPORT: ImportReport = {
    created: { monitors: 2, channels: 1, pages: 0, windows: 1 },
    skipped: [],
    errors: [{ kind: "channel", name: "Discord", error: "Not a URL" }],
    warnings: [],
    pushUrls: [{ name: "job", url: "https://app.test/api/push/abc" }],
    domains: [],
};

describe("guides", () => {
    it("are public routes, and the import page needs an account", () => {
        expect(urlToRoute(url("/guides"))._tag).toBe("Guides");
        expect(urlToRoute(url("/guides/gatus"))).toMatchObject({ _tag: "Guide", slug: "gatus" });
        expect(urlToRoute(url("/import"))._tag).toBe("Import");
        expect(needsAccount(AppRoute.Import())).toBe(true);
        expect(needsAccount(AppRoute.Guides())).toBe(false);
        expect(screenOf(out(AppRoute.Import()))).toBe("signIn");
        expect(screenOf(out(AppRoute.Guide({ slug: "gatus" })))).toBe("Guide");
    });

    it("start without loading anything but the session, and need no account", () => {
        const model = out(AppRoute.Guides(), { session: SESSION.Loading });
        expect(screenOf(model)).toBe("Guides");
        expect(textOf(model).text).toContain("From Uptime Kuma");
    });

    it("list the three tools in the index, each linking to its guide", () => {
        const { text } = textOf(out(AppRoute.Guides()));
        for (const g of GUIDES) expect(text).toContain(`From ${g.name}`);
        expect(GUIDES.map((g) => g.slug)).toEqual(["uptime-kuma", "gatus", "checkmate"]);
    });

    it("say how to export, what does not carry over and how to point a domain, in every guide", () => {
        for (const g of GUIDES) {
            const page = textOf(out(AppRoute.Guide({ slug: g.slug })));
            page.text += guideMarkdown(g);
            expect(page.title).toBe(`Switch from ${g.name} · Wakebird`);
            for (const heading of [
                "Why switch",
                "How it maps",
                `Export from ${g.name}`,
                "Import into Wakebird",
                "What carries over",
                "What does not",
                "Your status page's own address",
                "Or ask your agent",
            ])
                expect(page.text).toContain(heading);
            expect(page.text).toContain("Not available");
            expect(page.text).toContain("TXT record");
            expect(page.text).toContain("import_config");
        }
    });

    it("carry each tool's exact export steps", () => {
        const text = (slug: string) => guideMarkdown(guideBySlug(slug)!);
        expect(text("uptime-kuma")).toContain("Settings, then Backup, then Export");
        expect(text("uptime-kuma")).toContain("docker cp uptime-kuma:/app/data/kuma.db .");
        expect(text("gatus")).toContain("config.yaml");
        expect(text("gatus")).toContain("Suites, domain expiry");
        expect(text("checkmate")).toContain("/api/v1/monitors/export/json");
        expect(text("checkmate")).toContain("Docker, PageSpeed, hardware agents");
        expect(text("uptime-kuma")).toContain("Docker, Steam and GameDig");
    });

    it("answer an unknown guide as not found", () => {
        expect(textOf(out(AppRoute.Guide({ slug: "nagios" }))).text).toContain("Page not found");
    });

    it("are linked from the landing page's bar and footer, and a self-hosted server keeps them without a sign-up link", () => {
        const landing = textOf(out(AppRoute.Home())).text;
        expect(landing).toContain("From Uptime Kuma");
        expect(landing).toContain("From Gatus");
        expect(landing).toContain("From Checkmate");
        expect(landing).toContain("Self-host it");
        expect(landing).not.toContain("Create account");
        const self = out(AppRoute.Guides(), {
            instance: {
                edition: "self-hosted",
                signUpOpen: false,
                setupNeeded: false,
                appUrl: "https://s",
                domainSlug: null,
                passwordSignIn: true,
                providers: [],
            },
        });
        expect(screenOf(self)).toBe("Guides");
        const text = textOf(self).text;
        expect(text).toContain("Sign in");
        expect(text).not.toContain("Create account");
        expect(text).not.toContain("Self-host it");
    });
});

describe("sample status page", () => {
    it("is open to anyone at /demo, says it is made up, and is linked from the landing page", () => {
        const route = urlToRoute(url("/demo"));
        expect(route._tag).toBe("Demo");
        expect(needsAccount(route)).toBe(false);
        const page = textOf(out(route));
        expect(page.title).toBe("Sample status page · Wakebird");
        expect(page.text).toContain("A sample page with made-up data.");
        expect(page.text).toContain("Acme Cloud status");
        expect(page.text).toContain("99.71% uptime");
        expect(page.text).not.toContain("Subscribe with RSS");
        expect(textOf(out(AppRoute.Home())).text).toContain("See a sample status page");
    });
});

describe("import page", () => {
    it("starts on Uptime Kuma, and changing the tool forgets the last file's preview", () => {
        const m = owner({ importPreview: PREVIEW, fields: { "import.text": "x" } });
        const r = update(m, Message.ClickedImportSource({ source: "gatus" }));
        expect(r.model.importPreview).toBeNull();
        expect(r.model.fields).toEqual({ "import.source": "gatus" });
        const page = textOf(owner()).text;
        expect(page).toContain("Uptime Kuma");
        expect(page).toContain("Settings > Backup > Export");
    });

    it("reads the file on the server: busy while it works, the sent password forgotten, a failure shown in place", () => {
        const m = owner({
            fields: {
                "import.source": "checkmate",
                "import.url": " https://c.example.com ",
                "import.email": "me@x.co",
                "import.password": "secret-pass",
            },
        });
        const r = update(m, Message.SubmittedImportPreview());
        expect(names(r)).toEqual(["PreviewImport"]);
        expect(r.commands![0]).toMatchObject({
            args: {
                source: "checkmate",
                baseUrl: "https://c.example.com",
                email: "me@x.co",
                password: "secret-pass",
                text: "",
            },
        });
        expect(r.model.busy).toContain("import:preview");
        expect(r.model.fields["import.password"]).toBeUndefined();
        const failed = update(
            r.model,
            Message.FailedRequest({
                scope: "import:preview",
                error: "no monitors",
                unauthorized: false,
            }),
        );
        expect(failed.model.busy).not.toContain("import:preview");
        expect(textOf(failed.model).text).toContain("no monitors");
    });

    it("asks for the email and password of a live Checkmate pull before sending anything", () => {
        const r = update(
            owner({
                fields: { "import.source": "checkmate", "import.url": "https://c.example.com" },
            }),
            Message.SubmittedImportPreview(),
        );
        expect(names(r)).toEqual([]);
        expect(r.model.errors["import:preview"]).toMatch(/email and password/);
    });

    it("sends pasted text as text, and nothing else with it", () => {
        const r = update(
            owner({ fields: { "import.source": "gatus", "import.text": " endpoints: [] " } }),
            Message.SubmittedImportPreview(),
        );
        expect(r.commands![0]).toMatchObject({
            args: { source: "gatus", text: "endpoints: []", baseUrl: "", password: "" },
        });
    });

    it("shows the preview with counts, warnings and what is left out, and applies it by token", () => {
        const loaded = update(
            owner({ busy: ["import:preview"] }),
            Message.LoadedImportPreview({ preview: PREVIEW }),
        ).model;
        expect(loaded.busy).toEqual([]);
        const text = textOf(loaded).text;
        for (const word of [
            "Ready to import",
            "2 monitors, 1 notification channels",
            "The discord alert uses a placeholder.",
            "Left out (1)",
            "1 monitor: ",
            "ssh endpoints are not supported",
            "broker",
            "Nothing has been created yet",
        ])
            expect(text).toContain(word);
        const applied = update(loaded, Message.ClickedImportApply());
        expect(applied.commands![0]).toMatchObject({ name: "ApplyImport", args: { token: "tok" } });
        expect(applied.model.busy).toContain("import:apply");
    });

    it("names everything that is left out and every warning before the monitors, also when there are many", () => {
        const skipped = Array.from({ length: 150 }, (_, i) => ({
            kind: "monitor",
            name: `box-${i}`,
            reason: i % 2 ? "docker monitors are not supported" : "MQTT monitors are not supported",
        }));
        const warnings = Array.from({ length: 150 }, (_, i) => `Warning ${i}`);
        const { text } = textOf(owner({ importPreview: { ...PREVIEW, skipped, warnings } }));
        expect(text).toContain("Left out (150)");
        expect(text.match(/75 monitors: /g)).toHaveLength(2);
        expect(text).toContain("box-149");
        expect(text).toContain("Warning 149");
        expect(text.indexOf("box-149")).toBeLessThan(text.indexOf("https://example.org"));
        expect(text.indexOf("Warning 149")).toBeLessThan(text.indexOf("https://example.org"));
    });

    it("tells a member that only owners and admins can import", () => {
        const member = owner({
            importPreview: PREVIEW,
            workspace: {
                userId: "u",
                org: { id: "o", name: "Acme" },
                role: "member",
                orgs: [],
                mail: true,
            },
        });
        expect(textOf(member).text).toContain("Only an owner or admin can import");
    });

    it("ends with the report: what was made, what failed, the push URLs, and reloads the monitors", () => {
        const r = update(
            owner({ importPreview: PREVIEW, busy: ["import:apply"] }),
            Message.LoadedImportReport({ report: REPORT }),
        );
        expect(r.model.importPreview).toBeNull();
        expect(r.model.busy).toEqual([]);
        expect(names(r)).toContain("LoadMonitors");
        const text = textOf(r.model).text;
        expect(text).toContain("Import finished");
        expect(text).toContain("Created 2 monitors, 1 channels");
        expect(text).toContain("Discord (channel): Not a URL");
        expect(text).toContain("https://app.test/api/push/abc");
        const again = update(r.model, Message.ClickedImportAgain());
        expect(again.model.importReport).toBeNull();
    });

    it("is in the sidebar", () => {
        expect(textOf(owner()).text).toContain("Import");
    });
});
