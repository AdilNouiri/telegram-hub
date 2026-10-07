/**
 * Records which event ids were already handled. `claim` must be atomic: it returns true
 * for exactly one caller per key. A database table with a unique key on the event id,
 * written in the same transaction as the side effect, is the reliable implementation.
 */
export interface IdempotencyStore {
  claim(key: string): boolean | Promise<boolean>;
  /** Forgets a claim whose handler failed, so the redelivered event can run again. */
  release(key: string): void | Promise<void>;
}

/**
 * In-process store: protects against redeliveries to the same running process only.
 * It forgets everything on restart and is not shared between replicas.
 */
export function memoryIdempotencyStore(options: { ttlMs?: number; maxEntries?: number } = {}): IdempotencyStore {
  const ttlMs = options.ttlMs ?? 24 * 60 * 60 * 1000;
  const maxEntries = options.maxEntries ?? 10_000;
  const seen = new Map<string, number>();
  return {
    claim(key) {
      const now = Date.now();
      const expiresAt = seen.get(key);
      if (expiresAt !== undefined && expiresAt > now) return false;
      seen.delete(key);
      seen.set(key, now + ttlMs);
      while (seen.size > maxEntries) {
        const oldest = seen.keys().next().value;
        if (oldest === undefined) break;
        seen.delete(oldest);
      }
      return true;
    },
    release(key) {
      seen.delete(key);
    },
  };
}

/**
 * Runs `handler` only if `key` (usually `event.id`) was not claimed before.
 * Returns `{ ran: false }` for a duplicate. A failing handler releases its claim and rethrows.
 */
export async function runOnce<T>(
  store: IdempotencyStore,
  key: string,
  handler: () => T | Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  if (!(await store.claim(key))) return { ran: false };
  try {
    return { ran: true, result: await handler() };
  } catch (error) {
    await store.release(key);
    throw error;
  }
}
