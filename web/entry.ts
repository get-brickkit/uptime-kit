import "@ui-sdk/web/dialog";
import "@ui-sdk/web/menu";
import "@ui-sdk/web/select";
import { Runtime } from "foldkit";
import { Message, Model, init, subscriptions, update, view } from "./app";
import { installDitherSheet } from "./dither";

installDitherSheet();

// Copy buttons come from rendered Markdown, so one listener handles them all.
document.addEventListener("click", (event) => {
    const button = (event.target as Element).closest<HTMLButtonElement>("[data-copy-code]");
    const text = button?.closest(".code")?.querySelector("pre")?.textContent;
    if (!button || text == null) return;
    void navigator.clipboard.writeText(text).then(() => {
        button.textContent = "Copied";
        setTimeout(() => (button.textContent = "Copy"), 1500);
    });
});

Runtime.run(
    Runtime.makeApplication({
        Model,
        init,
        update,
        view,
        subscriptions,
        routing: {
            onUrlRequest: (request) => Message.ClickedLink({ request }),
            onUrlChange: (url) => Message.ChangedUrl({ url }),
        },
        container: document.getElementById("root"),
    }),
);
