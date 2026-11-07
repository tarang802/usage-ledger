import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ingestBatch, ingestEvent } from '../src/ingest.js';
import { buildApp } from '../src/server.js';
import { getUsageSummary } from '../src/summary.js';
import { concurrently, countBy, event, ledgerTotal, seedTenant, testLedger, uid } from './helpers.js';

const ledger = testLedger({ poolMax: 40 });
afterAll(() => ledger.pool.end());

describe('ingestion', () => {
  let tenantId: string;
  let meter: string;
  beforeAll(async () => {
    const s = await seedTenant(ledger);
    tenantId = s.tenantId;
    meter = s.meters[0]!;
  });

  it('returns a result code per event', async () => {
    const now = new Date();
    const id = uid('e');
    const results = await ingestBatch(ledger, tenantId, [
      event(meter, 5, now, id),
      event(meter, 5, now, id), // retry
      event(meter, 6, now, id), // same id, different quantity
      event(meter, 1, new Date(now.getTime() + 3_600_000)), // an hour in the future
      event('no_such_meter', 1, now),
      event(meter, 1, '2025-06-01T00:00:00Z'), // before the subscription anchor
      { event_id: uid('e'), meter, quantity: 1.5, occurred_at: now.toISOString() },
      { meter, quantity: 1, occurred_at: now.toISOString() },
    ]);
    expect(results.map((r) => [r.status, r.reason ?? null])).toEqual([
      ['accepted', null],
      ['duplicate', null],
      ['conflict', 'event_id_reused_with_different_meter_or_quantity'],
      ['rejected_invalid', 'occurred_at_in_future'],
      ['rejected_invalid', 'meter_not_in_plan'],
      ['rejected_invalid', 'before_subscription_start'],
      ['rejected_invalid', 'quantity_must_be_a_positive_integer'],
      ['rejected_invalid', 'event_id_must_be_1_to_200_chars'],
    ]);
    const audit = await ledger.pool.query('select reason from rejected_events where tenant_id = $1', [tenantId]);
    expect(audit.rowCount).toBe(5);
  });

  it('assigns an event to the period containing occurred_at', async () => {
    const s = await seedTenant(ledger, { anchor: new Date('2026-01-15T00:00:00Z') });
    const [march, april] = await ingestBatch(ledger, s.tenantId, [
      event(s.meters[0]!, 1, '2026-04-14T23:59:59.999Z'),
      event(s.meters[0]!, 1, '2026-04-15T00:00:00Z'),
    ]);
    const periods = await ledger.pool.query<{ id: bigint; start_at: Date }>(
      'select id, start_at from billing_periods where id = any($1::bigint[]) order by start_at',
      [[march!.period_id, april!.period_id]],
    );
    expect(periods.rows.map((r) => r.start_at.toISOString())).toEqual(['2026-03-15T00:00:00.000Z', '2026-04-15T00:00:00.000Z']);
  });

  it('guarantee: a duplicate event sent concurrently is counted once', async () => {
    const s = await seedTenant(ledger);
    const ev = event(s.meters[0]!, 7, new Date());
    const results = await concurrently(40, () => ingestEvent(ledger, s.tenant, ev));
    expect(countBy(results.map((r) => r.status))).toEqual({ accepted: 1, duplicate: 39 });
    expect(await ledgerTotal(ledger, s.tenantId, s.meters[0]!)).toEqual({ qty: 7n, count: 1n });
    const summary = await getUsageSummary(ledger, s.tenantId);
    expect(summary.meters[0]).toMatchObject({ total_qty: 7n, event_count: 1n });
  });

  it('a replayed batch changes nothing', async () => {
    const s = await seedTenant(ledger);
    const batch = Array.from({ length: 25 }, (_, i) => event(s.meters[0]!, i + 1, new Date()));
    const first = await ingestBatch(ledger, s.tenantId, batch);
    const replay = await ingestBatch(ledger, s.tenantId, batch);
    expect(first.every((r) => r.status === 'accepted')).toBe(true);
    expect(replay.every((r) => r.status === 'duplicate')).toBe(true);
    const summary = await getUsageSummary(ledger, s.tenantId);
    expect(summary.meters[0]).toMatchObject({ total_qty: 325n, event_count: 25n });
  });

  it('serves the API over HTTP', async () => {
    const app = buildApp(ledger);
    const s = await seedTenant(ledger);
    const post = await app.inject({
      method: 'POST',
      url: '/v1/usage',
      headers: { 'x-tenant-id': s.tenantId },
      payload: { events: [event(s.meters[0]!, '9007199254740993', new Date())] },
    });
    expect(post.statusCode).toBe(200);
    expect(post.json().results[0].status).toBe('accepted');

    const summary = await app.inject({ method: 'GET', url: '/v1/usage/summary', headers: { 'x-tenant-id': s.tenantId } });
    // Beyond 2^53: returned as an exact decimal string.
    expect(summary.json().meters[0].total_qty).toBe('9007199254740993');

    const noTenant = await app.inject({ method: 'POST', url: '/v1/usage', payload: { events: [] } });
    expect(noTenant.statusCode).toBe(401);
    const unknown = await app.inject({ method: 'POST', url: '/v1/usage', headers: { 'x-tenant-id': 'nobody' }, payload: { events: [{}] } });
    expect(unknown.statusCode).toBe(404);
    await app.close();
  });
});
