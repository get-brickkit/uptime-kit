import { requireDatabase } from "./db";

await requireDatabase({ starting: true });
// Queries to a server that stops answering wait for good, so ask it again while the tests run.
setInterval(requireDatabase, 2_000).unref();
