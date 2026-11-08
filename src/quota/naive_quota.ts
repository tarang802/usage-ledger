import type { Queryable } from '../db/pool.js';
import type { QuotaKey } from './key.js';

/**
 * THE WRONG VERSION, kept on purpose.
 *
 * Read the counter, decide in application code, write the new absolute value back. Under
 * READ COMMITTED two requests can both read used=995, both decide 995+1 <= 1000, and both
 * write 996: two events admitted, one counted. With enough concurrency the ledger admits far
 * more than the limit while the counter still looks fine. tests/quota.test.ts shows it.
 *
 * The same function is correct under SERIALIZABLE (see serializable.ts): the second writer
 * gets a serialization failure and retries with a fresh read.
 *
 * Works on shard 0 only: run it with QUOTA_SHARDS=1.
 *
 * raceWindowMs widens the gap between read and write so the race shows up reliably in a
 * test; production code has the same gap, just shorter.
 */
export async function reserveNaive(tx: Queryable, key: QuotaKey, qty: bigint, raceWindowMs = 0): Promise<boolean> {
  const { rows } = await tx.query<{ limit_qty: bigint; used_qty: bigint }>(
    'select limit_qty, used_qty from quotas where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = 0',
    [key.tenantId, key.meterId, key.periodId],
  );
  const row = rows[0];
  if (!row) throw new Error('reserveNaive: no quota row');
  if (row.used_qty + qty > row.limit_qty) return false;
  if (raceWindowMs > 0) await new Promise((resolve) => setTimeout(resolve, raceWindowMs));
  await tx.query(
    'update quotas set used_qty = $4 where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = 0',
    [key.tenantId, key.meterId, key.periodId, row.used_qty + qty],
  );
  return true;
}
