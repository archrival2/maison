// macOS launchd labels for Maison's services: io.github.archrival2.maison.<role>, the owner's GitHub name as the
// reverse-DNS prefix (Maison has no domain of its own). In older installs they were com.maison.<role>, a domain Maison
// doesn't own; those are still recognised for one release, so status and uninstall find an older install, and
// installing moves them.
export const LAUNCHD_PREFIX = "io.github.archrival2.maison";
export const LEGACY_LAUNCHD_PREFIX = "com.maison";

/** The launchd label of a role's service: coordinator, worker or helper. */
export const launchdLabel = (role: string) => `${LAUNCHD_PREFIX}.${role}`;
/** The label an older install used for it. */
export const legacyLaunchdLabel = (role: string) => `${LEGACY_LAUNCHD_PREFIX}.${role}`;

/**
 * Loads an agent, once launchd has let go of the one it replaces. `launchctl bootout` returns while the old one is
 * still stopping (a worker may take its ExitTimeOut, 20 s), and until that has ended `bootstrap` fails with "5:
 * Input/output error". `print` tells that apart from a plist launchd won't load, which gets only a few more tries.
 */
export async function launchdStart<R extends { status: number | null }>(
  run: (cmd: string, args: string[]) => R | Promise<R>,
  o: { domain: string; label: string; file: string; waitMs?: number; stepMs?: number },
): Promise<R> {
  const until = Date.now() + (o.waitMs ?? 40_000);
  for (let gone = 0; ; ) {
    const r = await run("launchctl", ["bootstrap", o.domain, o.file]);
    if (r.status === 0) return r;
    if ((await run("launchctl", ["print", `${o.domain}/${o.label}`])).status !== 0 && ++gone >= 4) return r;
    if (Date.now() >= until) return r;
    await new Promise((f) => setTimeout(f, o.stepMs ?? 500));
  }
}
