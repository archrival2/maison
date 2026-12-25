// The projects whose instructions for coding agents name the pool: setup's page adds and removes Maison's part of
// them, and the list is kept with this user's settings.
import fs from "node:fs";
import path from "node:path";
import { readJsonFile, writeSecretJson } from "@maison/shared";
import { AGENT_FILES, hasAgentDocs, initAgentDocs, removeAgentDocs } from "./agentDocs.js";
import { Refusal } from "./setup-admin.js";

const READ_ONLY = "Maison can't write in that folder.";

/** `file` is this user's cli.json. */
export function projectsOf(file: string, home: string) {
  const saved = (): string[] => {
    const l = readJsonFile<Record<string, unknown>>(file)?.agentProjects;
    return Array.isArray(l) ? l.filter((x) => typeof x === "string") : [];
  };
  const save = (agentProjects: string[]) => writeSecretJson(file, { ...readJsonFile<Record<string, unknown>>(file), agentProjects });
  /** The change, with a folder or a file that can't be written said in words. */
  const change = (dir: string, how: (dir: string) => unknown) => {
    try {
      // All of them first, so that none is changed when one can't be.
      for (const f of ["", ...AGENT_FILES]) if (fs.existsSync(path.join(dir, f))) fs.accessSync(path.join(dir, f), fs.constants.W_OK);
      how(dir);
    } catch (e) {
      if (["EACCES", "EPERM", "EROFS"].includes((e as NodeJS.ErrnoException).code ?? "")) throw new Refusal(READ_ONLY);
      throw e;
    }
  };
  return {
    /** Without the ones whose folder or text is gone. */
    list: () => saved().filter(hasAgentDocs),
    add: (dir: string) => {
      const s = fs.statSync(dir, { throwIfNoEntry: false });
      if (!s) throw new Refusal("That folder doesn't exist.");
      if (!s.isDirectory()) throw new Refusal("That's a file. Enter the project's folder.");
      // The home folder, or one that it is in.
      const up = path.relative(fs.realpathSync(dir), fs.realpathSync(home));
      if (!up.startsWith("..") && !path.isAbsolute(up)) throw new Refusal("Enter one project's folder, not your home folder.");
      change(dir, initAgentDocs);
      save([...new Set([...saved(), dir])]);
    },
    remove: (dir: string) => {
      if (!saved().includes(dir)) throw new Refusal("That project isn't in the list.");
      change(dir, removeAgentDocs);
      save(saved().filter((d) => d !== dir));
    },
  };
}
