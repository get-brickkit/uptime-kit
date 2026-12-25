/** Custom CSS with everything that could close its `<style>` or load another site taken out. */
export const safeCss = (css: string): string =>
    css
        .replace(/\\[0-9a-f]{1,6}\s?/gi, "")
        .replaceAll("\\", "")
        .replace(/<\/?\s*style/gi, "")
        .replace(/@import\b[^;]*;?/gi, "")
        .replace(/url\(\s*(['"]?)\s*(?:https?:|\/\/)[^)]*\)/gi, "url()")
        .replace(/(?:-webkit-)?image-set\(/gi, "not-image-set(");
