const ts = () => new Date().toISOString();
/** Errors logged since start (shown on the dashboard). */
export const logStats = { errors: 0 };
export const log = {
  info: (m: string) => console.log(`${ts()} INFO  ${m}`),
  warn: (m: string) => console.warn(`${ts()} WARN  ${m}`),
  error: (m: string, e?: unknown) => {
    logStats.errors++;
    console.error(`${ts()} ERROR ${m}${e ? `: ${(e as Error)?.stack ?? e}` : ""}`);
  },
};
