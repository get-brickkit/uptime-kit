import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { icon } from "./icons";
import { sdk } from "./sdk";
import { button, type H } from "./ui";

/**
 * A dialog over the page: a title and note, a scrolling body, and a footer of buttons at the right.
 * With `onSubmit` the body and footer are one form. The Close button comes last in the markup, so
 * focus starts on the first field and not on it.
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
    group: "group",
    passkey: "passkey",
};

/** The question behind every row menu's Delete, Remove and Revoke: what it will do, and the button that does it. */
const asked = (model: Model) => {
    const c = model.confirm;
    if (c === null) return null;
    if (c.kind === "signout")
        return {
            title: "Sign out?",
            verb: "Sign out",
            body: "You will need to sign in again to see your monitors.",
        };
    const verb = c.kind === "member" ? "Remove" : c.kind === "key" ? "Revoke" : "Delete";
    const body =
        c.kind === "key"
            ? "Anything using this key stops working at once."
            : c.kind === "member"
              ? "They lose access to this team's monitors, channels and status pages."
              : c.kind === "invitation"
                ? "The invitation link stops working."
                : c.kind === "monitor"
                  ? "Its history and incidents go with it."
                  : "This cannot be undone.";
    return c.kind === "invitation"
        ? { title: `Cancel the invitation to ${c.name}?`, verb: "Cancel invitation", body }
        : { title: `${verb} ${c.name || (WORDS[c.kind] ?? c.kind)}?`, verb, body };
};

/** The confirmation every destructive row action asks, once, for the whole app. */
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
