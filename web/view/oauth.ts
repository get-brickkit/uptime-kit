import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { brand } from "./site";
import { button, isBusy, problem, type H } from "./ui";

const SCOPES: Record<string, string> = {
    "monitors:read": "See your monitors, incidents and status pages.",
    "monitors:write":
        "Create, change, pause and delete monitors, notification channels and status pages.",
    offline_access: "Stay connected without asking you again.",
};

/** The scopes the MCP client asked for, from the address Better Auth sent the browser to. */
const requested = (): string[] =>
    typeof location === "undefined"
        ? []
        : (new URLSearchParams(location.search).get("scope") ?? "").split(" ").filter(Boolean);

/** /oauth/consent: an MCP client asks to read the signed-in person's data. Better Auth sends the browser here. */
export const oauthConsent = (h: H, model: Model): Html =>
    h.div(
        [h.Class("site dark")],
        [
            h.main(
                [h.Id("main"), h.Class("auth-split")],
                [
                    h.section(
                        [h.Class("auth-side")],
                        [
                            brand(h),
                            h.div(
                                [h.Class("auth-form")],
                                [
                                    h.h1([], ["Allow access?"]),
                                    h.div(
                                        [h.Class("form")],
                                        [
                                            h.p(
                                                [h.Class("muted")],
                                                [
                                                    model.oauthClient
                                                        ? `"${model.oauthClient}" wants to connect to Uptime Kit as ${model.user?.email ?? "you"}.`
                                                        : `An app wants to connect to Uptime Kit as ${model.user?.email ?? "you"}.`,
                                                ],
                                            ),
                                            h.ul(
                                                [h.Class("scopes")],
                                                (requested().length > 0
                                                    ? requested()
                                                    : ["monitors:read"]
                                                ).map((scope) =>
                                                    h.keyed("li")(
                                                        scope,
                                                        [],
                                                        [h.span([], [SCOPES[scope] ?? scope])],
                                                    ),
                                                ),
                                            ),
                                            h.p(
                                                [h.Class("muted small")],
                                                ["It works in your first team."],
                                            ),
                                            problem(h, model, "oauth"),
                                            h.div(
                                                [h.Class("auth-actions")],
                                                [
                                                    button(
                                                        h,
                                                        "Deny",
                                                        Message.ClickedConsent({ accept: false }),
                                                        {
                                                            disabled: isBusy(model, "oauth"),
                                                        },
                                                    ),
                                                    button(
                                                        h,
                                                        "Allow",
                                                        Message.ClickedConsent({ accept: true }),
                                                        {
                                                            variant: "primary",
                                                            busy: isBusy(model, "oauth"),
                                                        },
                                                    ),
                                                ],
                                            ),
                                        ],
                                    ),
                                ],
                            ),
                        ],
                    ),
                ],
            ),
        ],
    );
