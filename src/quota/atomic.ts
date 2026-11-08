import type { Queryable } from '../db/pool.js';
import type { QuotaKey } from './key.js';

/**
 * Reserve qty with one conditional UPDATE. The check and the increment happen in the same
 * statement under the row lock, so concurrent reservations queue on the row and each one
 * sees the previous one's result: admitted quantity can never pass limit_qty.
 *
 * Returns false when the remaining quota is too small (zero rows updated).
 */
export async function reserveAtomic(tx: Queryable, key: QuotaKey, qty: bigint, shard = 0): Promise<boolean> {
  const res = await tx.query(
    `update quotas set used_qty = used_qty + $5
     where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = $4
       and used_qty + $5 <= limit_qty`,
    [key.tenantId, key.meterId, key.periodId, shard, qty],
  );
  return res.rowCount === 1;
}
