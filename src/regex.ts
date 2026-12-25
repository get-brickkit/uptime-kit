/**
 * A user's regular expression, tested off the event loop. JavaScript regexes can backtrack for minutes on
 * patterns like `(a+)+$` or `.*.*.*x`, and on the hosted service anyone writes the pattern, so each test runs in
 * a throwaway Worker that is stopped when it takes too long. The Worker is a file of its own, because the compiled
 * server cannot run code from a string.
 */

export const REGEX_TIMEOUT_MS = 250;
export const MAX_PATTERN = 500;

/** One pattern against many texts, in one Worker and under one time limit. The caller bounds its length. */
export function testRegexAll(
    pattern: string,
    texts: readonly string[],
    timeoutMs = REGEX_TIMEOUT_MS,
    flags = "",
): Promise<boolean[] | "invalid" | "slow"> {
    const worker = new Worker(new URL("./regex-worker.ts", import.meta.url));
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            worker.terminate();
            resolve("slow");
        }, timeoutMs);
        worker.onmessage = (e: MessageEvent<boolean[] | null>) => {
            clearTimeout(timer);
            worker.terminate();
            resolve(e.data ?? "invalid");
        };
        worker.postMessage({ pattern, flags, texts });
    });
}

export async function testRegex(
    pattern: string,
    text: string,
    timeoutMs = REGEX_TIMEOUT_MS,
): Promise<boolean | "invalid" | "slow"> {
    if (pattern.length > MAX_PATTERN) return "invalid";
    const found = await testRegexAll(pattern, [text], timeoutMs);
    return typeof found === "string" ? found : found[0]!;
}
