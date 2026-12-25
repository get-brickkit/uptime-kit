import { Effect } from "effect";
import { Mount } from "foldkit";
import { Message } from "../model";

/** What the editor and the preview frame say to each other, both on this origin. */
export const PREVIEW_READY = "wakebird:preview-ready";
export const PREVIEW_PAGE = "wakebird:preview";
export const PREVIEW_SEARCH = "wakebird:preview-search";

const WIDTHS: Record<string, number> = { desktop: 1200, phone: 390 };

// The frame has its own document, so the page's custom CSS stays in it and its media queries see
// the width chosen here, not the window's. It is drawn at that width and scaled to fit.
const connect = (box: HTMLElement) => {
    const frame = box.querySelector("iframe")!;
    let ready = false;
    const send = () => {
        if (ready)
            frame.contentWindow?.postMessage(
                { type: PREVIEW_PAGE, data: box.dataset.page },
                location.origin,
            );
    };
    const fit = () => {
        const width = WIDTHS[box.dataset.device ?? "desktop"] ?? 1200;
        const scale = Math.min(1, box.clientWidth / width);
        Object.assign(frame.style, {
            width: `${width}px`,
            height: `${box.clientHeight / (scale || 1)}px`,
            left: `${Math.max(0, (box.clientWidth - width * scale) / 2)}px`,
            transform: `scale(${scale})`,
        });
    };
    const listen = (event: MessageEvent) => {
        if (event.origin !== location.origin || event.source !== frame.contentWindow) return;
        // A key pressed in the frame does not reach this document, so it is pressed again here.
        if (event.data?.type === PREVIEW_SEARCH)
            document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
        if (event.data?.type !== PREVIEW_READY) return;
        ready = true;
        send();
    };
    window.addEventListener("message", listen);
    const changes = new MutationObserver(() => {
        send();
        fit();
    });
    changes.observe(box, { attributeFilter: ["data-page", "data-device"] });
    const size = new ResizeObserver(fit);
    size.observe(box);
    fit();
    // Set here, after the listener, so the frame's first message cannot be missed.
    frame.src = "/preview";
    return () => {
        window.removeEventListener("message", listen);
        changes.disconnect();
        size.disconnect();
    };
};

export const PreviewFrame = Mount.define("PreviewFrame", {
    messages: [Message.CompletedMountPreview],
    execute: ({ element }) =>
        Effect.gen(function* () {
            yield* Effect.acquireRelease(
                Effect.sync(() => connect(element as HTMLElement)),
                (stop) => Effect.sync(stop),
            );
            return Message.CompletedMountPreview();
        }),
});
