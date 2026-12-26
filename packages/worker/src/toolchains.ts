// Which of a machine's .NET installs a job gets. The one on PATH, unless the project's global.json or --version needs
// another; then that one goes first on PATH.
import fs from "node:fs";
import path from "node:path";
import { pickInstall, readInside, sdkText, sdkWant, type ToolchainInstall } from "@maison/shared";
import { findUp } from "./adapters.js";

/** The install to put first on PATH, and why; undefined when the job runs with PATH as it is. */
export function chooseInstall(
  all: ToolchainInstall[],
  o: { dir: string; root: string; version?: string; dotnetJob?: boolean },
): { install: ToolchainInstall; why: string } | undefined {
  const installs = all.filter((i) => i.onPath || fs.existsSync(i.root));
  const at = findUp(o.dir, o.root, ["global.json"]);
  let want;
  try {
    want = at && sdkWant(readInside(o.root, path.join(at, "global.json")).toString("utf8"));
  } catch {}
  const why = [want && `global.json asks for ${sdkText(want)}`, o.version && `--version ${o.version}`].filter(Boolean).join("; ");
  const fit = why ? pickInstall(installs, { want: want || undefined, version: o.version }) : undefined;
  if (fit) return fit.onPath ? undefined : { install: fit, why };
  // None fits: .NET's own message says what is missing. With none on PATH there would be no .NET to say it.
  return o.dotnetJob && installs[0] && !installs[0].onPath ? { install: installs[0], why: "none is on PATH" } : undefined;
}

/** `env` with an install first on PATH and as DOTNET_ROOT, and without the DOTNET_ROOT_X64 of another. */
export function withInstall(env: NodeJS.ProcessEnv, i: ToolchainInstall): NodeJS.ProcessEnv {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !/^DOTNET_ROOT($|_|\()/i.test(k)));
  const key = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  return { ...out, [key]: [i.root, out[key]].filter(Boolean).join(path.delimiter), DOTNET_ROOT: i.root };
}
