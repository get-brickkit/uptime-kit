import { afterEach, describe, expect, it } from "bun:test";
import { Effect, Fiber, Stream } from "effect";
import { subscriptions, type Message } from "../web/app";
import {
    PREVIEW_PAGE,
    PREVIEW_READY,
    PREVIEW_SEARCH,
    PreviewFrame,
} from "../web/view/preview-frame";
import { demoPage } from "../web/view/status";

const HERE = "https://status.example.test";
const ELSEWHERE = "https://evil.example.test";

type Listener = (event: any) => void;

function browser() {
    const listeners = new Set<Listener>();
    const parent = { postMessage: () => {} };
    const pressed: unknown[] = [];
    const observer = class {
        observe() {}
        disconnect() {}
    };
    const values: Record<string, unknown> = {
        location: { origin: HERE },
        window: {
            parent,
            addEventListener: (type: string, listener: Listener) =>
                type === "message" && listeners.add(listener),
            removeEventListener: (_: string, listener: Listener) => listeners.delete(listener),
        },
        document: {
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: (event: unknown) => pressed.push(event),
        },
        KeyboardEvent: class {},
        MutationObserver: observer,
        ResizeObserver: observer,
    };
    for (const [name, value] of Object.entries(values)) {
        const before = Object.getOwnPropertyDescriptor(globalThis, name);
        undo.push(() =>
            before
                ? Object.defineProperty(globalThis, name, before)
                : Reflect.deleteProperty(globalThis, name),
        );
        Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    }
    const hear = (event: { origin: string; source: unknown; data: unknown }) => {
        expect(listeners.size).toBe(1);
        for (const listener of listeners) listener(event);
    };
    return { parent, pressed, listeners, hear };
}

const undo: (() => void)[] = [];
afterEach(() => {
    for (const restore of undo.splice(0).reverse()) restore();
});

describe("messages between the page editor and its preview", () => {
    it("the preview draws a page only from the window around it, on this origin", async () => {
        const { parent, listeners, hear } = browser();
        const got: Message[] = [];
        const fiber = Effect.runFork(
            Stream.runForEach(
                subscriptions.preview.dependenciesToStream({
                    framed: true,
                }) as Stream.Stream<Message>,
                (message) => Effect.sync(() => void got.push(message)),
            ),
        );
        for (let i = 0; listeners.size === 0 && i < 500; i++) await Bun.sleep(1);
        const page = (title: string) => ({
            type: PREVIEW_PAGE,
            data: JSON.stringify({ page: { ...demoPage(0), title }, now: 0 }),
        });
        hear({ origin: ELSEWHERE, source: parent, data: page("another origin") });
        hear({ origin: HERE, source: {}, data: page("another window") });
        hear({ origin: HERE, source: parent, data: page("the editor") });
        await Bun.sleep(20);
        await Effect.runPromise(Fiber.interrupt(fiber));
        expect(got.map((m) => (m._tag === "ReceivedPreview" ? m.page.title : m._tag))).toEqual([
            "the editor",
        ]);
        expect(listeners.size).toBe(0);
    });

    it("the editor listens only to its own frame, on this origin", async () => {
        const { pressed, hear } = browser();
        const sent: unknown[][] = [];
        const frame = { postMessage: (...args: unknown[]) => void sent.push(args) };
        const box = {
            dataset: { page: "the draft" },
            clientWidth: 1200,
            clientHeight: 800,
            querySelector: () => ({ style: {}, contentWindow: frame }),
        };
        await Effect.runPromise(
            Effect.scoped(
                Effect.gen(function* () {
                    yield* Stream.runDrain(
                        Stream.take(PreviewFrame().f(box as never, Stream.empty), 1).pipe(
                            Stream.tap(() =>
                                Effect.sync(() => {
                                    for (const type of [PREVIEW_READY, PREVIEW_SEARCH]) {
                                        const data = { type };
                                        hear({ origin: ELSEWHERE, source: frame, data });
                                        hear({ origin: HERE, source: {}, data });
                                    }
                                    expect(sent).toEqual([]);
                                    expect(pressed).toEqual([]);
                                    hear({
                                        origin: HERE,
                                        source: frame,
                                        data: { type: PREVIEW_READY },
                                    });
                                    hear({
                                        origin: HERE,
                                        source: frame,
                                        data: { type: PREVIEW_SEARCH },
                                    });
                                }),
                            ),
                        ),
                    );
                }),
            ),
        );
        // The draft may only go to a page of this origin, whatever the frame shows by then.
        expect(sent).toEqual([[{ type: PREVIEW_PAGE, data: "the draft" }, HERE]]);
        expect(pressed).toHaveLength(1);
    });
});
