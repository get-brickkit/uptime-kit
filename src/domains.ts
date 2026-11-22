import { randomBytes } from "node:crypto";
import { resolveTxt } from "node:dns/promises";

/** The TXT record name that proves control of a custom domain. */
export const txtName = (domain: string) => `_uptime-kit.${domain}`;

export const newDomainToken = () => `uptime-kit-verify=${randomBytes(16).toString("hex")}`;

const LABELS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * A custom domain as stored: lower case, no trailing dot. Null when it is not a public host name,
 * or when it is the app's own host or under it, which no customer may claim.
 */
export function normalizeDomain(raw: string, appHost: string): string | null {
    const domain = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!LABELS.test(domain)) return null;
    const own = appHost.toLowerCase();
    return domain === own || domain.endsWith(`.${own}`) ? null : domain;
}

/** Looks up TXT records; a name with none answers an empty list, not an error. */
export type TxtLookup = (name: string) => Promise<string[][]>;

export const defaultTxt: TxtLookup = (name) =>
    resolveTxt(name).catch((e: { code?: string }) => {
        if (e.code === "ENODATA" || e.code === "ENOTFOUND") return [];
        throw e;
    });

/** Whether one of the records holds the token. A long record arrives in chunks, joined here. */
export const hasToken = (records: string[][], token: string) =>
    records.some((chunks) => chunks.join("").trim() === token);
