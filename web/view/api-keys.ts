import type { Html } from "foldkit/html";
import { ago, dateTime } from "../domain";
import { KEY_ACCESS, KEY_EXPIRY } from "../forms";
import { Message, type Model } from "../model";
import { dialog } from "./dialog";
import {
    button,
    emptyState,
    isBusy,
    listCard,
    listRow,
    meta,
    pill,
    problem,
    rowMenu,
    section,
    selectField,
    submitButton,
    textField,
    type H,
} from "./ui";

/** Better Auth refuses everyone else on the server too. */
const canManage = (model: Model) =>
    model.workspace?.role === "owner" || model.workspace?.role === "admin";

const origin = () =>
    typeof location === "undefined" ? "https://uptime.example.com" : location.origin;

/** A block of text to copy: a command, a config file, a secret. */
const snippet = (h: H, model: Model, id: string, title: string, text: string): Html =>
    h.div(
        [h.Class("snippet")],
        [
            h.div(
                [h.Class("snippet-head")],
                [
                    h.span([h.Class("muted small")], [title]),
                    button(
                        h,
                        model.done[`copy:${id}`] ?? "Copy",
                        Message.ClickedCopy({ id, text }),
                        {
                            aria: `Copy: ${title}`,
                        },
                    ),
                ],
            ),
            h.pre([h.Class("snippet-body")], [h.code([], [text])]),
        ],
    );

const when = (iso: string | null, fallback: string) =>
    iso === null ? fallback : dateTime(Date.parse(iso));

const newKeyCard = (h: H, model: Model): Html =>
    model.newKey === null
        ? h.empty
        : section(
              h,
              {
                  title: `Key "${model.newKey.name}" created`,
                  description:
                      "Copy it now. This is the only time the secret is shown; Uptime Kit keeps only a hash.",
              },
              [
                  snippet(h, model, "new-key", "API key", model.newKey.secret),
                  button(h, "Done", Message.DismissedNewKey()),
              ],
              [h.Role("status")],
          );

const keyList = (h: H, model: Model): Html =>
    section(
        h,
        {
            title: "Keys",
            actions: [button(h, "Create key", Message.ClickedOpenCreate({ kind: "key" }))],
        },
        [
            model.apiKeys === null
                ? model.errors.apikeys
                    ? h.p(
                          [h.Class("banner problem"), h.Role("alert")],
                          [`Could not load the keys: ${model.errors.apikeys}`],
                      )
                    : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                : model.apiKeys.length === 0
                  ? emptyState(h, "No keys yet.", "Create one to connect a script or an agent.")
                  : listCard(
                        h,
                        "API keys",
                        model.apiKeys.map((k) =>
                            listRow(h, k.id, {
                                title: k.name || "Unnamed key",
                                meta: [
                                    meta(h, `${k.start ?? "uk_"}…`, true),
                                    meta(
                                        h,
                                        `Created ${when(k.createdAt, "")}. ${
                                            k.lastRequest === null
                                                ? "Never used."
                                                : `Last used ${ago(model.now, Date.parse(k.lastRequest))}.`
                                        } ${k.expiresAt === null ? "Never expires." : `Expires ${when(k.expiresAt, "")}.`}`,
                                    ),
                                ],
                                end: [
                                    pill(
                                        h,
                                        k.write ? "warn" : "neutral",
                                        k.write ? "Read and write" : "Read only",
                                    ),
                                    rowMenu(h, `Actions for ${k.name ?? k.start ?? "key"}`, [
                                        {
                                            label: "Revoke",
                                            danger: true,
                                            message: Message.ClickedAskDelete({
                                                kind: "key",
                                                id: k.id,
                                                name: k.name ?? k.start ?? "this key",
                                            }),
                                        },
                                    ]),
                                ],
                            }),
                        ),
                        emptyState(
                            h,
                            "No keys yet.",
                            "Create one to connect a script or an agent.",
                        ),
                    ),
            problem(h, model, "apikeys:list"),
        ],
    );

const createDialog = (h: H, model: Model): Html =>
    dialog(h, {
        open: model.creating === "key",
        title: "Create a key",
        description: "Where the key is used. Keys are limited per key.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedApiKey(),
        body:
            model.creating !== "key"
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              textField(h, model, {
                                  key: "apikey.name",
                                  label: "Name",
                                  placeholder: "Deploy script",
                                  required: true,
                                  wide: true,
                              }),
                              selectField(h, model, {
                                  key: "apikey.access",
                                  label: "Access",
                                  choices: KEY_ACCESS,
                                  fallback: "read",
                              }),
                              selectField(h, model, {
                                  key: "apikey.expiry",
                                  label: "Expires",
                                  choices: KEY_EXPIRY,
                                  fallback: "never",
                              }),
                          ],
                      ),
                      problem(h, model, "form:apikey"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Create key", isBusy(model, "form:apikey")),
        ],
    });

const connect = (h: H, model: Model): Html => {
    const url = `${origin()}/mcp`;
    const json = (server: unknown) =>
        JSON.stringify({ mcpServers: { "uptime-kit": server } }, null, 2);
    return section(
        h,
        {
            title: "Connect an agent",
            description:
                "Agents read your monitors, incidents and status pages. With write access they can also add, change, pause and delete monitors, channels and status pages: set up a whole site in one message. Signing in from the agent shows what it asks for before you allow it. A key reads only unless you make it Read and write.",
        },
        [
            snippet(h, model, "mcp-url", "MCP server URL", url),
            snippet(
                h,
                model,
                "claude-code",
                "Claude Code, signing in with your account",
                `claude mcp add --transport http uptime-kit ${url}`,
            ),
            snippet(
                h,
                model,
                "claude-code-key",
                "Claude Code, with an API key",
                `claude mcp add --transport http uptime-kit ${url} --header "Authorization: Bearer YOUR_API_KEY"`,
            ),
            snippet(
                h,
                model,
                "cursor",
                "Cursor: .cursor/mcp.json",
                json({ url, headers: { Authorization: "Bearer YOUR_API_KEY" } }),
            ),
            snippet(
                h,
                model,
                "claude-desktop",
                "Claude Desktop: claude_desktop_config.json",
                json({
                    command: "npx",
                    args: ["-y", "mcp-remote", url, "--header", "Authorization:${UPTIME_KIT_KEY}"],
                    env: { UPTIME_KIT_KEY: "Bearer YOUR_API_KEY" },
                }),
            ),
            snippet(
                h,
                model,
                "curl",
                "The REST API with curl",
                `curl -H "Authorization: Bearer YOUR_API_KEY" ${origin()}/api/v1/monitors`,
            ),
        ],
    );
};

/** The API keys settings page. */
export const apiKeysPanel = (h: H, model: Model): Html =>
    h.div(
        [h.Class("panel-stack")],
        canManage(model)
            ? [newKeyCard(h, model), keyList(h, model), connect(h, model), createDialog(h, model)]
            : [
                  h.p(
                      [h.Class("muted")],
                      [
                          `API keys belong to ${model.workspace?.org.name ?? "the team"} and are made by its owners and admins. Ask one of them for a key.`,
                      ],
                  ),
                  connect(h, model),
              ],
    );
