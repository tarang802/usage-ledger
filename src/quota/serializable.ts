import { pgCode, withTx, type Client, type Pool } from '../db/pool.js';

const RETRYABLE = new Set(['40001', '40P01']); // serialization_failure, deadlock_detected

export class RetriesExhausted extends Error {
  constructor(readonly retries: number, cause: unknown) {
    super(`transaction still conflicting after ${retries} retries`, { cause });
    this.name = 'RetriesExhausted';
  }
}

/**
 * Run fn in a SERIALIZABLE transaction, retrying the whole transaction when PostgreSQL
 * aborts it to keep the schedule serializable. Jittered exponential backoff, capped at 50 ms.
 */
export async function runSerializable<T>(
  pool: Pool,
  fn: (tx: Client) => Promise<T>,
  maxRetries: number,
  random: () => number = Math.random,
): Promise<{ value: T; retries: number }> {
  for (let retries = 0; ; retries++) {
    try {
      return { value: await withTx(pool, fn, 'serializable'), retries };
    } catch (err) {
      if (!RETRYABLE.has(pgCode(err) ?? '')) throw err;
      if (retries >= maxRetries) throw new RetriesExhausted(retries, err);
      const ceiling = Math.min(50, 2 ** retries);
      await new Promise((resolve) => setTimeout(resolve, random() * ceiling));
    }
  }
}
