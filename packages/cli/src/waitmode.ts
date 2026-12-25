// When `maison run` waits until the job ends: only for a person at a terminal. An agent, a script or a pipe
// gets the limit (DEFAULT_WAIT_SEC, at most MAX_WAIT_SEC), so a call always returns in time.

/**
 * Environment variables that coding agents set in the shells they run. With one of them (or MAISON_AGENT=1), run
 * keeps its limit even at a terminal.
 */
export const AGENT_MARKERS = ["MAISON_AGENT", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "CODEX_THREAD_ID", "COPILOT_AGENT", "GEMINI_CLI", "OPENCODE", "CURSOR_AGENT", "AI_AGENT"];

export const agentShell = (env: NodeJS.ProcessEnv = process.env) => AGENT_MARKERS.some((k) => !!env[k] && env[k] !== "0");

export function waitsUntilDone(o: { wait?: string; json: boolean; stdoutTTY: boolean; stdinTTY: boolean; env?: NodeJS.ProcessEnv }): boolean {
  return o.wait === undefined && !o.json && o.stdoutTTY && o.stdinTTY && !agentShell(o.env);
}
