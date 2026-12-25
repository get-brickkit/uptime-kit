type Ask = { pattern: string; flags: string; texts: string[] };
addEventListener("message", (e: MessageEvent<Ask>) => {
    let found: boolean[] | null;
    try {
        const re = new RegExp(e.data.pattern, e.data.flags);
        found = e.data.texts.map((text) => re.test(text));
    } catch {
        found = null;
    }
    postMessage(found);
});
