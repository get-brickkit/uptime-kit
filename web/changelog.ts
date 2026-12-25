/// <reference types="vite/client" />
// A text file, not server code: the page is made from the same file as the release notes.
// oxlint-disable-next-line brick/no-server-in-client
import source from "../CHANGELOG.md?raw";

export interface Release {
    version: string;
    date: string | undefined;
    notes: string;
}

// The version is read as .github/workflows/release.yml reads it. A heading without one, such as "Unreleased", is left out.
export const parseChangelog = (markdown: string): Release[] =>
    markdown
        .split(/^## /m)
        .slice(1)
        .flatMap((section) => {
            const [heading = "", ...notes] = section.split("\n");
            const version = /^v?(\d[0-9A-Za-z.+-]*)/.exec(heading)?.[1];
            const date = /\((\d{4}-\d{2}-\d{2})\)/.exec(heading)?.[1];
            return version ? [{ version, date, notes: notes.join("\n").trim() }] : [];
        });

export const RELEASES = parseChangelog(source);
