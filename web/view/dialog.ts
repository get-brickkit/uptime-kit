import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { icon } from "./icons";
import { sdk } from "./sdk";
import { button, type H } from "./ui";

/**
 * The Close button comes last in the markup, so focus starts on the first field and not on it.
 */
export const dialog = (
    h: H,
    o: {
        open: boolean;
        title: string;
        description?: string;
        size?: "lg";
        onClose: Message;
        onSubmit?: Message;
        body: readonly Html[];
        footer: readonly Html[];
    },
): Html => {
    const k = sdk(h);
    const inner = [
        h.div([h.Class("dialog-body")], [...o.body]),
        h.div([h.Class("dialog-foot")], [...o.footer]),
    ];
    return k.dialog(
        [
            k.dialog.Open(o.open),
            k.dialog.OnOpenchange((d) => (d.value ? Message.CompletedNavigate() : o.onClose)),
        ],
        [
            k.backdrop([h.Hidden(true)], []),
            k.content(
                [
                    h.Hidden(true),
                    h.Class(`dialog${o.size === "lg" ? " lg" : ""}`),
                    h.Attribute("keep-mounted", ""),
                ],
                o.open
                    ? [
                          h.header(
                              [h.Class("dialog-head")],
                              [
                                  k.title([], [o.title]),
                                  o.description
                                      ? h.p([h.Class("muted")], [o.description])
                                      : h.empty,
                              ],
                          ),
                          o.onSubmit
                              ? h.form([h.Class("dialog-form"), h.OnSubmit(o.onSubmit)], inner)
                              : h.div([h.Class("dialog-form")], inner),
                          k.close(
                              [],
                              [
                                  h.button(
                                      [
                                          h.Type("button"),
                                          h.Class("icon-btn dialog-close"),
                                          h.AriaLabel("Close"),
                                      ],
                                      [icon(h, "close")],
                                  ),
                              ],
                          ),
                      ]
                    : [],
            ),
        ],
    );
};

const WORDS: Record<string, string> = {
    channel: "channel",
    page: "status page",
    window: "maintenance window",
    monitor: "monitor",
    post: "update",
    subscriber: "subscriber",
    group: "group",
    passkey: "passkey",
    location: "location",
};

export const YOUR_PASSWORD = "your password";

const asked = (model: Model) => {
    const c = model.confirm;
    if (c === null) return null;
    if (c.kind === "signout")
        return {
            title: "Sign out?",
            verb: "Sign out",
            body: "You will need to sign in again to see your monitors.",
        };
    const verb =
        c.kind === "member" ||
        c.kind === "subscriber" ||
        c.kind === "location" ||
        c.kind === "account"
            ? "Remove"
            : c.kind === "key"
              ? "Revoke"
              : "Delete";
    const body =
        c.kind === "key"
            ? "Anything using this key stops working at once."
            : c.kind === "member"
              ? "They lose access to this team's monitors, channels and status pages. Invitations they sent and nobody accepted yet end too."
              : c.kind === "invitation"
                ? "The invitation link stops working."
                : c.kind === "monitor"
                  ? "Its history and incidents go with it."
                  : c.kind === "subscriber"
                    ? "Their address is deleted and no more updates go to it."
                    : c.kind === "location"
                      ? "Its token stops working at once. A monitor checked only from it is checked from the server again, or paused if it names a private address the server may not reach."
                      : c.kind === "account"
                        ? c.name === YOUR_PASSWORD
                            ? model.instance?.passwordSignIn === false
                                ? "Passwords are turned off on this server, so you cannot set a new one."
                                : "A password reset by email sets a new one."
                            : "Signing in with it again can link it back. To block it for good, block your account at the provider."
                        : "This cannot be undone.";
    return c.kind === "invitation"
        ? { title: `Cancel the invitation to ${c.name}?`, verb: "Cancel invitation", body }
        : { title: `${verb} ${c.name || (WORDS[c.kind] ?? c.kind)}?`, verb, body };
};

export const confirmDialog = (h: H, model: Model): Html => {
    const q = asked(model);
    return dialog(h, {
        open: q !== null,
        title: q?.title ?? "",
        description: q?.body,
        onClose: Message.ClickedCancelConfirm(),
        onSubmit: Message.ConfirmedDelete(),
        body: [],
        footer: [
            button(h, "Cancel", Message.ClickedCancelConfirm()),
            h.button([h.Type("submit"), h.Class("btn danger")], [q?.verb ?? ""]),
        ],
    });
};
