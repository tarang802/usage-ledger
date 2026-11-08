import { afterAll, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createAdjustment } from '../src/adjustments.js';
import { closePeriod } from '../src/close.js';
import { ingestBatch } from '../src/ingest.js';
import { computeInvoice, getInvoice } from '../src/invoice.js';
import { createLedger } from '../src/ledger.js';
import { parseScaled } from '../src/money.js';
import type { MeterPrice } from '../src/rating.js';
import { buildApp } from '../src/server.js';
import { concurrently, countBy, event, inLastMonth, lastMonthAnchor, periodAt, seedTenant, seedTenants, testLedger, uid } from './helpers.js';

const ledger = testLedger({ poolMax: 40 });
afterAll(() => ledger.pool.end());

const TOKENS: MeterPrice = { includedQty: 1_000_000n, priceUnitQty: 1000n, tiers: [{ upTo: null, unitPriceMicro: 2000n }] };

/** A ledger whose clock is just past the current period's end, so the current period can close. */
function ledgerAfterCurrentPeriod() {
  const anchor = lastMonthAnchor();
  const currentEnd = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 2, 1));
  return createLedger(ledger.pool, { now: () => new Date(currentEnd.getTime() + 1000) });
}

describe('period close and invoices', () => {
  it('the spec example: duplicate counted once, late event becomes an adjustment, closed invoice unchanged', async () => {
    const app = buildApp(ledger);
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor(), meters: [TOKENS] });
    const meter = s.meters[0]!;
    const headers = { 'x-tenant-id': s.tenantId };
    const retried = event(meter, 250_500, inLastMonth(2_000));
    const usage = await app.inject({
      method: 'POST',
      url: '/v1/usage',
      headers,
      payload: { events: [event(meter, 1_000_000, inLastMonth(1_000)), retried, retried] },
    });
    expect(usage.json().results.map((r: { status: string }) => r.status)).toEqual(['accepted', 'accepted', 'duplicate']);

    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    const closed = await app.inject({ method: 'POST', url: `/v1/periods/${lastMonth}/close`, headers });
    expect(closed.statusCode).toBe(200);
    const invoice = closed.json();
    // 1,000,000 included, then 250,500 tokens at 2000 micro per 1000 = 501,000 micro
    expect(invoice.total_micro).toBe('501000');
    expect(invoice.lines.map((l: { tier: number; quantity: string }) => [l.tier, l.quantity])).toEqual([
      [-1, '1000000'],
      [0, '250500'],
    ]);

    // An event for last month arrives after its invoice was issued.
    const late = await app.inject({ method: 'POST', url: '/v1/usage', headers, payload: { events: [event(meter, 1_500, inLastMonth(5_000))] } });
    const lateResult = late.json().results[0];
    expect(lateResult.status).toBe('late_adjusted');
    expect(lateResult.period_id).toBe(String(lastMonth));
    const current = await periodAt(ledger, s.tenantId, new Date());
    expect(lateResult.billed_period_id).toBe(String(current));

    const again = await app.inject({ method: 'GET', url: `/v1/invoices/${invoice.id}`, headers });
    expect(again.json()).toEqual(invoice);

    // The adjustment shows up on the next invoice, priced at last month's marginal tier.
    const later = ledgerAfterCurrentPeriod();
    const next = await closePeriod(later, current);
    expect(next.lines).toEqual([
      expect.objectContaining({ kind: 'adjustment', origin_period_id: lastMonth, tier: 0, quantity: 1500n, amount_micro: '3000.000000' }),
    ]);
    expect(next.total_micro).toBe(3000n);
    await app.close();
  });

  it('guarantee: the invoice total is independent of event order and batching', async () => {
    const price: MeterPrice = {
      includedQty: 1000n,
      priceUnitQty: 1000n,
      tiers: [
        { upTo: 5000n, unitPriceMicro: 1500n }, // 1.5 micro per unit: fractional line amounts
        { upTo: null, unitPriceMicro: 999n },
      ],
    };
    const arbEvents = fc.array(fc.record({ meter: fc.integer({ min: 0, max: 1 }), qty: fc.integer({ min: 1, max: 3000 }), at: fc.integer({ min: 0, max: 20 * 86_400_000 }) }), { minLength: 1, maxLength: 25 });
    const arbPlan = fc.record({ events: arbEvents, seedA: fc.integer(), seedB: fc.integer() });

    await fc.assert(
      fc.asyncProperty(arbPlan, async ({ events, seedA, seedB }) => {
        const [a, b] = await seedTenants(ledger, 2, { anchor: lastMonthAnchor(), meters: [price, price] });
        const evs = events.map((e) => event(a!.meters[e.meter]!, e.qty, inLastMonth(e.at), uid('e')));
        const totals: bigint[] = [];
        for (const [tenant, seed] of [[a!, seedA], [b!, seedB]] as const) {
          const rng = mulberry32(seed);
          const shuffled = shuffle([...evs], rng);
          shuffled.splice(Math.floor(rng() * shuffled.length), 0, shuffled[0]!); // a client retry
          for (let i = 0; i < shuffled.length; ) {
            const size = 1 + Math.floor(rng() * 6);
            await ingestBatch(ledger, tenant.tenantId, shuffled.slice(i, i + size));
            i += size;
          }
          const inv = await closePeriod(ledger, await periodAt(ledger, tenant.tenantId, inLastMonth()));
          totals.push(inv.total_micro);
        }
        const sums = [0n, 0n];
        for (const e of events) sums[e.meter]! += BigInt(e.qty);
        const expected = computeInvoice(0n, sums.flatMap((q, i) => (q > 0n ? [{ meterId: BigInt(i), quantity: q, price }] : [])), []);
        expect(totals).toEqual([expected.totalMicro, expected.totalMicro]);
      }),
      { numRuns: 12 },
    );
  });

  it('guarantee: close and ingest never interleave unsafely', async () => {
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor() });
    const meter = s.meters[0]!;
    await ingestBatch(ledger, s.tenantId, [event(meter, 1, inLastMonth())]); // create the periods
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());

    const batches = Array.from({ length: 30 }, (_, b) => Array.from({ length: 8 }, (_, i) => event(meter, b * 8 + i + 1, inLastMonth(60_000 * (i + 1)))));
    const closing = new Promise((resolve) => setTimeout(resolve, 15)).then(() => closePeriod(ledger, lastMonth));
    const results = (await concurrently(batches.length, (i) => ingestBatch(ledger, s.tenantId, batches[i]!))).flat();
    const invoice = await closing;

    const statuses = countBy(results.map((r) => r.status));
    expect(Object.keys(statuses).every((k) => k === 'accepted' || k === 'late_adjusted')).toBe(true);
    const all = batches.flat();
    const accepted = all.filter((_, i) => results[i]!.status === 'accepted').reduce((acc, e) => acc + BigInt(e.quantity), 1n);
    const late = all.filter((_, i) => results[i]!.status === 'late_adjusted');
    // Everything accepted before the close is on the invoice, nothing more.
    const invoiced = invoice.lines.filter((l) => l.kind === 'usage').reduce((acc, l) => acc + l.quantity, 0n);
    expect(invoiced).toBe(accepted);
    // Everything after became exactly one adjustment each, billed on the next period.
    const adj = await ledger.pool.query<{ n: bigint; qty: bigint }>(
      'select count(*) as n, coalesce(sum(quantity_delta), 0)::bigint as qty from adjustments where period_id = $1 and billed_period_id <> $1',
      [lastMonth],
    );
    expect(adj.rows[0]).toEqual({ n: BigInt(late.length), qty: late.reduce((acc, e) => acc + BigInt(e.quantity), 0n) });
    // And nothing on-time slipped into the period after its invoice was computed.
    const onTime = await ledger.pool.query<{ qty: bigint }>('select sum(quantity)::bigint as qty from usage_events where period_id = $1 and not late', [lastMonth]);
    expect(onTime.rows[0]!.qty).toBe(invoiced);
  });

  it('a closed invoice never changes, through late events and credits', async () => {
    const s = await seedTenant(ledger, { anchor: lastMonthAnchor(), meters: [{ tiers: [{ upTo: null, unitPriceMicro: 7n }] }] });
    const meter = s.meters[0]!;
    await ingestBatch(ledger, s.tenantId, [event(meter, 1000, inLastMonth())]);
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    const issued = await closePeriod(ledger, lastMonth);
    expect(issued.total_micro).toBe(7000n);

    await ingestBatch(ledger, s.tenantId, [event(meter, 50, inLastMonth(10_000))]);
    await createAdjustment(ledger, { tenantId: s.tenantId, periodId: lastMonth, meter, quantityDelta: -300n, reason: 'goodwill credit' });
    expect(await getInvoice(ledger, issued.id)).toEqual(issued);

    // The next invoice carries +50 and -300 at last month's price: (50 - 300) * 7 = -1750.
    const next = await closePeriod(ledgerAfterCurrentPeriod(), await periodAt(ledger, s.tenantId, new Date()));
    expect(next.total_micro).toBe(-1750n);
    expect(parseScaled(next.subtotal_micro)).toBe(-1750n * 1_000_000n);
  });

  it('refuses unsafe adjustments and closes', async () => {
    const s = await seedTenant(ledger, { anchor: new Date(Date.UTC(lastMonthAnchor().getUTCFullYear(), lastMonthAnchor().getUTCMonth() - 1, 1)) });
    const meter = s.meters[0]!;
    await ingestBatch(ledger, s.tenantId, [event(meter, 100, inLastMonth())]);
    const lastMonth = await periodAt(ledger, s.tenantId, inLastMonth());
    const twoMonthsAgo = await periodAt(ledger, s.tenantId, new Date(lastMonthAnchor().getTime() - 86_400_000));
    const current = await periodAt(ledger, s.tenantId, new Date());

    await expect(closePeriod(ledger, lastMonth)).rejects.toMatchObject({ code: 'earlier_period_open' });
    await expect(closePeriod(ledger, current)).rejects.toMatchObject({ code: 'period_not_ended' });
    await expect(createAdjustment(ledger, { tenantId: s.tenantId, periodId: lastMonth, meter, quantityDelta: 5n, reason: 'x' })).rejects.toMatchObject({ code: 'period_open' });

    await closePeriod(ledger, twoMonthsAgo);
    await closePeriod(ledger, lastMonth);
    await expect(closePeriod(ledger, lastMonth)).rejects.toMatchObject({ code: 'period_closed' });
    await expect(createAdjustment(ledger, { tenantId: s.tenantId, periodId: lastMonth, meter, quantityDelta: -101n, reason: 'x' })).rejects.toMatchObject({ code: 'adjustment_below_zero' });
    const ok = await createAdjustment(ledger, { tenantId: s.tenantId, periodId: lastMonth, meter, quantityDelta: -100n, reason: 'refund' });
    expect(ok.billed_period_id).toBe(current);
  });
});

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(xs: T[], rng: () => number): T[] {
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [xs[i], xs[j]] = [xs[j]!, xs[i]!];
  }
  return xs;
}

