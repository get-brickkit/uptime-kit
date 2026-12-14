import { randomBytes } from "node:crypto";
import { resolveTxt } from "node:dns/promises";

export const txtName = (domain: string) => `_uptime-kit.${domain}`;

export const newDomainToken = () => `uptime-kit-verify=${randomBytes(16).toString("hex")}`;

const LABELS = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function normalizeDomain(raw: string, appHost: string): string | null {
    const domain = raw.trim().toLowerCase().replace(/\.$/, "");
    if (!LABELS.test(domain)) return null;
    const own = appHost.toLowerCase();
    return domain === own || domain.endsWith(`.${own}`) ? null : domain;
}

export type TxtLookup = (name: string) => Promise<string[][]>;

export const defaultTxt: TxtLookup = (name) =>
    resolveTxt(name).catch((e: { code?: string }) => {
        if (e.code === "ENODATA" || e.code === "ENOTFOUND") return [];
        throw e;
    });

/** Whether one of the records holds the token. A long record arrives in chunks, joined here. */
export const hasToken = (records: string[][], token: string) =>
    records.some((chunks) => chunks.join("").trim() === token);
