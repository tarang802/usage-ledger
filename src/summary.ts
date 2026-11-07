import { loadTenant } from './catalog.js';
import { LedgerError } from './errors.js';
import type { Ledger } from './ledger.js';
import { ensurePeriodAt, PERIOD_COLUMNS, type PeriodRow } from './periods.js';

export interface MeterSummary {
  meter: string;
  unit: string;
  total_qty: bigint;
  event_count: bigint;
  quota: { limit_qty: bigint; used_qty: bigint; remaining_qty: bigint } | null;
}

export interface UsageSummary {
  period: PeriodRow;
  meters: MeterSummary[];
}

/** Totals for one period (default: the current one) from the rollups, summed over shards. */
export async function getUsageSummary(ledger: Ledger, tenantId: string, periodId?: bigint): Promise<UsageSummary> {
  const tenant = await loadTenant(ledger.pool, tenantId);
  let period: PeriodRow | null;
  if (periodId === undefined) {
    period = await ensurePeriodAt(ledger, tenant, ledger.now());
    if (!period) throw new LedgerError('not_started', 'the subscription has not started yet', 404);
  } else {
    const { rows } = await ledger.pool.query<PeriodRow>(
      `select ${PERIOD_COLUMNS} from billing_periods where id = $1 and tenant_id = $2`,
      [periodId, tenantId],
    );
    period = rows[0] ?? null;
    if (!period) throw new LedgerError('unknown_period', `period ${periodId} not found for this tenant`, 404);
  }

  const { rows } = await ledger.pool.query<{
    key: string;
    unit: string;
    total_qty: bigint;
    event_count: bigint;
    limit_qty: bigint | null;
    used_qty: bigint | null;
  }>(
    `select m.key, m.unit,
            coalesce((select sum(total_qty) from rollups r where r.period_id = $1 and r.meter_id = m.id), 0)::bigint as total_qty,
            coalesce((select sum(event_count) from rollups r where r.period_id = $1 and r.meter_id = m.id), 0)::bigint as event_count,
            (select sum(limit_qty) from quotas q where q.period_id = $1 and q.meter_id = m.id)::bigint as limit_qty,
            (select sum(used_qty) from quotas q where q.period_id = $1 and q.meter_id = m.id)::bigint as used_qty
     from plan_prices pp join meters m on m.id = pp.meter_id
     where pp.plan_id = $2
     order by m.key`,
    [period.id, period.plan_id],
  );
  return {
    period,
    meters: rows.map((r) => ({
      meter: r.key,
      unit: r.unit,
      total_qty: r.total_qty,
      event_count: r.event_count,
      quota:
        r.limit_qty === null || r.used_qty === null
          ? null
          : { limit_qty: r.limit_qty, used_qty: r.used_qty, remaining_qty: r.limit_qty - r.used_qty },
    })),
  };
}
