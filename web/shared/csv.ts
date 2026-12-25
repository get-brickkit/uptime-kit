/** A spreadsheet runs a cell that starts like a formula, and an address may start that way. */
const cell = (value: string) => {
    const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
    return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

export const csvOf = (rows: readonly (readonly string[])[]) =>
    rows.map((row) => `${row.map(cell).join(",")}\r\n`).join("");
