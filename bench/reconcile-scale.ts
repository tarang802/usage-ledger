/**
 * Reconciler run time against ledger size. The ledger is bulk-loaded with SQL (one tenant,
 * 4 meters, 12 periods) together with matching rollups, then reconcile() checks everything.
 */
import { createLedger } from '../src/ledger.js';
import { ensurePeriodAt } from '../src/periods.js';
import { reconcile } from '../src/reconcile.js';
import { createMeter, createPlan, createTenant, loadTenant } from '../src/catalog.js';
import { benchPool, freshBenchDatabase, markdownTable, writeReport } from './harness.js';

const SIZES = (process.env.SIZES ?? '10000,100000,1000000').split(',').map(Number);
const rows: (string | number)[][] = [];

for (const size of SIZES) {
  const url = await freshBenchDatabase();
  const pool = await benchPool(url, 4);
  const ledger = createLedger(pool);
  const meters = ['a', 'b', 'c', 'd'];
  for (const m of meters) await createMeter(ledger, { key: m, unit: 'unit' });
  await createPlan(ledger, {
    name: 'p',
    prices: meters.map((meter) => ({ meter, includedQty: 0n, quotaQty: null, priceUnitQty: 1n, tiers: [{ upTo: null, unitPriceMicro: 1n }] })),
  });
  await createTenant(ledger, { id: 't', name: 't', plan: 'p', periodAnchor: new Date('2025-01-01T00:00:00Z') });
  const tenant = await loadTenant(pool, 't');
  await ensurePeriodAt(ledger, tenant, new Date('2025-12-15T00:00:00Z'));

  const loadStart = performance.now();
  await pool.query(
    `insert into usage_events (tenant_id, meter_id, event_id, quantity, occurred_at, period_id)
     select 't', m.id, 'e' || g, 1 + g % 10, p.start_at + interval '1 hour', p.id
     from generate_series(1, $1) g
     join lateral (select id from meters order by id offset (g % 4) limit 1) m on true
     join lateral (select id, start_at from billing_periods order by start_at offset (g % 12) limit 1) p on true`,
    [size],
  );
  await pool.query(
    `insert into rollups (tenant_id, meter_id, period_id, shard, total_qty, event_count)
     select tenant_id, meter_id, period_id, 0, sum(quantity), count(*) from usage_events group by 1, 2, 3`,
  );
  await pool.query('analyze');
  const loadMs = performance.now() - loadStart;

  const report = await reconcile(ledger);
  rows.push([size.toLocaleString('en-US'), report.checked.rollup_keys, report.differences.length, report.duration_ms, Math.round(loadMs)]);
  console.log(rows.at(-1)!.join('\t'));
  await pool.end();
}

await writeReport(
  'reconcile-scale',
  'Reconciler run time by ledger size',
  'One tenant, 4 meters, 12 periods. Time is a full reconcile (rollups, quotas, late events, invoices).\n\n' +
    markdownTable(['ledger rows', 'rollup keys', 'differences', 'reconcile ms', 'bulk load ms'], rows),
);
