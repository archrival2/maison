// Maison's releases on GitHub: what the latest one is, and its files. Only the coordinator asks, and the request says
// nothing about the pool. The checksums are from the same place as the files: they catch a damaged download, not a
// release that shouldn't be there.
import { RELEASE_ID, ReleaseError, releaseId, type ReleaseInfo, type Releases } from "./releases.js";
import type { Change } from "@maison/shared";

export const GITHUB = "https://github.com/archrival2/maison/releases";

/** The latest release, as far as the Updates page needs it. */
export interface Found {
  id: string;
  version: string;
  commit: string;
  tag: string;
  builtAt: string;
  changes: Change[];
}

/** Why GitHub was no help, as words that a full stop or a time can follow. */
export class GitHubError extends Error {}

const MB = 1024 * 1024;

async function get(url: string, maxBytes: number, seconds: number, closed: AbortSignal): Promise<Buffer> {
  let r: Response;
  const parts: Uint8Array[] = [];
  try {
    r = await fetch(url, { headers: { "user-agent": "maison" }, signal: AbortSignal.any([closed, AbortSignal.timeout(seconds * 1000)]) });
    // GitHub sends its files from another address, which has to be HTTPS too.
    if (new URL(r.url).protocol !== new URL(url).protocol) throw new Error(`sent on to ${r.url}`);
    let bytes = 0;
    if (r.ok)
      for await (const part of r.body ?? []) {
        if ((bytes += part.length) > maxBytes) break;
        parts.push(part);
      }
    else await r.body?.cancel();
    if (bytes > maxBytes) parts.length = 0;
  } catch (e) {
    throw new GitHubError("Couldn't reach GitHub", { cause: e });
  }
  if (!r.ok) throw new GitHubError(`GitHub answered with an error (${r.status})`);
  return Buffer.concat(parts);
}

function read(body: Buffer): Found {
  try {
    const x = JSON.parse(body.toString("utf8")), id = releaseId(x.version, x.commit);
    if (x.name === "maison" && !x.testBuild && RELEASE_ID.test(id) && x.tag === `v${x.version}` && Date.parse(x.builtAt))
      return { id, version: x.version, commit: x.commit, tag: x.tag, builtAt: x.builtAt, changes: (Array.isArray(x.changes) ? x.changes : []).filter((c: any) => typeof c?.text === "string" && typeof c.version === "string") };
  } catch {}
  throw new GitHubError("GitHub's answer isn't a Maison release");
}

export const latest = async (from: string, closed: AbortSignal): Promise<Found> => read(await get(`${from}/latest/download/release.json`, 2 * MB, 30, closed));

/** Gets a release's files into the pool's own releases, which check each against its SHA-256. */
export async function download(from: string, r: Found, releases: Releases, closed: AbortSignal): Promise<void> {
  const file = (name: string, mb: number) => get(`${from}/download/${r.tag}/${name}`, mb * MB, 600, closed);
  try {
    const index = await file("release.json", 2);
    const put = () => releases.put(r.id, "release.json", index);
    let archives: ReleaseInfo["archives"];
    try {
      ({ archives } = put());
    } catch (e) {
      // Other files under this name. It can only be half a release: a whole one isn't downloaded again.
      if (!(e instanceof ReleaseError) || e.status !== 409) throw e;
      releases.remove(r.id);
      ({ archives } = put());
    }
    for (const a of archives) if (!a.present) releases.put(r.id, a.file, await file(a.file, 200));
  } catch (e) {
    if (!(e instanceof ReleaseError)) throw e;
    throw new GitHubError(/SHA-256 \w+ is not/.test(e.message) ? "A file was damaged on the way" : "It changed on GitHub. Check for updates again", { cause: e });
  }
}
