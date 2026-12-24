addEventListener("message", (e: MessageEvent<{ pattern: string; text: string }>) => {
    let ok: boolean | null;
    try {
        ok = new RegExp(e.data.pattern).test(e.data.text);
    } catch {
        ok = null;
    }
    postMessage(ok);
});
