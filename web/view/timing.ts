import type { Html } from "foldkit/html";
import { formatMs } from "../domain";
import { TIMING_PARTS, type Timing } from "../shared/timing";
import { section, type H } from "./ui";

const known = (timing: Timing) =>
    TIMING_PARTS.flatMap(([part, name], i) => {
        const ms = timing[part];
        return ms === null ? [] : [{ name, ms, color: `var(--part-${i + 1})` }];
    });

export const timingWords = (timing: Timing | null | undefined): string[] =>
    timing ? known(timing).map((p) => `${p.name} ${formatMs(p.ms)}`) : [];

/** The lines under a sample's total in the chart's hover. */
export const tipTiming = (h: H, timing: Timing | null | undefined): Html[] =>
    timingWords(timing).map((words) => h.span([], [words]));

export const timingBar = (h: H, timing: Timing | null, ofFailed: boolean): Html => {
    if (!timing) return h.empty;
    const parts = known(timing);
    return section(
        h,
        {
            title: "Where the time goes",
            description: ofFailed
                ? "Average of the failed checks over the last 24 hours"
                : "Average over the last 24 hours",
            level: 3,
        },
        [
            h.div(
                [h.Class("timing-bar"), h.AriaHidden(true)],
                parts
                    .filter((p) => p.ms > 0)
                    .map((p) =>
                        h.span([h.Style({ "flex-grow": String(p.ms), background: p.color })], []),
                    ),
            ),
            h.ul(
                [h.Class("legend timing-legend small")],
                parts.map((p) =>
                    h.li(
                        [],
                        [
                            h.span([h.Class("swatch"), h.Style({ "--c": p.color })], []),
                            h.span([], [`${p.name} `, h.strong([], [formatMs(p.ms)])]),
                        ],
                    ),
                ),
            ),
        ],
    );
};
