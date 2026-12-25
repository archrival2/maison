import { setTimeout as sleep } from "node:timers/promises";

/** An answer that says "not now": the coordinator is starting, or something in front of it doesn't reach it. */
export const awayStatus = (status: number) => status === 502 || status === 503 || status === 504;

/** A fetch that got no answer, or whose answer broke off (Node's words for both), or one with an awayStatus. */
export const away = (e: any): boolean => awayStatus(e?.status) || (e instanceof TypeError && /^(fetch failed|terminated)$/.test(e.message));

/**
 * `fn`, again while the coordinator is away (it restarts, the network drops), until it was away for `forMs` in all. The
 * time in which an answer came in doesn't count, and `moved` starts the count anew: it changes when an attempt got
 * further than the one before. Any other failure, and `signal`, end it at once.
 */
export async function whileAway<T>(fn: () => Promise<T>, o: { signal?: AbortSignal; forMs?: number; moved?: () => number } = {}): Promise<T> {
  let gone = 0;
  let at = o.moved?.();
  for (let wait = 500; ; wait = Math.min(wait * 2, 10_000)) {
    const from = performance.now();
    try {
      return await fn();
    } catch (e) {
      o.signal?.throwIfAborted();
      if (!away(e)) throw e;
      if (o.moved?.() !== at) (gone = 0), (at = o.moved?.()), (wait = 500);
      gone += wait + ((e as Error).message === "terminated" ? 0 : performance.now() - from);
      if (gone > (o.forMs ?? 120_000)) throw e;
      await sleep(wait, undefined, { signal: o.signal }).catch(() => {});
      o.signal?.throwIfAborted();
    }
  }
}

/** fn for each item, four at a time, the results in the items' order. The first error is thrown at once; no item is started after it. */
export async function fourAtOnce<T, R>(items: T[], fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i).catch((e) => ((next = items.length), Promise.reject(e)));
    }
  };
  await Promise.all([lane(), lane(), lane(), lane()]);
  return out;
}
