addEventListener("message", (e: MessageEvent<{ pattern: string; texts: string[] }>) => {
    let found: boolean[] | null;
    try {
        const re = new RegExp(e.data.pattern);
        found = e.data.texts.map((text) => re.test(text));
    } catch {
        found = null;
    }
    postMessage(found);
});
