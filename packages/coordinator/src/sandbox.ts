// Which jobs run sandboxed, and the network they get. A job is sandboxed when it asks (--sandbox), when its
// client's profile says so, when it is an agent, or when its repository isn't trusted and the owner turned that on
// (sandbox.untrustedRepos: "sandbox"; off by default). A sandboxed job needs a worker that has the
// fact `sandbox` (macOS and Linux workers that proved they can run one); with none, it is refused at once.
import type { CoordinatorConfigFile, Requirements } from "@maison/shared";
import { globRe } from "@maison/shared";

export type SandboxConfig = NonNullable<CoordinatorConfigFile["sandbox"]>;


export function repoTrusted(cfg: SandboxConfig | undefined, repo: string): boolean {
  return (cfg?.trustedRepos ?? []).some((p) => globRe(p, true).test(repo));
}

/**
 * Why this job runs sandboxed, or undefined. `trust` is the repository's verdict (trust.ts: the name and its first
 * commit); without one, the name alone decides.
 */
export function sandboxReason(cfg: SandboxConfig | undefined, job: { repoName: string; type: string; requirements?: Requirements; ownArgs?: boolean }, trust?: () => { trusted: boolean; why?: string }): string | undefined {
  if (job.type === "agent") return "an agent";
  if (job.requirements?.sandbox) return "asked for";
  // Plugins run the owner's approved tools on the repository's files: not by this rule, unless what the tool does is up
  // to a sender who isn't the owner (ownArgs).
  if (cfg?.untrustedRepos === "sandbox" && (job.type !== "plugin" || job.ownArgs)) {
    const t = job.ownArgs ? { trusted: false, why: "its sender writes the tool's own arguments" } : trust?.() ?? { trusted: repoTrusted(cfg, job.repoName), why: `repository ${job.repoName} isn't among the trusted ones` };
    if (!t.trusted) return t.why;
  }
  return undefined;
}

/** The requirements with the sandbox turned on and the worker facts it needs (plus the action's own, e.g. a Linux sandbox). */
export function withSandbox(req: Requirements | undefined, actionNeeds: string[] = []): Requirements {
  const needs = [...new Set([...(req?.needs ?? []), "sandbox", ...actionNeeds])];
  return { ...(req ?? {}), sandbox: true, needs };
}

/** The agents' providers (the hosts their CLIs call). */
export const AGENT_HOSTS: Record<string, string[]> = {
  claude: ["api.anthropic.com", "console.anthropic.com", "claude.ai", "statsig.anthropic.com"],
  codex: ["chatgpt.com", "*.chatgpt.com", "api.openai.com", "auth.openai.com"],
  copilot: ["api.githubcopilot.com", "*.githubcopilot.com", "api.github.com", "github.com"],
};

/** Hosts a sandboxed job may reach: its toolchain's (or plugin's) registries, the owner's extra ones, its agent's. */
export function allowHosts(cfg: SandboxConfig | undefined, o: { network?: string[]; agent?: string; agentType?: string[] }): string[] {
  return [...new Set([...(o.network ?? []), ...(o.agentType ?? []), ...(cfg?.allowHosts ?? []), ...(o.agent ? (AGENT_HOSTS[o.agent] ?? []) : [])])];
}
