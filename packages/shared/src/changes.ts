// What a version is called, and which entries of the changelog came after it.
export interface Built {
  version: string;
  builtAt?: string;
  testBuild?: boolean;
}
export interface Change {
  version: string;
  at: string | null;
  text: string;
}

/** "0.3.0"; a test build has its time too, as many share a version. Pages and commands show it with localTimes (model.js). */
export function versionName(b: Built): string {
  return b.testBuild && b.builtAt ? `${b.version} (${b.builtAt})` : b.version;
}

const newer = (a: string, b: string) => {
  const n = (v: string) => v.split("-")[0]!.split(".").map(Number);
  const [x, y] = [n(a), n(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};
/** The entries written after `from` was built. */
export const changesSince = (from: Built, list: Change[]): string[] => list.filter((c) => (c.at && from.builtAt ? Date.parse(c.at) > Date.parse(from.builtAt) : newer(c.version, from.version))).map((c) => c.text);

