import type { Html } from "foldkit/html";
import { ago, isLocalUrl, type Tone } from "../domain";
import { isAdmin, Message, type Model } from "../model";
import type { Location } from "../schemas";
import { snippet } from "./api-keys";
import { dialog } from "./dialog";
import {
    button,
    isBusy,
    listCard,
    listRow,
    meta,
    notDelivered,
    pill,
    problem,
    rowMenu,
    section,
    selectField,
    submitButton,
    testResult,
    textField,
    type H,
} from "./ui";

export const LOCATION_STATUS: Record<string, { tone: Tone; label: string }> = {
    online: { tone: "up", label: "Online" },
    offline: { tone: "down", label: "Offline" },
    waiting: { tone: "idle", label: "Never connected" },
    upgrade: { tone: "warn", label: "Needs an upgrade" },
};

const localWarning = (h: H, model: Model): Html =>
    isLocalUrl(model.instance?.appUrl ?? "")
        ? h.p(
              [h.Class("banner warn")],
              [
                  `This server's address is ${model.instance!.appUrl}, which another machine cannot reach. Set BASE_URL to an address it can reach, restart, and add the location then.`,
              ],
          )
        : h.empty;

const newCard = (h: H, model: Model): Html =>
    model.newLocation === null
        ? h.empty
        : section(
              h,
              {
                  title: `Start "${model.newLocation.name}"`,
                  description:
                      "Run this on the machine to check from. It holds the token, which is shown only now. To check private addresses on that machine's network, add -e UPTIME_ALLOW_PRIVATE_TARGETS=1. The location sees the request headers and body of the monitors it checks.",
              },
              [
                  localWarning(h, model),
                  snippet(h, model, "new-location", "Command", model.newLocation.command),
                  button(h, "Done", Message.DismissedNewLocation()),
              ],
              [h.Role("status")],
          );

const TEST_MAIL = "Send test mail";

const noMail = (model: Model) => model.workspace?.mail === false;

const channelName = (model: Model, id: string | null) =>
    model.channels.find((c) => c.id === id)?.name;

const row = (h: H, model: Model, l: Location): Html => {
    const status = LOCATION_STATUS[l.status] ?? { tone: "idle" as Tone, label: l.status };
    const mails = !l.builtin && channelName(model, l.channelId) === undefined;
    const manage: Parameters<typeof rowMenu>[2] = [
        { label: "Edit", message: Message.ClickedEditLocation({ id: l.id }) },
        ...(l.builtin
            ? []
            : [
                  ...(mails
                      ? [
                            {
                                label: TEST_MAIL,
                                message: Message.ClickedTestLocationMail({ id: l.id }),
                            },
                        ]
                      : []),
                  {
                      label: "Remove",
                      danger: true,
                      message: Message.ClickedAskDelete({
                          kind: "location",
                          id: l.id,
                          name: l.name,
                      }),
                  },
              ]),
    ];
    return listRow(h, l.id, {
        id: `location-${l.id}`,
        title: l.name,
        meta: [
            meta(
                h,
                l.builtin
                    ? "Built in: your Wakebird server"
                    : l.lastSeenAt === null
                      ? "Waiting for its first call"
                      : `Last call ${ago(model.now, l.lastSeenAt)}`,
            ),
            meta(h, l.monitors === 1 ? "1 monitor" : `${l.monitors} monitors`),
            ...(l.builtin
                ? []
                : [
                      meta(
                          h,
                          mails && noMail(model)
                              ? "Offline notice only in the server's log: no mail server is set up. Choose a channel, or set one up."
                              : `Offline notice to ${channelName(model, l.channelId) ?? "the owners by mail"}`,
                      ),
                      ...(l.lastFailure
                          ? [
                                notDelivered(
                                    h,
                                    l.lastFailure.partly
                                        ? `Not every owner got the mail about ${l.name}`
                                        : `Mail to the owners about ${l.name} not delivered`,
                                    l.lastFailure,
                                    isAdmin(model) ? TEST_MAIL : null,
                                ),
                            ]
                          : []),
                      ...(mails
                          ? [
                                testResult(h, model.tests[l.id], "Test sent to the owners.", ""),
                                problem(h, model, `test:${l.id}`),
                            ]
                          : []),
                  ]),
        ],
        end: [
            l.builtin ? h.empty : pill(h, status.tone, status.label),
            isAdmin(model) ? rowMenu(h, `Actions for ${l.name}`, manage) : h.empty,
        ],
    });
};

const channelSelect = (h: H, model: Model, key: string): Html =>
    selectField(h, model, {
        key,
        label: "When it goes offline, tell",
        choices: [
            ["", noMail(model) ? "Nobody: no mail server is set up" : "The owners, by mail"],
            ...model.channels.map((c) => [c.id, c.name] as const),
        ],
        fallback: "",
        wide: true,
    });

const nameField = (h: H, model: Model, key: string): Html =>
    textField(h, model, {
        key,
        label: "Name",
        placeholder: "Frankfurt",
        required: true,
        wide: true,
    });

const addDialog = (h: H, model: Model): Html =>
    dialog(h, {
        open: model.creating === "location",
        title: "Add a location",
        description:
            "A small Wakebird process on another machine. It needs Docker and no open port.",
        onClose: Message.ClickedCloseCreate(),
        onSubmit: Message.SubmittedLocation(),
        body:
            model.creating !== "location"
                ? []
                : [
                      localWarning(h, model),
                      h.div(
                          [h.Class("fields")],
                          [
                              nameField(h, model, "location.new.name"),
                              channelSelect(h, model, "location.new.channel"),
                          ],
                      ),
                      problem(h, model, "form:location"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCloseCreate()),
            submitButton(h, "Add location", isBusy(model, "form:location")),
        ],
    });

const editDialog = (h: H, model: Model): Html => {
    const l = model.locations?.find((x) => model.editing === `location:${x.id}`);
    return dialog(h, {
        open: l !== undefined,
        title: "Edit location",
        description: l?.name,
        onClose: Message.ClickedCancelEdit(),
        onSubmit: Message.SubmittedLocationSettings({ id: l?.id ?? "" }),
        body:
            l === undefined
                ? []
                : [
                      h.div(
                          [h.Class("fields")],
                          [
                              nameField(h, model, "location.edit.name"),
                              l.builtin
                                  ? h.empty
                                  : channelSelect(h, model, "location.edit.channel"),
                          ],
                      ),
                      problem(h, model, "form:locationEdit"),
                  ],
        footer: [
            button(h, "Cancel", Message.ClickedCancelEdit()),
            submitButton(h, "Save", isBusy(model, "form:locationEdit")),
        ],
    });
};

export const locationsPanel = (h: H, model: Model): Html =>
    h.div(
        [h.Class("panel-stack")],
        [
            newCard(h, model),
            section(
                h,
                {
                    title: "Locations",
                    actions: isAdmin(model)
                        ? [
                              button(
                                  h,
                                  "Add location",
                                  Message.ClickedOpenCreate({ kind: "location" }),
                              ),
                          ]
                        : [],
                },
                [
                    model.locations === null
                        ? model.errors.locations
                            ? h.p(
                                  [h.Class("banner problem"), h.Role("alert")],
                                  [`Could not load the locations: ${model.errors.locations}`],
                              )
                            : h.p([h.Class("muted"), h.Role("status")], ["Loading…"])
                        : listCard(
                              h,
                              "Locations",
                              model.locations.map((l) => row(h, model, l)),
                              h.empty,
                          ),
                    isAdmin(model)
                        ? h.empty
                        : h.p(
                              [h.Class("muted small")],
                              ["Owners and admins add, rename and remove locations."],
                          ),
                    problem(h, model, "form:list"),
                ],
            ),
            addDialog(h, model),
            editDialog(h, model),
        ],
    );
