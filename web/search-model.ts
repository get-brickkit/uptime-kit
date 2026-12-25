import { Schema } from "effect";
import { defineMessageUnion } from "foldkit/message";
import { Instance, MonitorView, StatusPage, Workspace } from "./schemas";

/** What the Ctrl+K menu holds. web/model.ts imports it, so it imports nothing from there. */
export const Search = Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    /**
     * What the open list was made of. A refresh does not touch it, so no row moves under the pointer
     * or away from the chosen one. Null is what had not loaded yet.
     */
    from: Schema.Struct({
        monitors: Schema.NullOr(Schema.Array(MonitorView)),
        pages: Schema.NullOr(Schema.Array(StatusPage)),
        workspace: Schema.NullOr(Workspace),
        instance: Schema.NullOr(Instance),
    }),
    /** The id of the chosen row. */
    active: Schema.NullOr(Schema.String),
    /** Choosing which monitor to check, pause or resume. */
    mode: Schema.NullOr(Schema.Literals(["check", "pause", "resume"])),
    /** That list has only just appeared: the rest of a double press must not choose from it. */
    settling: Schema.Boolean,
    /** What the last action did. */
    said: Schema.NullOr(Schema.Struct({ text: Schema.String, failed: Schema.Boolean })),
    /** The form to open on the page being navigated to. */
    opening: Schema.NullOr(Schema.String),
});
export type Search = typeof Search.Type;

export const emptySearch: Search = {
    open: false,
    query: "",
    from: { monitors: null, pages: null, workspace: null, instance: null },
    active: null,
    mode: null,
    settling: false,
    said: null,
    opening: null,
};

export const SearchMessage = defineMessageUnion({
    Opened: {},
    PressedShortcut: {},
    Closed: {},
    Typed: { query: Schema.String },
    Moved: { to: Schema.Literals(["up", "down", "first", "last"]) },
    Pointed: { id: Schema.String },
    /** Null is Enter: the chosen row. */
    Chose: { id: Schema.NullOr(Schema.String) },
    Settled: {},
    Backed: {},
    Finished: {
        act: Schema.Literals(["check", "pause", "resume"]),
        monitorId: Schema.String,
        /** Who asked, so that nobody else reads the answer. */
        who: Schema.String,
        text: Schema.String,
        failed: Schema.Boolean,
        unauthorized: Schema.Boolean,
    },
    Dismissed: {},
    /** Focus and scrolling change nothing: a Command needs a Message to report. */
    Completed: {},
});
export type SearchMessage = typeof SearchMessage.Type;
