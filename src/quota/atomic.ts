import type { Queryable } from '../db/pool.js';
import type { QuotaKey } from './key.js';

/**
 * Reserve qty against a quota held in `shards` counter rows, each with its own slice of
 * the limit. Returns the shard charged (the caller uses it for the rollup too), or null
 * when the remaining quota is too small.
 *
 * Fast path: one conditional UPDATE on one randomly chosen shard. The check and the
 * increment happen in the same statement under the row lock, so concurrent reservations
 * queue on the row and each sees the previous result: a shard can never pass its slice,
 * so the quota can never pass its limit. With one shard this is the whole algorithm.
 *
 * Spill path (shards > 1, chosen shard short): lock every shard in ascending order and
 * take the quantity from whatever is left across them. Every spiller locks in the same
 * order, so spills cannot deadlock each other. The spill keeps the guarantee exact in the
 * other direction too: a request is refused only when the total remaining really is too
 * small.
 *
 * A failed fast-path UPDATE is NOT lock-free. Under READ COMMITTED, an UPDATE that waited
 * for a concurrent writer locks the newest row version before re-checking its WHERE clause,
 * and keeps that lock even when the re-check fails and nothing is updated. A spiller would
 * then sweep 0..N while already holding shard `first`, out of order, and deadlock. So with
 * more than one shard the fast path runs in a savepoint that is rolled back on failure,
 * which releases the lock before the sweep.
 */
export async function reserveAtomic(tx: Queryable, key: QuotaKey, qty: bigint, shards = 1, random: () => number = Math.random): Promise<number | null> {
  const first = shards === 1 ? 0 : Math.floor(random() * shards);
  if (shards > 1) await tx.query('savepoint quota_fast_path');
  const res = await tx.query(
    `update quotas set used_qty = used_qty + $5
     where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = $4
       and used_qty + $5 <= limit_qty`,
    [key.tenantId, key.meterId, key.periodId, first, qty],
  );
  if (res.rowCount === 1) return first;
  if (shards === 1) return null;
  await tx.query('rollback to savepoint quota_fast_path');

  const { rows } = await tx.query<{ shard: number; limit_qty: bigint; used_qty: bigint }>(
    `select shard, limit_qty, used_qty from quotas
     where tenant_id = $1 and meter_id = $2 and period_id = $3 order by shard for update`,
    [key.tenantId, key.meterId, key.periodId],
  );
  let need = qty;
  const takes: [number, bigint][] = [];
  for (const r of rows) {
    const free = r.limit_qty - r.used_qty;
    if (free <= 0n) continue;
    const take = free < need ? free : need;
    takes.push([r.shard, take]);
    need -= take;
    if (need === 0n) break;
  }
  if (need > 0n) return null;
  for (const [shard, take] of takes) {
    await tx.query(
      'update quotas set used_qty = used_qty + $5 where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = $4',
      [key.tenantId, key.meterId, key.periodId, shard, take],
    );
  }
  return takes[0]![0];
}
