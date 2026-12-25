import crypto from "node:crypto";

/**
 * What a key may do. `owner` may do everything, including keys; the others are independent and a key
 * carries one or more of them:
 *  - settings: change the pool's settings (re-benchmark or forget a worker; later the dashboard's settings)
 *  - submit:   run jobs and plugins, push code and render inputs, cancel
 *  - read:     status, workers, jobs, logs, artifacts
 *  - models:   the OpenAI-compatible /v1 gateway and the model tools only
 *  - worker:   a worker's own key (its socket, the code and inputs it fetches, the artifacts it uploads)
 *  - helper:   a per-user helper's own key: its socket only
 */
export const SCOPES = ["owner", "settings", "submit", "read", "models", "worker", "helper"] as const;
export type Scope = (typeof SCOPES)[number];

export function parseScopes(s: string | string[]): Scope[] {
  const list = (Array.isArray(s) ? s : s.split(",")).map((x) => x.trim()).filter(Boolean);
  const bad = list.filter((x) => !(SCOPES as readonly string[]).includes(x));
  if (bad.length) throw new Error(`unknown scope${bad.length > 1 ? "s" : ""} ${bad.join(", ")} (scopes: ${SCOPES.join(", ")})`);
  if (!list.length) throw new Error(`a key needs at least one scope (${SCOPES.join(", ")})`);
  return [...new Set(list)] as Scope[];
}

/** Whether scopes allow `need`: owner allows everything. */
export const allows = (scopes: readonly string[], need: Scope) => scopes.includes("owner") || scopes.includes(need);

/** A new key: "mk_" + 43 characters of randomness (256 bits). Shown once; only its hash is kept. */
export const newKey = () => `mk_${crypto.randomBytes(32).toString("base64url")}`;

/** How keys, sign-in links and session cookies are stored: SHA-256 (they are random, so no slow hash is needed). */
export const secretHash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
