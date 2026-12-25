// Types for scripts/folders.mjs, which `maison setup` imports.
export const LOW: { data: number; work: number };
export function absolute(p: string): string;
export function freeAt(p: string): number | undefined;
export function gb(b: number | undefined): string;
export function maisonOwn(dir: string, kind: "data" | "work"): boolean;
export function othersIn(dir: string): string[];
export function describeExisting(dir: string): Promise<string>;
export function problem(dir: string, kind: "data" | "work", repo?: string): string | undefined;
export function prepare(dir: string, say?: (s: string) => void): void;
export function restrictCheckout(repo: string, say?: (s: string) => void): void;
export function recordedWork(data: string): string | undefined;
export function recordWork(data: string, work: string): void;
export function choose(
  o: { role: "worker" | "coordinator" | "both"; data?: string; work?: string; defaultData?: string; cacheFrom?: string; repo?: string; say?: (s: string) => void },
  ask: ((q: string) => Promise<string>) | undefined,
): Promise<{ data: string; work: string }>;
