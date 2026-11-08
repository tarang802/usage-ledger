import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { closePeriod } from '../src/close.js';
import { arm, disarmAll, FailpointError } from '../src/failpoints.js';
import { ingestBatch, ingestEvent } from '../src/ingest.js';
import { reconcile } from '../src/reconcile.js';
import { getUsageSummary } from '../src/summary.js';
import { concurrently, event, inLastMonth, lastMonthAnchor, ledgerTotal, periodAt, seedTenant, testLedger } from './helpers.js';

const ledger = testLedger({ poolMax: 40 });
afterAll(() => ledger.pool.end());
afterEach(() => disarmAll());

async function expectReconciled(tenantId: string) {
  const report = await reconcile(ledger, { tenantId });
  expect(report.differences).toEqual([]);
  return report;
}

describe('append-only ledger', () => {
  it('guarantee: the ledger cannot be modified', async () => {
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor() });
    const meter = s.meters[0]!;
    await ingestBatch(ledger, s.tenantId, [event(meter, 10, inLastMonth())]);
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    const invoice = await closePeriod(ledger, lastMonth);
    await ingestBatch(ledger, s.tenantId, [event(meter, 3, inLastMonth(9_000))]); // late: an adjustment row

    const attempts = [
      ['update usage_events set quantity = 1 where tenant_id = $1', [s.tenantId]],
      ['delete from usage_events where tenant_id = $1', [s.tenantId]],
      ['truncate usage_events cascade', []],
      ['update adjustments set quantity_delta = 1 where tenant_id = $1', [s.tenantId]],
      ['delete from adjustments where tenant_id = $1', [s.tenantId]],
      ['update invoices set total_micro = 0 where id = $1', [invoice.id]],
      ['delete from invoice_lines where invoice_id = $1', [invoice.id]],
      ["update billing_periods set status = 'open', closed_at = null where id = $1", [lastMonth]],
      ['update billing_periods set end_at = end_at + interval \'1 day\' where tenant_id = $1 and status = \'open\'', [s.tenantId]],
      ['delete from billing_periods where id = $1', [lastMonth]],
      ['update plan_prices set included_qty = 999999 where meter_id in (select id from meters where key = $1)', [meter]],
    ] as const;
    for (const [sql, params] of attempts) {
      await expect(ledger.pool.query(sql, [...params]), sql).rejects.toMatchObject({ code: '23001' });
    }
    expect(await ledgerTotal(ledger, s.tenantId, meter)).toEqual({ qty: 10n, count: 1n });
    await expectReconciled(s.tenantId);
  });
});

describe('crashes', () => {
  for (const point of ['ingest.after_ledger_insert', 'ingest.after_quota', 'ingest.before_commit'] as const) {
    for (const action of ['throw', 'kill'] as const) {
      it(`guarantee: rollups equal the ledger after a ${action} at ${point}`, async () => {
        const s = await seedTenant(ledger, { meters: [{ quotaQty: 100n }] });
        const meter = s.meters[0]!;
        const ev = event(meter, 40, new Date());
        await ingestEvent(ledger, s.tenant, event(meter, 1, new Date())); // create the period first

        arm(point, { action });
        await expect(ingestEvent(ledger, s.tenant, ev)).rejects.toBeInstanceOf(FailpointError);
        // Nothing of the crashed transaction survived: no ledger row, no quota use, no rollup.
        expect(await ledgerTotal(ledger, s.tenantId, meter)).toEqual({ qty: 1n, count: 1n });
        const summary = await getUsageSummary(ledger, s.tenantId);
        expect(summary.meters[0]).toMatchObject({ total_qty: 1n, quota: { used_qty: 1n } });
        await expectReconciled(s.tenantId);

        // The client retries the same event and it is counted exactly once.
        expect((await ingestEvent(ledger, s.tenant, ev)).status).toBe('accepted');
        expect((await ingestEvent(ledger, s.tenant, ev)).status).toBe('duplicate');
        await expectReconciled(s.tenantId);
      });
    }
  }

  it('a crash mid-batch keeps the committed prefix, and the replay completes it', async () => {
    const s = await seedTenant(ledger);
    const meter = s.meters[0]!;
    const batch = Array.from({ length: 10 }, (_, i) => event(meter, i + 1, new Date()));
    arm('ingest.before_commit', { action: 'kill', skip: 4 });
    await expect(ingestBatch(ledger, s.tenantId, batch)).rejects.toBeInstanceOf(FailpointError);
    expect(await ledgerTotal(ledger, s.tenantId, meter)).toEqual({ qty: 1n + 2n + 3n + 4n, count: 4n });
    await expectReconciled(s.tenantId);

    const replay = await ingestBatch(ledger, s.tenantId, batch);
    expect(replay.map((r) => r.status)).toEqual([...Array(4).fill('duplicate'), ...Array(6).fill('accepted')]);
    expect(await ledgerTotal(ledger, s.tenantId, meter)).toEqual({ qty: 55n, count: 10n });
    await expectReconciled(s.tenantId);
  });

  it('a crash during close leaves the period open and issues no invoice', async () => {
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor() });
    await ingestBatch(ledger, s.tenantId, [event(s.meters[0]!, 5, inLastMonth())]);
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    arm('close.after_invoice_insert', { action: 'kill' });
    await expect(closePeriod(ledger, lastMonth)).rejects.toBeInstanceOf(FailpointError);
    const state = await ledger.pool.query("select (select status from billing_periods where id = $1) as status, (select count(*) from invoices where period_id = $1)::int as invoices", [lastMonth]);
    expect(state.rows[0]).toEqual({ status: 'open', invoices: 0 });
    const invoice = await closePeriod(ledger, lastMonth);
    expect(invoice.total_micro).toBe(50n);
    await expectReconciled(s.tenantId);
  });

  it('one very busy tenant: 400 concurrent events stay consistent', async () => {
    const s = await seedTenant(ledger, { meters: [{ quotaQty: 1_000_000n }] });
    const meter = s.meters[0]!;
    await ingestEvent(ledger, s.tenant, event(meter, 1, new Date()));
    const results = await concurrently(400, (i) => ingestEvent(ledger, s.tenant, event(meter, (i % 9) + 1, new Date())));
    expect(results.every((r) => r.status === 'accepted')).toBe(true);
    await expectReconciled(s.tenantId);
  });
});

describe('reconciler', () => {
  it('reports a drifted rollup and quota and rebuilds them from the ledger', async () => {
    const s = await seedTenant(ledger, { meters: [{ quotaQty: 1000n }] });
    const meter = s.meters[0]!;
    await ingestBatch(ledger, s.tenantId, [event(meter, 30, new Date()), event(meter, 12, new Date())]);
    // Derived tables are mutable; simulate a bug that corrupted them.
    await ledger.pool.query('update rollups set total_qty = total_qty + 5 where tenant_id = $1', [s.tenantId]);
    await ledger.pool.query('update quotas set used_qty = 0 where tenant_id = $1', [s.tenantId]);

    const report = await reconcile(ledger, { tenantId: s.tenantId });
    expect(report.differences.map((d) => [d.kind, d.expected, d.actual])).toEqual([
      ['rollup_mismatch', '42 in 2 events', '47 in 2 events'],
      ['quota_mismatch', '42', '0'],
    ]);
    const fixed = await reconcile(ledger, { tenantId: s.tenantId, rebuild: true });
    expect(fixed.rebuilt).toBe(1);
    expect(fixed.differences.every((d) => d.repaired)).toBe(true);
    await expectReconciled(s.tenantId);
  });

  it('detects over-admission left behind by the naive quota code', async () => {
    const naive = testLedger({ config: { quotaMode: 'naive', naiveRaceWindowMs: 20 }, poolMax: 50 });
    try {
      const s = await seedTenant(naive, { meters: [{ quotaQty: 10n }] });
      await ingestEvent(naive, s.tenant, event(s.meters[0]!, 1, new Date()));
      await concurrently(50, () => ingestEvent(naive, s.tenant, event(s.meters[0]!, 1, new Date())));
      const report = await reconcile(ledger, { tenantId: s.tenantId, rebuild: true });
      expect(report.differences.map((d) => d.kind)).toContain('quota_over_limit');
      expect(report.differences.find((d) => d.kind === 'quota_over_limit')!.repaired).toBe(false);
    } finally {
      await naive.pool.end();
    }
  });

  it('detects an invoice that no longer matches the ledger', async () => {
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor() });
    await ingestBatch(ledger, s.tenantId, [event(s.meters[0]!, 5, inLastMonth())]);
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    await closePeriod(ledger, lastMonth);
    // Bypass the append-only triggers (as a superuser could) to slip an event into a closed period.
    const client = await ledger.pool.connect();
    try {
      await client.query('begin');
      await client.query("set local session_replication_role = 'replica'");
      await client.query(
        `insert into usage_events (tenant_id, meter_id, event_id, quantity, occurred_at, period_id)
         select $1, m.id, 'smuggled', 100, $2, $3 from meters m where m.key = $4`,
        [s.tenantId, inLastMonth(), lastMonth, s.meters[0]],
      );
      await client.query('commit');
    } finally {
      client.release();
    }
    const report = await reconcile(ledger, { tenantId: s.tenantId });
    expect(report.differences.map((d) => d.kind).sort()).toEqual(['invoice_mismatch', 'rollup_mismatch']);
  });
});
