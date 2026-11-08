import { withTx, type Client } from './db/pool.js';
import { loadTenant } from './catalog.js';
import { LedgerError } from './errors.js';
import type { Ledger } from './ledger.js';
import { ensurePeriodAt, PERIOD_COLUMNS, type PeriodRow } from './periods.js';

/**
 * The earliest open period after `after`, locked FOR SHARE so it cannot close until this
 * transaction commits. Loops if a close wins the race between finding and locking.
 */
export async function lockNextOpenPeriod(tx: Client, tenantId: string, after: Date): Promise<PeriodRow> {
  for (;;) {
    const candidate = await tx.query<{ id: bigint }>(
      "select id from billing_periods where tenant_id = $1 and status = 'open' and start_at > $2 order by start_at limit 1",
      [tenantId, after],
    );
    const id = candidate.rows[0]?.id;
    if (id === undefined) throw new LedgerError('no_open_period', 'no open period to bill the adjustment on', 409);
    const locked = await tx.query<PeriodRow>(`select ${PERIOD_COLUMNS} from billing_periods where id = $1 for share`, [id]);
    if (locked.rows[0]!.status === 'open') return locked.rows[0]!;
  }
}

export interface AdjustmentView {
  id: bigint;
  period_id: bigint;
  billed_period_id: bigint;
  meter: string;
  quantity_delta: bigint;
  reason: string;
}

/**
 * A manual correction to a closed period: positive to bill more, negative to credit.
 * Billed on the next open invoice at the origin period's tiers. The origin period's usage
 * may not go below zero.
 */
export async function createAdjustment(
  ledger: Ledger,
  input: { tenantId: string; periodId: bigint; meter: string; quantityDelta: bigint; reason: string },
): Promise<AdjustmentView> {
  if (input.quantityDelta === 0n) throw new LedgerError('invalid_adjustment', 'quantity_delta must not be zero');
  const tenant = await loadTenant(ledger.pool, input.tenantId);
  const meterId = tenant.meters.get(input.meter);
  if (meterId === undefined) throw new LedgerError('meter_not_in_plan', `meter ${input.meter} is not in the tenant's plan`);
  await ensurePeriodAt(ledger, tenant, ledger.now()); // something open to bill on

  return withTx(ledger.pool, async (tx) => {
    // FOR UPDATE serializes corrections to one period, so two credits cannot both pass the floor check.
    const origin = await tx.query<PeriodRow>(`select ${PERIOD_COLUMNS} from billing_periods where id = $1 and tenant_id = $2 for update`, [
      input.periodId,
      input.tenantId,
    ]);
    const period = origin.rows[0];
    if (!period) throw new LedgerError('unknown_period', `period ${input.periodId} not found`, 404);
    if (period.status !== 'closed') throw new LedgerError('period_open', 'only closed periods take adjustments; open periods are still collecting usage', 409);

    const current = await tx.query<{ qty: bigint }>(
      `select ((select coalesce(sum(quantity), 0) from usage_events where period_id = $1 and meter_id = $2 and not late)
            + (select coalesce(sum(quantity_delta), 0) from adjustments where period_id = $1 and meter_id = $2))::bigint as qty`,
      [period.id, meterId],
    );
    const qty = current.rows[0]!.qty;
    if (qty + input.quantityDelta < 0n) {
      throw new LedgerError('adjustment_below_zero', `period usage is ${qty}; a delta of ${input.quantityDelta} would make it negative`, 409);
    }
    const billed = await lockNextOpenPeriod(tx, input.tenantId, period.start_at);
    const { rows } = await tx.query<{ id: bigint }>(
      `insert into adjustments (tenant_id, period_id, billed_period_id, meter_id, quantity_delta, reason)
       values ($1, $2, $3, $4, $5, $6) returning id`,
      [input.tenantId, period.id, billed.id, meterId, input.quantityDelta, input.reason],
    );
    return { id: rows[0]!.id, period_id: period.id, billed_period_id: billed.id, meter: input.meter, quantity_delta: input.quantityDelta, reason: input.reason };
  });
}
