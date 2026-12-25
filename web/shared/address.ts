/**
 * Whether a secret saved for `saved` may be sent to `next`. Scheme, host and port name a server. An address that is
 * itself a secret names one receiver by its path, and on a shared host another path is someone else's, so there
 * `whole` compares all of it.
 */
export function samePlace(saved: string, next: string, whole = false): boolean {
    const place = (address: string) => {
        if (!URL.canParse(address)) return address;
        const { protocol, host, pathname, search } = new URL(address);
        return `${protocol}//${host}${whole ? pathname + search : ""}`;
    };
    return place(saved) === place(next);
}
