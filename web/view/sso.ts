import type { Html } from "foldkit/html";
import { Message, type Model } from "../model";
import { button, type H } from "./ui";

/** Only these codes are words of ours: the address bar's own `error_description` is never shown. */
const ERRORS: Record<string, string> = {
    invite_required:
        "Ask an admin of this server to invite you. An invitation works only for the address it was sent to.",
    account_not_linked:
        "We could not sign you in with that account. Your provider must have verified your email address. If you already have an account here, sign in as before, then link it in Settings.",
    setup_link: "This setup link does not work. Use the newest one in your server's logs.",
    access_denied: "The sign-in was cancelled at the provider.",
    email_not_found: "Your provider did not send an email address.",
    state_mismatch: "That sign-in took too long, or started in another browser. Try again.",
    state_security_mismatch:
        "That sign-in took too long, or started in another browser. Try again.",
    unable_to_link_account:
        "That account could not be linked. Your provider must have verified its email address.",
    email_does_not_match: "That account has another email address. It must be the same as yours.",
    account_already_linked_to_different_user:
        "That account is already linked to someone else here.",
};

export const ssoError = (search: string): string | null => {
    const code = new URLSearchParams(search).get("error");
    if (code === null) return null;
    return Object.hasOwn(ERRORS, code)
        ? ERRORS[code]!
        : "That sign-in did not work. Try again, or ask the person who runs this server.";
};

/** What the provider's way back, or the button, has to say. */
export const ssoProblem = (h: H, model: Model): Html => {
    const text =
        model.errors["form:provider"] ??
        (typeof location === "undefined" ? null : ssoError(location.search));
    return text ? h.p([h.Class("problem"), h.Role("alert")], [text]) : h.empty;
};

export const providersOf = (model: Model) => model.instance?.providers ?? [];
export const passwordsOn = (model: Model) => model.instance?.passwordSignIn !== false;

export const providerButtons = (h: H, model: Model): Html =>
    providersOf(model).length === 0
        ? h.empty
        : h.div(
              [h.Class("provider-buttons")],
              providersOf(model).map((p) =>
                  button(h, `Continue with ${p.name}`, Message.ClickedProvider({ id: p.id })),
              ),
          );

export const or = (h: H, text = "or"): Html =>
    h.p([h.Class("or muted small"), h.AriaHidden(true)], [text]);
