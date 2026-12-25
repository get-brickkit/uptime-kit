/**
 * What to do after each test, whichever file it is in. Bun runs an `afterEach` of an imported module only for the
 * first file that imports it, and once when tests are repeated, so test/preload.ts holds the one that runs these.
 */
export const afterEachTest: (() => Promise<void>)[] = [];
