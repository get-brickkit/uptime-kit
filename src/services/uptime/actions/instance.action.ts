import { Schema } from "effect";
import { oneOf } from "../shared";
import { EDITIONS, type Kit } from "../kit";

export const addInstance = ({ service, edition, baseURL, appHost, pageForDomain }: Kit) =>
    service.action({
        // Public status pages ask this on every visit, and many visitors share one address during an outage,
        // so a per-address limit would lock them out when the page matters most.
        // oxlint-disable-next-line brick/public-rate-limit
        name: "instance",
        description:
            "Which edition this server is, and whether anyone may sign up. Nothing secret.",
        method: "GET",
        public: true,
        input: Schema.Struct({
            host: Schema.optional(Schema.String.check(Schema.isMaxLength(253))),
        }),
        output: Schema.Struct({
            edition: oneOf(EDITIONS),
            signUpOpen: Schema.Boolean,
            appUrl: Schema.String,
            domainSlug: Schema.NullOr(Schema.String),
        }),
        execute: function* ({ input }) {
            const host = input.host?.toLowerCase().replace(/:\d+$/, "") ?? "";
            const domainSlug = host === "" || host === appHost ? null : yield* pageForDomain(host);
            return {
                edition,
                signUpOpen: edition === "cloud",
                appUrl: baseURL,
                domainSlug,
            };
        },
    });
