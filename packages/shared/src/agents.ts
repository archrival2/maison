// The AI coding agents Maison runs: one list, so a new one is added in one place. MCP clients that `maison
// setup` can point at Maison (the CLI's access.ts, with opencode) are another list.
import { z } from "zod";

export const AGENT_NAMES = ["claude", "codex", "copilot"] as const;
export type AgentName = (typeof AGENT_NAMES)[number];
export const AgentNameSchema = z.enum(AGENT_NAMES);
/** An agent, or auto: Maison picks by preference, cost and quota. */
export const AGENT_CHOICES = [...AGENT_NAMES, "auto"] as const;
export type AgentChoice = (typeof AGENT_CHOICES)[number];
export const AgentChoiceSchema = z.enum(AGENT_CHOICES);

/** "a, b or c". */
export const orList = (words: readonly string[]) => (words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} or ${words.at(-1)}`);
