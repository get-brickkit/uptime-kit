# Contributing

## Set up

You need [Bun](https://bun.sh) and Postgres.

```sh
bun install
bun run db:up          # Postgres in Docker on localhost:5433
cp .env.example .env
bun run db:migrate
bun scripts/demo.ts    # optional: sample monitors, and a sign-in that it prints
bun run dev            # API on :4000, page on :5179
```

No Docker? Point `DATABASE_URL` in `.env` at any Postgres.

## Checks

Run all five before you open a pull request:

```sh
bun run format:check   # `bun run format` fixes it
bun run lint           # oxlint, and Brick's own rules
bun run typecheck
bun run build
TEST_DATABASE_URL=postgresql://uptime:uptime@localhost:5433/uptime_kit_test bun run test
```

One test file for each core runs at the same time, and at most eight. Each has a database of its own, named after yours (`uptime_kit_test_part1` and so on), which the run makes, **empties before each test** and drops at the end. `TEST_PARTS=2` runs fewer at once, for a busy machine. The end of the run names every test that was skipped. Without `TEST_DATABASE_URL` those are all the database tests, so it only says how many.

You see the output of failed tests only. For one file, `bun run test test/api.test.ts` does the same, and `bun test test/api.test.ts` prints everything. Flags such as `-t` go to `bun test`: `bun run test` takes files and folders only. `bun test` uses the database you name as it is, empties it and keeps it.

### The executable

The tests run the source, and a release is one trimmed executable. A feature that is missing only there passes every test, so CI also uses the image as people do. Do it yourself after a change to the build, to `patches/` or to a dependency:

```sh
docker build -t wakebird:smoke . && bun scripts/smoke.ts wakebird:smoke
```

It works without Docker too, with openssl and a Postgres client that is not older than the server. The database is made and deleted, so its name must have "smoke" in it. A second build after the first, such as `ghcr.io/get-brickkit/wakebird:latest`, is started at the end on the same database. That shows what happens to people who go back to the last release: a warning names each monitor or channel that then behaves differently. Each warning belongs in the release notes, with what to do before going back.

CI does this with the last release. If a migration is meant to break the way back, take the second argument out of the `image` job in `.github/workflows/ci.yml`, say so in the release notes, and put it back after the release.

Without Docker, the script does not check encryption to the database, and it does not check the Alpine packages of the image.

```sh
bun run build && node_modules/.bin/brick build --outdir .tmp-build
SMOKE_DATABASE_URL=postgresql://uptime:uptime@localhost:5433/wakebird_smoke bun scripts/smoke.ts .tmp-build/server
```

## Add or update a package

CI looks at each package version that a pull request adds. It fails when a version:

- is younger than 3 days (`bunfig.toml`),
- has a licence that is not on the list in `scripts/ci/review-dependencies.ts`,
- does not come from the npm registry,
- has a known hole of high or critical severity (`bun audit --audit-level=high`).

It fails when an entry in `overrides` asks for another version than the dependency of the same name. npm refuses such a `package.json`, and the site build runs npm. Write `"$name"` as the override, so that it follows the dependency.

It fails when `bun.lock` lost a part, such as the `libc` of a package. Dependabot writes such a file, and a plain `bun install` does not repair it. The error names the command that does.

It also fails when a patch in `patches/` is for a version that `bun.lock` does not have, or does not apply. Make the patch again for the new version with `bun patch`.

No package runs an install script: `trustedDependencies` in `package.json` is empty. CI and the Dockerfile use the Bun version in `.bun-version`, so change both together.

### When a new advisory stops CI

An advisory can appear for a package that did not change, and then every pull request fails. Take the fix when there is one: `bun audit fix` for a package, a new build for an Alpine package in the image. If the fixed version is younger than 3 days, add the package to `minimumReleaseAgeExcludes` in `bunfig.toml`, with the advisory in a comment.

A maintainer can accept a hole that has no fix we can use, or that cannot be reached in Wakebird. Do it in a pull request of its own, and give the reason:

- **Audit**: add `--ignore=<GHSA id>` to `bun audit` in `.github/workflows/supply-chain.yml`, with the reason in a comment above it. Use the flag once for each id. It does not end by itself, so write down when to look again.
- **Image scan**: add the id to a file named `.trivyignore` in the top folder. After the date, the scan fails on it again:

    ```
    # Wakebird never starts the busybox web server.
    CVE-2026-140044 exp:2027-01-31
    ```

### When the secret scan stops CI

A real key counts as stolen, even when a later commit removes it: revoke it first. For a made-up one, add its exact value to `.gitleaks.toml`. The scan reads text only. It does not look inside archives, other binary files or the layers of the image, so check those yourself before you commit or publish one.

## Where things are

Wakebird is built on [Brick](https://brickkit.dev). There is one service, `uptime`, in `src/services/uptime/`:

| Folder       | What Brick makes of it                                                    |
| ------------ | ------------------------------------------------------------------------- |
| `resources/` | A table with checked create, read, update and delete under `/api/uptime/` |
| `actions/`   | One typed API call that is not plain CRUD                                 |
| `tools/`     | One MCP tool for agents                                                   |
| `listeners/` | Work done after an event, such as sending an alert                        |
| `schedules/` | Work done on a timer, such as running the due checks                      |

The page is in `web/`, written with [Foldkit](https://foldkit.dev): one model, one update, and views. Code that both sides use is in `web/shared/`. Every row belongs to a team, and every query filters by it.

## Add an alert channel

The example adds Lark, which takes a webhook URL. No database change is needed: the kind is stored as text.

1. **`web/shared/channel-kinds.ts`**: add `"lark"` to `CHANNEL_KINDS` and an entry to `CHANNEL_SPECS`. The form, the API and the MCP tools are all made from these two lists. For a plain webhook it is `lark: { label: "Lark webhook", fields: [url()] }`. A field marked `secret` is never shown again, and a field with `input: "url"` may not point at a private address.
2. **`src/notify.ts`**: add a `case` to `outgoing`. It turns a notice into HTTP requests, and the sender does the rest. For Lark:
   `return [json(c.url!, { msg_type: "text", content: { text } })];`
   The type check fails until this case is there.
3. **`web/view/brand-icons.ts`**: add the name to `KIND_NAME`, and the kind to `KINDS_BY_USE`. The second is the "Add channel" menu, and **nothing fails if you forget it**. A logo in `MARKS` is optional.
4. **`src/services/uptime/tools/create-channel.tool.ts`**: if the kind has one required setting, name it in the list in the description. Agents read that text.
5. **`web/docs.ts`**: add a row to the "Channel kinds" table. A test counts the rows. Then raise the number of kinds in `web/docs.ts` (twice), `site/pages.ts` and `README.md` ("16 kinds of channel", and once in the text of a picture). Leave the number in `web/guides.ts`: it counts the kinds that the Uptime Kuma import maps.
6. **`test/channels.test.ts`**: test the request you send. If your kind has a field name no other kind has, add a value for it to `sample`.

The importers (`src/import-*.ts`) can map the same service from Uptime Kuma, Gatus or Checkmate. That can be a later change, and `web/guides.ts` changes with it.

## Add a monitor type

The example adds `smtp`: the monitor is up when a mail server answers with its `220` greeting. The `host` and `port` columns exist, so no database change is needed.

Start with step 1 and run `bun run typecheck`: it names the other places that have to answer for the new type, such as `ask` and `monitorProblem`. It does not name all of them, so do every step, then add such a monitor in the app.

1. **`web/shared/monitor-types.ts`**: add `"smtp"` to `MONITOR_TYPES`, and an entry to `MONITOR_KINDS`: its label, what it is pointed at, where its checks come from and which extra settings it has. For `smtp` it is `smtp: { label: "Mail server (SMTP)", address: "hostPort", source: "probe", settings: ["maxResponse"] }`. The database type, the API's validation, the form's fields and the `create_monitors` tool come from these two.
2. **`src/probe.ts`**: add `smtp` to the `Probe` service and to `probeLayer`. This is the only code that touches the network. **Connect through `firstAddress`**: it refuses a host in the server's private network, and tries every address of a name until one answers. Connect to the `address` it hands you, never to `host`, and stop when its signal says so: another address won, or the time is up.

    ```ts
    // With the other imports: import { connect, isIP } from "node:net";
    smtp: ({ host, port, timeoutMs }) =>
        attempt(timeoutMs, (signal) =>
            firstAddress(net, host, timeoutMs, signal, (address, stopped) => {
                const started = performance.now();
                const socket = connect({ host: address, port });
                stopped.addEventListener("abort", () => socket.destroy(stopped.reason));
                return new Promise<TcpObservation>((resolve, reject) => {
                    socket.once("data", (data) => {
                        socket.destroy();
                        if (data.toString().startsWith("220"))
                            resolve({ latencyMs: elapsed(started) });
                        else reject(new Error("no SMTP greeting"));
                    });
                    socket.on("error", reject);
                    // A server that hangs up without a word. After an answer this does nothing.
                    socket.once("close", () => reject(new Error("closed without a greeting")));
                });
            }),
        ),
    ```

3. **`test/helpers.ts`**: add `smtp` to `fakeProbe`, so that tests run without a network.
4. **`src/check.ts`**: add `case "smtp":` to `ask`, like the `"tcp"` case. The type check fails until it is there.
5. **`src/services/uptime/resources/monitor/monitor.resource.ts`**: add the type to `monitorProblem`, which decides what can be saved. An `smtp` monitor needs what a `tcp` one needs, so the two can share that branch. Its message starts with "A TCP monitor needs": make it fit both.
6. **`src/writes.ts`**: read its address in `monitorFields`. MCP tools and importers make monitors through this. **Put it near the top, next to `ping`.** The general parsing further down takes any `host:port` for TCP, and refuses it for another type.

    ```ts
    if (type === "smtp" || /^smtp:\/\//i.test(text)) {
        const [, host, port = "25"] =
            /^(?:smtp:\/\/)?([A-Za-z0-9.-]{1,253})(?::(\d{1,5}))?\/?$/i.exec(text) ?? [];
        if (!host)
            throw new ApiError(400, "bad_request", `${text} is not a mail server: use host:port`);
        return {
            name: (name ?? host).slice(0, 100),
            type: "smtp",
            host,
            port: Number(port),
            ...rest,
        };
    }
    ```

7. **`src/services/uptime/tools/`**: agents only know what these texts tell them. `create-monitors.tool.ts` and `setup-monitoring.tool.ts` name the address forms in their descriptions. `update-monitor.tool.ts` says which types use `host` and `port`.
8. **`web/docs.ts`** (the types table, and `create_monitors` on the MCP page), **`web/view/site.ts`** (it says how many kinds of check there are) and **`README.md`**.
9. **`test/monitor-options.test.ts`**: test the real probe against a small local server with `probeOf(open_, ...)`, up and down. Then test that `probeOf(hosted, ...)` refuses `127.0.0.1`. The fake probe never looks at addresses, so it cannot show that.
