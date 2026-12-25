/** The kinds of public status page a monitor can follow, by the name a person knows them by. */
export const PAGE_KINDS = {
    statuspage: "Atlassian Statuspage",
    instatus: "Instatus",
    wakebird: "Wakebird",
} as const;
export type PageKind = keyof typeof PAGE_KINDS;

export const READABLE_KINDS = "Atlassian Statuspage, Instatus and Wakebird";

/** A page is asked no more often than this, however many monitors of a team follow it. */
export const ASK_EVERY_SEC = 60;

export const MAX_FOLLOWED = 100;

/** How the reason starts when the page gave no answer, which says nothing about the service itself. */
export const UNREADABLE = "Cannot read the status page";
export const isUnreadable = (reason: string | null | undefined): boolean =>
    reason?.startsWith(UNREADABLE) ?? false;
