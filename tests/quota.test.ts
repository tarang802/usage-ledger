import { describe, expect, it } from 'vitest';
import { ingestEvent, type IngestResult } from '../src/ingest.js';
import type { QuotaMode } from '../src/ledger.js';
import { getUsageSummary } from '../src/summary.js';
import { concurrently, countBy, event, ledgerTotal, seedTenant, testLedger } from './helpers.js';

interface RaceOutcome {
  statuses: Record<string, number>;
  admitted: bigint;
  ledgerQty: bigint;
  counterUsed: bigint;
  retries: number;
}

/**
 * The scenario from the spec: a 1000-unit quota with 990 already used, then `clients`
 * requests fired at once. Each asks for qtyOf(i) units.
 */
async function race(mode: QuotaMode, clients: number, options: { raceWindowMs?: number; qtyOf?: (i: number) => bigint; shards?: number } = {}): Promise<RaceOutcome> {
  const ledger = testLedger({ config: { quotaMode: mode, naiveRaceWindowMs: options.raceWindowMs ?? 0, quotaShards: options.shards ?? 1 }, poolMax: clients });
  try {
    const s = await seedTenant(ledger, { meters: [{ quotaQty: 1000n }] });
    const meter = s.meters[0]!;
    const now = new Date();
    expect((await ingestEvent(ledger, s.tenant, event(meter, 990, now))).status).toBe('accepted');

    const qtyOf = options.qtyOf ?? (() => 1n);
    const results: IngestResult[] = await concurrently(clients, (i) => ingestEvent(ledger, s.tenant, event(meter, qtyOf(i), now)));
    const admitted = results.reduce((acc, r, i) => (r.status === 'accepted' ? acc + qtyOf(i) : acc), 0n);
    const summary = await getUsageSummary(ledger, s.tenantId);
    return {
      statuses: countBy(results.map((r) => r.status)),
      admitted,
      ledgerQty: (await ledgerTotal(ledger, s.tenantId, meter)).qty - 990n,
      counterUsed: summary.meters[0]!.quota!.used_qty - 990n,
      retries: results.reduce((acc, r) => acc + (r.retries ?? 0), 0),
    };
  } finally {
    await ledger.pool.end();
  }
}

describe('quota enforcement under concurrency', () => {
  it('naive read-then-write over-admits (the bug the atomic update fixes)', async () => {
    const out = await race('naive', 100, { raceWindowMs: 20 });
    // Ten units remained, yet far more than ten events made it into the ledger...
    expect(out.admitted).toBeGreaterThan(10n);
    expect(out.ledgerQty).toBe(out.admitted);
    // ...while the counter, overwritten by lost updates, still claims to be within the limit.
    expect(out.counterUsed).toBeLessThanOrEqual(10n);
    expect(out.counterUsed).toBeLessThan(out.ledgerQty);
  });

  it('guarantee: admitted quantity never exceeds the quota with the atomic update', async () => {
    const out = await race('atomic', 100, { raceWindowMs: 20 });
    expect(out.statuses).toEqual({ accepted: 10, rejected_quota: 90 });
    expect(out.ledgerQty).toBe(10n);
    expect(out.counterUsed).toBe(10n);
  });

  it('atomic update stays exact with mixed request sizes', async () => {
    const sizes = Array.from({ length: 60 }, (_, i) => BigInt((i * 7) % 5) + 1n); // 1..5
    const out = await race('atomic', 60, { qtyOf: (i) => sizes[i]! });
    expect(out.admitted).toBeLessThanOrEqual(10n);
    expect(out.ledgerQty).toBe(out.admitted);
    expect(out.counterUsed).toBe(out.admitted);
    // Some 1-unit request always fits while any room is left, so the quota ends up full.
    expect(out.admitted).toBe(10n);
  });

  it('sharded counters stay exact, spilling across shards when one runs short', async () => {
    // 1000 split over 8 shards of 125: the opening 990-unit event and the last ten units
    // can only be served by taking from several shards at once.
    const sizes = Array.from({ length: 100 }, (_, i) => BigInt((i % 3) + 1));
    const out = await race('atomic', 100, { shards: 8, qtyOf: (i) => sizes[i]! });
    expect(out.admitted).toBe(10n);
    expect(out.ledgerQty).toBe(10n);
    expect(out.counterUsed).toBe(10n);
  });

  it('the naive code under SERIALIZABLE is exact, at the cost of retries', async () => {
    const out = await race('serializable', 50, { raceWindowMs: 5 });
    expect(out.statuses).toEqual({ accepted: 10, rejected_quota: 40 });
    expect(out.ledgerQty).toBe(10n);
    expect(out.counterUsed).toBe(10n);
    expect(out.retries).toBeGreaterThan(0);
  });

  it('a request refused for quota leaves nothing in the ledger', async () => {
    const ledger = testLedger();
    try {
      const s = await seedTenant(ledger, { meters: [{ quotaQty: 5n }] });
      const ev = event(s.meters[0]!, 6, new Date());
      expect((await ingestEvent(ledger, s.tenant, ev)).status).toBe('rejected_quota');
      expect(await ledgerTotal(ledger, s.tenantId, s.meters[0]!)).toEqual({ qty: 0n, count: 0n });
      // The id was never recorded, so a retry is judged afresh (and refused again).
      expect((await ingestEvent(ledger, s.tenant, ev)).status).toBe('rejected_quota');
      const audit = await ledger.pool.query("select 1 from rejected_events where tenant_id = $1 and reason = 'quota_exceeded'", [s.tenantId]);
      expect(audit.rowCount).toBe(2);
    } finally {
      await ledger.pool.end();
    }
  });
});
