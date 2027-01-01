import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { configDir, homePaths, writeSecretJson, newToken, DEFAULT_PORT, loadConfigFile, CONFIG_SCHEMA_VERSION, type CoordinatorConfigFile } from "@maison/shared";

export interface CoordinatorConfig {
  host: string;
  port: number;
  /** URL other machines use to reach this coordinator, e.g. http://mac-mini.local:7878 */
  publicUrl: string;
  /**
   * When false (default), the MCP endpoint, REST API and worker socket accept requests without tokens:
   * fine for a trusted home LAN. Set true to require the tokens below.
   */
  requireAuth: boolean;
  /** Token workers present to register (Authorization: Bearer ...). */
  enrollmentToken: string;
  /** Token MCP clients and the CLI present. */
  clientToken: string;
  /** How long a dashboard sign-in lasts (hours, default 24). */
  sessionHours?: number;
  checkForUpdates?: boolean;
  /** HTTPS: "auto", "off" or the owner's own files. An existing config without it stays on plain HTTP. */
  tls?: "auto" | "off" | { cert: string; key: string };
  /** Switch-over grace window end (ISO): plain HTTP and requests without keys still work until then. */
  graceUntil?: string;
  /** Accept enrollmentToken/clientToken (default true). */
  legacyTokens?: boolean;
  /** With HTTPS on, still accept plain HTTP too (set by switch-over abort, so machines on either keep working). */
  plainHttp?: boolean;
  /** Default job timeout. */
  defaultTimeoutSec: number;
  /** A job pinned to one worker fails when that worker has been offline this long (seconds). */
  pinnedOfflineGraceSec: number;
  /** Delete jobs + logs older than this. */
  retentionDays: number;
  mdns: boolean;
  /** Max upload size for one bundle. */
  maxBundleMB: number;
  /** Job artifacts: most a job may keep (uncompressed), days they are kept, free space left untouched on the data volume. */
  artifactMaxMB: number;
  /** A plugin job's outputs (renders, encodes): their own cap, as they are the result, not a by-product. */
  pluginOutputMaxMB: number;
  artifactRetentionDays: number;
  artifactMinFreeMB: number;
  /** Render inputs unused this many days are deleted. */
  assetRetentionDays: number;
  /** More folders of tool and plugin definitions besides the built-in plugins/. */
  definitions?: string[];
  /** Plugins repositories bring with them that the owner approved (repo, plugin, content hash). */
  approvedPlugins?: CoordinatorConfigFile["approvedPlugins"];
  disabledPlugins?: string[];
  profiles?: CoordinatorConfigFile["profiles"];
  clientProfiles?: Record<string, string>;
  /** Job isolation. Off unless the owner turns it on, on the Settings page or in the file. */
  sandbox?: CoordinatorConfigFile["sandbox"];
  /** Scheduled jobs: quiet hours every schedule keeps, the daily digest. */
  scheduling?: CoordinatorConfigFile["scheduling"];
  /** AI coding agents: loop protection, daily caps, default budgets. */
  agents?: CoordinatorConfigFile["agents"];
  /**
   * Extra host names clients may use to reach the coordinator (Host header). IP addresses, localhost,
   * *.local and this machine's own name are always accepted; anything else is refused (DNS rebinding).
   */
  allowedHosts: string[];
  /** Browser origins allowed to call the API (e.g. a local MCP inspector). Requests with any other Origin are refused. */
  allowedOrigins: string[];
  /**
   * Bare git repositories served read-only at /git/<name> (git's "dumb HTTP" protocol), e.g.
   * { "maison.git": "/path/to/maison.git" }. A checkout on another machine can fetch Maison itself from here.
   * Default: the maison.git next to this checkout, if there is one.
   */
  gitRepos?: Record<string, string>;
  /**
   * AI failure summaries from local model servers on workers. Off by default; turned on after the
   * eval (scripts/llm-eval.mjs) passes. Attached after the verdict, never delaying or changing it.
   */
  aiSummaries: boolean;
  /** Workers whose model server to use, in order (primary first). Empty: any worker with a pinned model. */
  aiSummaryWorkers: string[];
  /** Optional: call a worker's model server at this URL instead of the one it advertises (workerId -> base URL). */
  aiServerUrls?: Record<string, string>;
  /** Concurrent requests per model server through /v1 and summaries together (default 2; 1 = summaries never compete). */
  llmConcurrency: number;
  /** Local model servers: exposed, allowed to load, registered by URL. */
  models?: import("./models.js").ModelsConfig;
}

export const coordinatorConfigPath = () => process.env.MAISON_COORDINATOR_CONFIG ?? path.join(configDir(), "coordinator.json");

function localHostname(): string {
  const h = os.hostname();
  return h.includes(".") ? h : `${h}.local`;
}

/** What a setting is when the file leaves it out; also when it is taken out while the coordinator runs. */
export const DEFAULTS = {
  defaultTimeoutSec: 1800,
  pinnedOfflineGraceSec: 600,
  retentionDays: 14,
  maxBundleMB: 2048,
  artifactMaxMB: 500,
  pluginOutputMaxMB: 20480,
  artifactRetentionDays: 7,
  artifactMinFreeMB: 2048,
  assetRetentionDays: 30,
};

/**
 * Load config (JSONC, schema-checked, upgraded in place when older), creating it with fresh tokens on first run.
 * Defaults fill what the file leaves out, in memory; the file is only written when created or when it lacks tokens.
 */
/** `initPort`: the port a new config gets (init --port); an existing config keeps its own. */
export function loadOrInitConfig(initPort?: number) {
  const file = coordinatorConfigPath();
  const { data: existing, notes } = loadConfigFile(file, "coordinator");
  const port = existing?.port ?? initPort ?? DEFAULT_PORT;
  if (existing && initPort !== undefined && existing.port !== undefined && existing.port !== initPort)
    notes.push(`${file} already sets port ${existing.port}; --port ${initPort} applies only to a new config (change "port" there and restart to move it)`);
  const config: CoordinatorConfig = {
    host: "::", // dual-stack: some clients resolve <host>.local to an IPv6 link-local address first
    port,
    publicUrl: `http://${localHostname()}:${port}`,
    // New installs require keys; a config from before keeps what it says.
    requireAuth: !existing,
    ...(existing ? {} : { tls: "auto" as const }),
    enrollmentToken: newToken("bmw"),
    clientToken: newToken("bmc"),
    ...DEFAULTS,
    mdns: true,
    allowedHosts: [],
    allowedOrigins: [],
    aiSummaries: false,
    aiSummaryWorkers: [],
    llmConcurrency: 2,
    ...(existing as Partial<CoordinatorConfig>),
  };
  delete (config as any).$schema;
  delete (config as any).schemaVersion;
  if (!existing) writeSecretJson(file, { schemaVersion: CONFIG_SCHEMA_VERSION.coordinator, ...config });
  else if (!existing.enrollmentToken || !existing.clientToken) {
    fs.copyFileSync(file, `${file}.bak`);
    fs.chmodSync(`${file}.bak`, 0o600);
    writeSecretJson(file, { ...existing, schemaVersion: CONFIG_SCHEMA_VERSION.coordinator, enrollmentToken: config.enrollmentToken, clientToken: config.clientToken });
    notes.push(`${file}: added the missing token(s); the old file is kept as ${file}.bak`);
  }
  return { config, created: !existing, file, paths: homePaths(), notes };
}
