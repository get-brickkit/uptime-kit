import { describe, expect, it } from "bun:test";
import { Html } from "foldkit";
import { Option } from "effect";
import { DOCS, docBySlug } from "../web/docs";
import { SESSION, emptyModel, screenOf, view, type ModelType } from "../web/app";
import { AppRoute, needsAccount, urlToRoute } from "../web/route";
import { CHANNEL_KINDS } from "../web/shared/channel-kinds";

const url = (pathname: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.none(),
});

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

const out = (route: AppRoute): ModelType => ({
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
});

describe("docs", () => {
    it("are public routes", () => {
        expect(urlToRoute(url("/docs"))._tag).toBe("Docs");
        expect(urlToRoute(url("/docs/monitors"))).toMatchObject({ _tag: "Doc", slug: "monitors" });
        expect(needsAccount(AppRoute.Docs())).toBe(false);
        expect(needsAccount(AppRoute.Doc({ slug: "monitors" }))).toBe(false);
        expect(screenOf(out(AppRoute.Doc({ slug: "monitors" })))).toBe("Doc");
    });

    it("list every page in the index", () => {
        const { title, text } = textOf(out(AppRoute.Docs()));
        expect(title).toBe("Docs · Wakebird");
        for (const d of DOCS) expect(text).toContain(d.title);
    });

    it("give each page its own title and heading", () => {
        for (const d of DOCS) {
            const page = textOf(out(AppRoute.Doc({ slug: d.slug })));
            expect(page.title).toBe(`${d.title} · Wakebird Docs`);
            expect(page.text).toContain(d.summary);
        }
        expect(new Set(DOCS.map((d) => d.slug)).size).toBe(DOCS.length);
    });

    it("answer an unknown page as not found", () => {
        expect(docBySlug("nagios")).toBeUndefined();
        expect(textOf(out(AppRoute.Doc({ slug: "nagios" }))).text).toContain("Page not found");
    });

    it("link only to pages that exist", () => {
        const slugs = new Set(DOCS.map((d) => d.slug));
        for (const d of DOCS)
            for (const [, slug] of d.md.matchAll(/\]\(\/docs\/([a-z-]+)\)/g))
                expect(slugs.has(slug!)).toBe(true);
    });

    it("name every channel kind and tool", () => {
        const alerts = docBySlug("alerts")!.md;
        expect(alerts.match(/^\| [^|]+ \| [^|]+ \|$/gm)!.length - 2).toBe(CHANNEL_KINDS.length);
        const mcp = docBySlug("mcp")!.md;
        for (const tool of ["list_monitors", "setup_monitoring", "import_config", "recent_changes"])
            expect(mcp).toContain(tool);
        expect(mcp).toContain(
            "claude mcp add --transport http wakebird https://uptime.example.com/mcp",
        );
    });

    it("warn about what survives a new link, and a person who was removed", () => {
        expect(docBySlug("sign-in")!.md).toContain(
            "If someone else made your account or knows its password, reset the password first.",
        );
        for (const slug of ["sign-in", "teams"])
            expect(docBySlug(slug)!.md).toContain("check the pending invitations");
    });

    it("are linked from the bar and the footer", () => {
        const text = textOf(out(AppRoute.Guides())).text;
        expect(text.match(/Docs/g)!.length).toBeGreaterThanOrEqual(2);
    });
});
