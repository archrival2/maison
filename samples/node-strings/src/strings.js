export const upper = (s) => s.toUpperCase();
export const reverse = (s) => [...s].reverse().join("");
// Deliberate bug that test/state/mcp-stdio.test.mjs finds, and fixes as an uncommitted change.
export const capitalize = (s) => s.toLowerCase();
