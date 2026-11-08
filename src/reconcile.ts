import { withTx } from './db/pool.js';
import { computeInvoice, loadInvoiceInputs } from './invoice.js';
import type { Ledger } from './ledger.js';
import { formatScaled, parseScaled } from './money.js';
import { PERIOD_COLUMNS, type PeriodRow } from './periods.js';

export type DifferenceKind =
  | 'rollup_mismatch'
  | 'quota_mismatch'
  | 'quota_over_limit'
  | 'late_event_without_adjustment'
  | 'adjustment_without_event'
  | 'invoice_mismatch';

export interface Difference {
  kind: DifferenceKind;
  tenant_id: string;
  meter_id?: bigint;
  period_id?: bigint;
  invoice_id?: bigint;
  event_id?: string;
  /** what the ledger says */
  expected: string;
  /** what the derived table says */
  actual: string;
  repaired: boolean;
}

export interface ReconcileReport {
  checked: { rollup_keys: number; quota_keys: number; late_events: number; invoices: number };
  differences: Difference[];
  rebuilt: number;
  duration_ms: number;
}

interface Key {
  tenant_id: string;
  meter_id: bigint;
  period_id: bigint;
}

const LEDGER_TOTALS = `
  select tenant_id, meter_id, period_id, sum(quantity)::bigint as total, count(*)::bigint as cnt
  from usage_events where not late and ($1::text is null or tenant_id = $1)
  group by tenant_id, meter_id, period_id`;

/**
 * Recompute every derived number from usage_events and compare: rollups (total and count),
 * quota counters, the late-event/adjustment pairing and every issued invoice. With rebuild,
 * rollups and quota counters that disagree are rewritten from the ledger. Invoices are
 * never rewritten; a mismatch there is reported for a human.
 */
export async function reconcile(ledger: Ledger, options: { tenantId?: string; rebuild?: boolean } = {}): Promise<ReconcileReport> {
  const started = performance.now();
  const tenant = options.tenantId ?? null;
  const differences: Difference[] = [];
  const toRebuild = new Map<string, Key>();
  const keyOf = (k: Key) => `${k.tenant_id}|${k.meter_id}|${k.period_id}`;

  const rollups = await ledger.pool.query<Key & { l_total: bigint; l_cnt: bigint; r_total: bigint; r_cnt: bigint }>(
    `with l as (${LEDGER_TOTALS}),
     r as (select tenant_id, meter_id, period_id, sum(total_qty)::bigint as total, sum(event_count)::bigint as cnt
           from rollups where ($1::text is null or tenant_id = $1) group by tenant_id, meter_id, period_id)
     select tenant_id, meter_id, period_id,
            coalesce(l.total, 0)::bigint as l_total, coalesce(l.cnt, 0)::bigint as l_cnt,
            coalesce(r.total, 0)::bigint as r_total, coalesce(r.cnt, 0)::bigint as r_cnt
     from l full join r using (tenant_id, meter_id, period_id)`,
    [tenant],
  );
  for (const row of rollups.rows) {
    if (row.l_total !== row.r_total || row.l_cnt !== row.r_cnt) {
      differences.push({ kind: 'rollup_mismatch', tenant_id: row.tenant_id, meter_id: row.meter_id, period_id: row.period_id, expected: `${row.l_total} in ${row.l_cnt} events`, actual: `${row.r_total} in ${row.r_cnt} events`, repaired: false });
      toRebuild.set(keyOf(row), row);
    }
  }

  const quotas = await ledger.pool.query<Key & { used: bigint; lim: bigint; l_total: bigint }>(
    `with l as (${LEDGER_TOTALS}),
     q as (select tenant_id, meter_id, period_id, sum(used_qty)::bigint as used, sum(limit_qty)::bigint as lim
           from quotas where ($1::text is null or tenant_id = $1) group by tenant_id, meter_id, period_id)
     select tenant_id, meter_id, period_id, q.used, q.lim, coalesce(l.total, 0)::bigint as l_total
     from q left join l using (tenant_id, meter_id, period_id)`,
    [tenant],
  );
  for (const row of quotas.rows) {
    if (row.l_total > row.lim) {
      differences.push({ kind: 'quota_over_limit', tenant_id: row.tenant_id, meter_id: row.meter_id, period_id: row.period_id, expected: `at most ${row.lim}`, actual: `${row.l_total} admitted`, repaired: false });
    } else if (row.used !== row.l_total) {
      differences.push({ kind: 'quota_mismatch', tenant_id: row.tenant_id, meter_id: row.meter_id, period_id: row.period_id, expected: `${row.l_total}`, actual: `${row.used}`, repaired: false });
      toRebuild.set(keyOf(row), row);
    }
  }

  const lateCount = await ledger.pool.query<{ n: bigint }>(
    'select count(*) as n from usage_events where late and ($1::text is null or tenant_id = $1)',
    [tenant],
  );
  const orphanLate = await ledger.pool.query<{ tenant_id: string; event_id: string; period_id: bigint; quantity: bigint }>(
    `select e.tenant_id, e.event_id, e.period_id, e.quantity from usage_events e
     where e.late and ($1::text is null or e.tenant_id = $1)
       and not exists (select 1 from adjustments a where a.tenant_id = e.tenant_id and a.ref_event_id = e.event_id
                         and a.quantity_delta = e.quantity and a.meter_id = e.meter_id and a.period_id = e.period_id)`,
    [tenant],
  );
  for (const e of orphanLate.rows) {
    differences.push({ kind: 'late_event_without_adjustment', tenant_id: e.tenant_id, event_id: e.event_id, period_id: e.period_id, expected: `adjustment of ${e.quantity}`, actual: 'none', repaired: false });
  }
  const orphanAdj = await ledger.pool.query<{ tenant_id: string; ref_event_id: string; period_id: bigint }>(
    `select a.tenant_id, a.ref_event_id, a.period_id from adjustments a
     where a.ref_event_id is not null and ($1::text is null or a.tenant_id = $1)
       and not exists (select 1 from usage_events e where e.tenant_id = a.tenant_id and e.event_id = a.ref_event_id and e.late)`,
    [tenant],
  );
  for (const a of orphanAdj.rows) {
    differences.push({ kind: 'adjustment_without_event', tenant_id: a.tenant_id, event_id: a.ref_event_id, period_id: a.period_id, expected: 'a late ledger row', actual: 'none', repaired: false });
  }

  const invoices = await ledger.pool.query<{ id: bigint; total_micro: bigint; subtotal_micro: string }>(
    `select i.id, i.total_micro, i.subtotal_micro::text from invoices i
     where ($1::text is null or i.tenant_id = $1) order by i.id`,
    [tenant],
  );
  for (const inv of invoices.rows) {
    const diff = await checkInvoice(ledger, inv);
    if (diff) differences.push(diff);
  }

  let rebuilt = 0;
  if (options.rebuild) {
    for (const key of toRebuild.values()) {
      if (await rebuildKey(ledger, key)) {
        rebuilt += 1;
        for (const d of differences) {
          if ((d.kind === 'rollup_mismatch' || d.kind === 'quota_mismatch') && d.tenant_id === key.tenant_id && d.meter_id === key.meter_id && d.period_id === key.period_id) d.repaired = true;
        }
      }
    }
  }

  return {
    checked: { rollup_keys: rollups.rowCount ?? 0, quota_keys: quotas.rowCount ?? 0, late_events: Number(lateCount.rows[0]!.n), invoices: invoices.rowCount ?? 0 },
    differences,
    rebuilt,
    duration_ms: Math.round(performance.now() - started),
  };
}

async function checkInvoice(ledger: Ledger, inv: { id: bigint; total_micro: bigint; subtotal_micro: string }): Promise<Difference | null> {
  const p = await ledger.pool.query<PeriodRow>(
    `select ${PERIOD_COLUMNS} from billing_periods where id = (select period_id from invoices where id = $1)`,
    [inv.id],
  );
  const period = p.rows[0]!;
  const { usage, adjustments } = await loadInvoiceInputs(ledger.pool, period);
  const expected = computeInvoice(period.id, usage, adjustments);
  const stored = await ledger.pool.query<{ kind: string; meter_id: bigint; origin_period_id: bigint; tier: number; quantity: bigint; amount_micro: string }>(
    'select kind, meter_id, origin_period_id, tier, quantity, amount_micro::text from invoice_lines where invoice_id = $1 order by line_no',
    [inv.id],
  );
  const fmt = (l: { kind: string; meterId: bigint; originPeriodId: bigint; tier: number; quantity: bigint; amountScaled: bigint }) =>
    `${l.kind}:${l.meterId}:${l.originPeriodId}:${l.tier}:${l.quantity}:${formatScaled(l.amountScaled)}`;
  const want = [`total:${expected.totalMicro}`, ...expected.lines.map(fmt)];
  const have = [
    `total:${inv.total_micro}`,
    ...stored.rows.map((l) => fmt({ kind: l.kind, meterId: l.meter_id, originPeriodId: l.origin_period_id, tier: l.tier, quantity: l.quantity, amountScaled: parseScaled(l.amount_micro) })),
  ];
  if (want.join('\n') === have.join('\n')) return null;
  return { kind: 'invoice_mismatch', tenant_id: period.tenant_id, period_id: period.id, invoice_id: inv.id, expected: want.join('; '), actual: have.join('; '), repaired: false };
}

/**
 * Rewrite one key's rollup and quota counters from the ledger. Locks quota rows, then
 * rollup rows (the same order ingest uses, so it cannot deadlock with live traffic), then
 * reads the ledger: anything committed is counted, and in-flight ingests wait for the locks
 * and add their own increment afterwards. Returns false when the ledger already exceeds
 * the quota (over-admission cannot be repaired by rewriting a counter).
 */
async function rebuildKey(ledger: Ledger, key: Key): Promise<boolean> {
  return withTx(ledger.pool, async (tx) => {
    const args = [key.tenant_id, key.meter_id, key.period_id];
    const quotaRows = await tx.query<{ shard: number; limit_qty: bigint }>(
      'select shard, limit_qty from quotas where tenant_id = $1 and meter_id = $2 and period_id = $3 order by shard for update',
      args,
    );
    const shards = Math.max(ledger.config.quotaShards, quotaRows.rowCount ?? 0, 1);
    await tx.query(
      `insert into rollups (tenant_id, meter_id, period_id, shard)
       select $1, $2, $3, s from generate_series(0, $4 - 1) as s on conflict do nothing`,
      [...args, shards],
    );
    await tx.query('select 1 from rollups where tenant_id = $1 and meter_id = $2 and period_id = $3 order by shard for update', args);
    const totals = await tx.query<{ total: bigint; cnt: bigint }>(
      `select coalesce(sum(quantity), 0)::bigint as total, count(*)::bigint as cnt from usage_events
       where tenant_id = $1 and meter_id = $2 and period_id = $3 and not late`,
      args,
    );
    const { total, cnt } = totals.rows[0]!;
    const capacity = quotaRows.rows.reduce((acc, r) => acc + r.limit_qty, 0n);
    if (quotaRows.rowCount && total > capacity) return false;

    await tx.query(
      `update rollups set total_qty = case when shard = 0 then $4::bigint else 0 end,
                          event_count = case when shard = 0 then $5::bigint else 0 end
       where tenant_id = $1 and meter_id = $2 and period_id = $3`,
      [...args, total, cnt],
    );
    let remaining = total;
    for (const r of quotaRows.rows) {
      const used = remaining < r.limit_qty ? remaining : r.limit_qty;
      remaining -= used;
      await tx.query('update quotas set used_qty = $5 where tenant_id = $1 and meter_id = $2 and period_id = $3 and shard = $4', [...args, r.shard, used]);
    }
    return true;
  });
}
