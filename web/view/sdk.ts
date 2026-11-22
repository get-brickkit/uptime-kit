import { Schema } from "effect";
import { CustomElement } from "foldkit";
import type { H } from "./ui";

/** UI SDK web components (https://ui-sdk.dev): behavior without styles. Their tags are registered in entry.ts. */

// A part with no state of its own: the tag is all there is to say.
const part = <T extends string>(tag: T) =>
    CustomElement.define({ tag, properties: {}, events: {} });

const dialog = CustomElement.define({
    tag: "ui-dialog",
    properties: { open: Schema.Boolean },
    events: { openchange: Schema.Struct({ value: Schema.Boolean }) },
});
const menu = CustomElement.define({
    tag: "ui-menu",
    properties: {},
    events: { action: Schema.Struct({ value: Schema.String }) },
});

const select = CustomElement.define({
    tag: "ui-select",
    properties: { value: Schema.NullOr(Schema.String) },
    events: { valuechange: Schema.Struct({ value: Schema.NullOr(Schema.String) }) },
});

const parts = {
    backdrop: part("ui-dialog-backdrop"),
    content: part("ui-dialog-content"),
    title: part("ui-dialog-title"),
    close: part("ui-dialog-close"),
    trigger: part("ui-menu-trigger"),
    menuContent: part("ui-menu-content"),
    item: part("ui-menu-item"),
    separator: part("ui-menu-separator"),
    groupLabel: part("ui-menu-group-label"),
    selectTrigger: part("ui-select-trigger"),
    selectValue: part("ui-select-value"),
    selectContent: part("ui-select-content"),
    selectItem: part("ui-select-item"),
    selectItemIndicator: part("ui-select-item-indicator"),
};

/** The UI SDK elements this app uses, typed for the view's Message. */
export const sdk = (h: H) => ({
    dialog: dialog.withMessage(h),
    menu: menu.withMessage(h),
    backdrop: parts.backdrop.withMessage(h),
    content: parts.content.withMessage(h),
    title: parts.title.withMessage(h),
    close: parts.close.withMessage(h),
    trigger: parts.trigger.withMessage(h),
    menuContent: parts.menuContent.withMessage(h),
    item: parts.item.withMessage(h),
    separator: parts.separator.withMessage(h),
    groupLabel: parts.groupLabel.withMessage(h),
    select: select.withMessage(h),
    selectTrigger: parts.selectTrigger.withMessage(h),
    selectValue: parts.selectValue.withMessage(h),
    selectContent: parts.selectContent.withMessage(h),
    selectItem: parts.selectItem.withMessage(h),
    selectItemIndicator: parts.selectItemIndicator.withMessage(h),
});
