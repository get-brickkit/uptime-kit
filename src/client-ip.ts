import { isIP } from "node:net";
import { isRefusedAddress } from "./ssrf";

/**
 * The visitor's address, for limits per visitor. A proxy connects from a private address and adds the address it saw
 * at the end of `x-forwarded-for`. A visitor who connects from a public address could write anything there.
 */
export const clientIp = ({ request, peer }: { request: Request; peer?: string | undefined }) => {
    if (peer !== undefined && !isRefusedAddress(peer)) return peer;
    const seen = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
    return seen && isIP(seen) ? seen : peer;
};
