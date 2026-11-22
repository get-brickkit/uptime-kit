import type { Html } from "foldkit/html";
import type { H } from "./ui";

/** The corner badge on public pages, like Framer's and Lovable's. */
export const builtWith = (h: H): Html =>
    h.a(
        [
            h.Href("https://brickkit.dev"),
            h.Class("built-with"),
            h.Target("_blank"),
            h.Rel("noopener"),
        ],
        [
            // The Brick angular knot from brickkit.dev/brand/logo.svg, its viewBox cropped to the visible mark.
            h.svg(
                [h.Class("built-with-mark"), h.AriaHidden(true), h.ViewBox("183 150 888 923")],
                [
                    h.path([h.D("M870 412 L869 697 L739 771 L916 877 L1071 788 L1070 527 Z")], []),
                    h.path(
                        [
                            h.D(
                                "M626 150 L183 403 L183 722 L372 846 L372 514 L626 371 L627 505 L410 629 L410 842 L783 1073 L920 995 L919 902 L470 633 L630 540 L830 658 L830 266 Z",
                            ),
                        ],
                        [],
                    ),
                ],
            ),
            h.span([], ["Built with Brickkit"]),
        ],
    );
