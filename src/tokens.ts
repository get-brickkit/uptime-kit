import { createHash, randomBytes } from "node:crypto";
import { TOKEN_PREFIX } from "./protocol";

export const newToken = () => TOKEN_PREFIX + randomBytes(32).toString("base64url");
/** A token is 32 random bytes, so a fast hash is enough: there is nothing to guess. */
export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
