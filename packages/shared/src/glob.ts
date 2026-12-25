// Globs over "/"-separated relative paths, for artifacts and a plugin's repository files.

/** A name pattern whose only wildcard is *, matched against a whole name (repositories, models, secrets). */
export const globRe = (p: string, caseInsensitive = false) => new RegExp(`^${p.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`, caseInsensitive ? "i" : "");
/**
 * A glob as a regex over "/"-separated relative paths: ** any depth, * and ? within one name. A pattern without
 * "/" matches a file name at any depth ("*.trx"); with one, a path from the top ("**\/bin/Release/**", "out/*.zip").
 */
export function globToRegExp(glob: string, caseInsensitive = process.platform === "win32"): RegExp {
  let g = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "");
  if (!g.includes("/")) g = `**/${g}`;
  if (g.endsWith("/")) g += "**";
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      const slashAfter = g[i + 2] === "/";
      const atStart = i === 0 || g[i - 1] === "/";
      if (atStart && slashAfter) {
        re += "(?:.*/)?"; // "**/": zero or more folders
        i += 2;
      } else if (atStart && i + 2 === g.length) {
        re += ".*"; // trailing "/**": everything below
        i += 1;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, caseInsensitive ? "i" : "");
}
