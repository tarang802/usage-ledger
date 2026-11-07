import { withTx } from './db/pool.js';
import type { TenantContext } from './catalog.js';
import type { Ledger } from './ledger.js';

export interface PeriodRow {
  id: bigint;
  tenant_id: string;
  plan_id: bigint;
  start_at: Date;
  end_at: Date;
  status: 'open' | 'closed';
  closed_at: Date | null;
}

export const PERIOD_COLUMNS = 'id, tenant_id, plan_id, start_at, end_at, status, closed_at';

/** anchor + n calendar months, in UTC. Anchors stop at day 28, so no month overflows. */
export function addMonthsUtc(anchor: Date, n: number): Date {
  return new Date(
    Date.UTC(
      anchor.getUTCFullYear(),
      anchor.getUTCMonth() + n,
      anchor.getUTCDate(),
      anchor.getUTCHours(),
      anchor.getUTCMinutes(),
      anchor.getUTCSeconds(),
      anchor.getUTCMilliseconds(),
    ),
  );
}

/** Index of the period containing `at`: period n covers [anchor + n months, anchor + n+1 months). */
export function periodIndexAt(anchor: Date, at: Date): number {
  let n = (at.getUTCFullYear() - anchor.getUTCFullYear()) * 12 + (at.getUTCMonth() - anchor.getUTCMonth());
  while (addMonthsUtc(anchor, n) > at) n--;
  while (addMonthsUtc(anchor, n + 1) <= at) n++;
  return n;
}

/**
 * The period containing `at`, creating it if needed. Returns null before the subscription
 * starts. Periods are created contiguously from the anchor, so there is never a gap that a
 * late event could reopen. New periods get their quota rows here, split across shards.
 * Runs in its own transaction so the period survives even if the caller's work rolls back.
 */
export async function ensurePeriodAt(ledger: Ledger, tenant: TenantContext, at: Date): Promise<PeriodRow | null> {
  const found = await findPeriodAt(ledger, tenant.id, at);
  if (found) return found;
  const n = periodIndexAt(tenant.periodAnchor, at);
  if (n < 0) return null;

  await withTx(ledger.pool, async (tx) => {
    const latest = await tx.query<{ start_at: Date | null }>(
      'select max(start_at) as start_at from billing_periods where tenant_id = $1',
      [tenant.id],
    );
    const latestStart = latest.rows[0]?.start_at ?? null;
    const from = latestStart ? periodIndexAt(tenant.periodAnchor, latestStart) + 1 : 0;
    if (from > n) return; // created concurrently
    const starts: Date[] = [];
    const ends: Date[] = [];
    for (let k = from; k <= n; k++) {
      starts.push(addMonthsUtc(tenant.periodAnchor, k));
      ends.push(addMonthsUtc(tenant.periodAnchor, k + 1));
    }
    const inserted = await tx.query<{ id: bigint }>(
      `insert into billing_periods (tenant_id, plan_id, start_at, end_at)
       select $1, $2, s, e from unnest($3::timestamptz[], $4::timestamptz[]) as t(s, e)
       on conflict (tenant_id, start_at) do nothing
       returning id`,
      [tenant.id, tenant.planId, starts, ends],
    );
    if (inserted.rowCount === 0) return;
    const shards = ledger.config.quotaShards;
    // limit / shards each, with the remainder spread over the first shards
    await tx.query(
      `insert into quotas (tenant_id, meter_id, period_id, shard, limit_qty)
       select p.tenant_id, pp.meter_id, p.id, s.shard,
              pp.quota_qty / $2 + case when s.shard < pp.quota_qty % $2 then 1 else 0 end
       from billing_periods p
       join plan_prices pp on pp.plan_id = p.plan_id and pp.quota_qty is not null
       cross join generate_series(0, $2 - 1) as s(shard)
       where p.id = any($1::bigint[])
       on conflict do nothing`,
      [inserted.rows.map((r) => r.id), shards],
    );
  });
  return findPeriodAt(ledger, tenant.id, at);
}

async function findPeriodAt(ledger: Ledger, tenantId: string, at: Date): Promise<PeriodRow | null> {
  const { rows } = await ledger.pool.query<PeriodRow>(
    `select ${PERIOD_COLUMNS} from billing_periods where tenant_id = $1 and start_at <= $2 and end_at > $2`,
    [tenantId, at],
  );
  return rows[0] ?? null;
}
