/** What the server under test talks to: a website, a mail server and a bucket. */
import { createServer, type Socket } from "node:net";
import { createSecureContext, TLSSocket } from "node:tls";
import { brotliCompressSync } from "node:zlib";

type Certificate = { cert: string; key: string };

export const LOGIN = { user: "smoke", password: "a mail password" };

/** A mail server that takes a login only after STARTTLS. */
export async function mailServer(certificate: Certificate) {
    const secureContext = createSecureContext(certificate);
    const state = { mails: [] as string[], silent: false, asked: 0 };

    const talk = (socket: Socket, secure: boolean) => {
        let text = "";
        let inMail = false;
        const say = (...lines: string[]) => socket.write(lines.map((l) => `${l}\r\n`).join(""));
        const answer = (line: string) => {
            const [verb = ""] = line.toUpperCase().split(/[ :]/);
            if (verb === "EHLO")
                return say("250-smoke", secure ? "250 AUTH PLAIN" : "250 STARTTLS");
            if (!secure) return say("530 5.7.0 Must issue a STARTTLS command first");
            if (verb === "AUTH") {
                const given = Buffer.from(line.split(" ")[2] ?? "", "base64").toString();
                const right = given === `\0${LOGIN.user}\0${LOGIN.password}`;
                return say(right ? "235 ok" : "535 5.7.8 wrong");
            }
            if (verb === "RCPT") {
                state.asked++;
                if (state.silent) return;
            }
            inMail = verb === "DATA";
            say(inMail ? "354 go" : verb === "QUIT" ? "221 bye" : "250 ok");
        };
        socket.on("error", () => {});
        socket.on("data", function read(chunk) {
            text += chunk;
            for (;;) {
                const mark = inMail ? "\r\n.\r\n" : "\r\n";
                const end = text.indexOf(mark);
                if (end < 0) return;
                const part = text.slice(0, end);
                text = text.slice(end + mark.length);
                if (inMail) {
                    inMail = false;
                    state.mails.push(part);
                    say("250 queued");
                } else if (!secure && part.toUpperCase() === "STARTTLS") {
                    socket.off("data", read);
                    say("220 go");
                    talk(new TLSSocket(socket, { isServer: true, secureContext }), true);
                    return;
                } else answer(part);
            }
        });
    };
    const server = createServer((socket) => {
        talk(socket, false);
        socket.write("220 smoke\r\n");
    });
    await new Promise<void>((done) => server.listen(0, done));
    return Object.assign(state, { port: (server.address() as { port: number }).port });
}

/** A bucket that keeps what it is given, by name. */
export function bucket() {
    const files = new Map<string, Buffer>();
    const server = Bun.serve({
        port: 0,
        async fetch(request) {
            if (request.method === "PUT") {
                const name = decodeURIComponent(new URL(request.url).pathname);
                files.set(name, Buffer.from(await request.arrayBuffer()));
                return new Response(null, { headers: { etag: '"x"' } });
            }
            return new Response(
                "<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
                { headers: { "content-type": "application/xml" } },
            );
        },
    });
    return { files, port: server.port! };
}

/** A website to watch, which is also the status page of a provider with an outage, and takes webhooks. */
export function website(certificate: Certificate) {
    const received: { sent: string; body: any }[] = [];
    const outage = {
        page: { id: "p", name: "Provider", url: "https://status.example.com" },
        status: { indicator: "critical", description: "Major outage" },
        components: [
            { id: "c", name: "API", status: "major_outage", group: false, group_id: null },
        ],
        incidents: [],
        scheduled_maintenances: [],
    };
    const server = Bun.serve({
        port: 0,
        routes: {
            "/": {
                GET: () =>
                    new Response(brotliCompressSync(JSON.stringify({ status: "ok" })), {
                        headers: { "content-type": "application/json", "content-encoding": "br" },
                    }),
            },
            "/api/v2/summary.json": () => Response.json(outage),
        },
        async fetch(request, self) {
            if (self.upgrade(request)) return undefined;
            if (request.method === "GET") return new Response("not found", { status: 404 });
            const path = decodeURIComponent(new URL(request.url).pathname);
            received.push({ sent: `${request.method} ${path}`, body: await request.json() });
            return Response.json({ error: null });
        },
        websocket: { message() {} },
    });
    const secure = Bun.serve({ port: 0, tls: certificate, fetch: () => new Response("hello") });
    return { received, port: server.port!, securePort: secure.port! };
}
