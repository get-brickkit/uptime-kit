import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Html } from "foldkit";
import { Option } from "effect";
import { SESSION, emptyModel, screenOf, update, view, type ModelType } from "../web/app";
import { RELEASES, parseChangelog } from "../web/changelog";
import { renderMarkdown } from "../web/markdown";
import { AppRoute, needsAccount, urlToRoute } from "../web/route";

const ROOT = join(import.meta.dir, "..");

const url = (pathname: string, hash?: string) => ({
    protocol: "http:",
    host: "localhost",
    port: Option.none(),
    pathname,
    search: Option.none(),
    hash: Option.fromNullishOr(hash),
});

const shown = (model: ModelType) => {
    const doc = view(model, Html.inertHtml as never);
    const text: string[] = [];
    const walk = (n: any) => {
        if (!n) return;
        if (typeof n.text === "string") text.push(n.text);
        for (const c of n.children ?? []) walk(c);
    };
    walk(doc.body);
    return { title: doc.title, text: text.join("\n") };
};

const visitor = (edition?: "self-hosted"): ModelType => ({
    ...emptyModel(AppRoute.Changelog(), 0),
    session: SESSION.SignedOut,
    instance: edition
        ? {
              edition,
              signUpOpen: false,
              setupNeeded: false,
              appUrl: "https://app.test",
              domainSlug: null,
              passwordSignIn: true,
              providers: [],
          }
        : null,
});

describe("CHANGELOG.md", () => {
    it("has a version and a real date for every release, newest first", () => {
        const headings = RELEASES;
        expect(headings.length).toBeGreaterThanOrEqual(6);
        for (const r of headings) {
            expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
            expect(new Date(r.date!).toISOString().slice(0, 10)).toBe(r.date!);
            expect(r.notes.length).toBeGreaterThan(0);
        }
        const dates = headings.map((r) => r.date!);
        expect(dates).toEqual([...dates].sort().reverse());
        expect(new Set(headings.map((r) => r.version)).size).toBe(headings.length);
    });

    it("leaves out the text for maintainers and an unreleased section", () => {
        const releases = parseChangelog(
            "# Changelog\n\nFor maintainers.\n\n## Unreleased\n\nNot yet.\n\n## 1.1.0 (2027-01-02)\n\nNew.\n",
        );
        expect(releases).toEqual([{ version: "1.1.0", date: "2027-01-02", notes: "New." }]);
    });

    it("is still read by the release workflow", async () => {
        const workflow = await Bun.file(join(ROOT, ".github/workflows/release.yml")).text();
        const version = /version=\$\((sed .+ \| head -n 1)\)/.exec(workflow)![1]!;
        const notes = /(awk '.+' CHANGELOG\.md)/.exec(workflow)![1]!;
        const run = (script: string) =>
            Bun.spawnSync(["bash", "-c", script], { cwd: ROOT }).stdout.toString().trim();
        expect(run(version)).toBe(RELEASES[0]!.version);
        expect(run(notes)).toBe(RELEASES[0]!.notes);
    });

    it("cannot put raw HTML on the page", () => {
        const html = renderMarkdown(
            '<script>alert(1)</script>\n\n### A <img src=x onerror="alert(1)"> heading\n\n[<b>x</b>](/docs "<i>")',
        );
        expect(html).not.toMatch(/<(script|img|b|i)[\s>]/);
        expect(html).toContain("&lt;script&gt;");
    });
});

describe("changelog page", () => {
    it("is a public route", () => {
        expect(urlToRoute(url("/changelog"))._tag).toBe("Changelog");
        expect(needsAccount(AppRoute.Changelog())).toBe(false);
        expect(screenOf(visitor())).toBe("Changelog");
    });

    it("shows every release and marks the newest one", () => {
        const { title, text } = shown(visitor());
        expect(title).toBe("Changelog · Wakebird");
        for (const r of RELEASES) expect(text).toContain(r.version);
        expect(text).toContain("December 14, 2026");
        expect(text.match(/Latest/g)).toHaveLength(1);
    });

    it("does not call an install's own list the latest", () => {
        const { text } = shown(visitor("self-hosted"));
        expect(text).not.toContain("Latest");
        expect(text).toContain("See newer releases");
    });

    it("scrolls to the release in the address", () => {
        const { commands } = update(visitor(), {
            _tag: "ChangedUrl",
            url: url("/changelog", "0.1.2"),
        } as never);
        expect(commands).toEqual([expect.objectContaining({ args: { id: "0.1.2" } })]);
    });

    it("keeps the anchor when a link is followed", () => {
        const { commands } = update(visitor(), {
            _tag: "ClickedLink",
            request: { _tag: "Internal", url: url("/changelog", "0.1.2") },
        } as never);
        expect(commands![0]).toMatchObject({ args: { href: "/changelog#0.1.2" } });
    });

    it("leaves the feed to the server", () => {
        const { commands } = update(visitor(), {
            _tag: "ClickedLink",
            request: { _tag: "Internal", url: url("/changelog.xml") },
        } as never);
        expect(commands![0]).toMatchObject({ name: "LoadHref" });
    });
});

describe("site build", () => {
    it("writes the page's head, the sitemap entry and the feed", async () => {
        const dir = await mkdtemp(join(tmpdir(), "site-"));
        try {
            await Bun.write(join(dir, "dist/index.html"), Bun.file(join(ROOT, "index.html")));
            await Bun.write(join(dir, "site/og.png"), "");
            const built = Bun.spawnSync(["bun", join(ROOT, "site/pages.ts")], { cwd: dir });
            expect(built.stderr.toString()).toBe("");
            const read = (path: string) => Bun.file(join(dir, "dist", path)).text();

            const page = await read("changelog.html");
            expect(page).toContain("<title>Changelog · Wakebird</title>");
            expect(page).toContain('property="og:url" content="https://wakebird.dev/changelog"');
            expect(page).toContain('type="application/rss+xml"');
            expect(await read("index.html")).not.toContain("application/rss+xml");
            expect(await read("sitemap.xml")).toContain(
                "<loc>https://wakebird.dev/changelog</loc>",
            );

            const feed = await read("changelog.xml");
            expect(feed.match(/<item>/g)).toHaveLength(RELEASES.length);
            for (const r of RELEASES)
                expect(feed).toContain(`<link>https://wakebird.dev/changelog#${r.version}</link>`);
            expect(feed).toContain("&lt;h3&gt;");
            expect(feed).not.toContain("<h3>");
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
