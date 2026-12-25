import { Schema } from "effect";
import { defineMessageUnion } from "foldkit/message";

/** What the Ctrl+K menu holds. web/model.ts imports it, so it imports nothing from there. */
export const Search = Schema.Struct({
    open: Schema.Boolean,
    query: Schema.String,
    /** The id of the chosen row. A refresh leaves it, so the choice never moves to another row. */
    active: Schema.NullOr(Schema.String),
    /** Choosing which monitor to check, pause or resume. */
    mode: Schema.NullOr(Schema.Literals(["check", "pause", "resume"])),
    /** What the last action did. */
    said: Schema.NullOr(Schema.Struct({ text: Schema.String, failed: Schema.Boolean })),
    /** The form to open on the page being navigated to. */
    opening: Schema.NullOr(Schema.String),
});
export type Search = typeof Search.Type;

export const emptySearch: Search = {
    open: false,
    query: "",
    active: null,
    mode: null,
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
    Backed: {},
    Finished: {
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
