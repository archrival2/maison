// What a job's environment (env from the client) may not set. The worker starts each job through a shell, and
// a sandboxed one through its sandbox's program: variables that load code into those (the dynamic loader's, the
// shell's start-up files and options) would run before the sandbox closes, and Maison's own would change the worker.
export const UNSAFE_ENV = /^(LD_.*|DYLD_.*|BASH_ENV|ENV|BASH_FUNC_.*|SHELLOPTS|BASHOPTS|PS4|IFS|MAISON_.*|BUILDMESH_.*)$/i;

/** The names among `env`'s that a job may not set. */
export function unsafeEnvNames(env: Record<string, string> | undefined): string[] {
  return Object.keys(env ?? {}).filter((k) => UNSAFE_ENV.test(k) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k));
}
