/**
 * A user's regular expression, tested off the event loop. JavaScript regexes can backtrack for minutes on
 * patterns like `(a+)+$` or `.*.*.*x`, and on the hosted service anyone writes the pattern, so each test runs in
 * a throwaway Worker that is stopped when it takes too long. The Worker is made from inline code, so the
 * single-file server build needs no second file.
 */

const WORKER = `onmessage = (e) => {
    let ok;
    try { ok = new RegExp(e.data.pattern).test(e.data.text); } catch { ok = null; }
    postMessage(ok);
};`;

let workerUrl: string | undefined;

export const REGEX_TIMEOUT_MS = 250;
export const MAX_PATTERN = 500;

/** True or false when the pattern ran; "invalid" or "slow" when it could not answer. */
export function testRegex(
    pattern: string,
    text: string,
    timeoutMs = REGEX_TIMEOUT_MS,
): Promise<boolean | "invalid" | "slow"> {
    if (pattern.length > MAX_PATTERN) return Promise.resolve("invalid");
    workerUrl ??= URL.createObjectURL(new Blob([WORKER], { type: "text/javascript" }));
    const worker = new Worker(workerUrl);
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            worker.terminate();
            resolve("slow");
        }, timeoutMs);
        worker.onmessage = (e: MessageEvent<boolean | null>) => {
            clearTimeout(timer);
            worker.terminate();
            resolve(e.data === null ? "invalid" : e.data);
        };
        worker.postMessage({ pattern, text });
    });
}
