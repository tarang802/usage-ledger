import { pgCode, withTx, type Client } from './db/pool.js';
import { lockNextOpenPeriod } from './adjustments.js';
import { loadTenant, type TenantContext } from './catalog.js';
import { failpoint } from './failpoints.js';
import type { Ledger } from './ledger.js';
import { parseInteger } from './money.js';
import { ensurePeriodAt, type PeriodRow } from './periods.js';
import { reserveAtomic } from './quota/atomic.js';
import { QuotaExceeded, type QuotaKey } from './quota/key.js';
import { reserveNaive } from './quota/naive_quota.js';
import { runSerializable } from './quota/serializable.js';

export type IngestStatus = 'accepted' | 'duplicate' | 'conflict' | 'rejected_quota' | 'late_adjusted' | 'rejected_invalid';

export interface UsageEvent {
  eventId: string;
  meter: string;
  quantity: bigint;
  occurredAt: Date;
  properties: Record<string, unknown>;
}

export interface IngestResult {
  event_id: string | null;
  status: IngestStatus;
  period_id?: bigint;
  /** late_adjusted: the open period whose invoice carries the adjustment */
  billed_period_id?: bigint;
  reason?: string;
  /** serializable mode: how many times the transaction was retried */
  retries?: number;
}

export const MAX_BATCH = 1000;

/**
 * Ingest a batch. Each event is its own transaction, processed in order, so one bad event
 * never takes the rest of the batch with it and a replayed batch is safe.
 */
export async function ingestBatch(ledger: Ledger, tenantId: string, events: unknown[]): Promise<IngestResult[]> {
  const tenant = await loadTenant(ledger.pool, tenantId);
  // A late event is billed on the next open period; make sure the current one exists.
  await ensurePeriodAt(ledger, tenant, ledger.now());
  const results: IngestResult[] = [];
  for (const raw of events) results.push(await ingestEvent(ledger, tenant, raw));
  return results;
}

export async function ingestEvent(ledger: Ledger, tenant: TenantContext, raw: unknown): Promise<IngestResult> {
  const parsed = parseUsageEvent(raw);
  if ('invalid' in parsed) return reject(ledger, tenant.id, raw, parsed.eventId, 'rejected_invalid', parsed.invalid);
  const event = parsed;

  if (event.occurredAt.getTime() > ledger.now().getTime() + ledger.config.maxFutureSkewMs) {
    return reject(ledger, tenant.id, raw, event.eventId, 'rejected_invalid', 'occurred_at_in_future');
  }
  const meterId = tenant.meters.get(event.meter);
  if (meterId === undefined) return reject(ledger, tenant.id, raw, event.eventId, 'rejected_invalid', 'meter_not_in_plan');
  const period = await ensurePeriodAt(ledger, tenant, event.occurredAt);
  if (!period) return reject(ledger, tenant.id, raw, event.eventId, 'rejected_invalid', 'before_subscription_start');

  const run = (tx: Client) => ingestInTx(ledger, tx, tenant, meterId, event, period);
  try {
    if (ledger.config.quotaMode === 'serializable') {
      const { value, retries } = await runSerializable(ledger.pool, run, ledger.config.serializableMaxRetries, ledger.random);
      return { ...value, retries };
    }
    return await withDeadlockRetry(() => withTx(ledger.pool, run));
  } catch (err) {
    if (err instanceof QuotaExceeded) return reject(ledger, tenant.id, raw, event.eventId, 'rejected_quota', 'quota_exceeded');
    throw err;
  }
}

/**
 * The sharded spill path can still deadlock against other spills under heavy contention.
 * The event is a single transaction, so PostgreSQL aborting one side leaves nothing behind
 * and the event can simply run again.
 */
async function withDeadlockRetry<T>(fn: () => Promise<T>, attempts = 10): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (pgCode(err) !== '40P01' || i >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 5 * i));
    }
  }
}

/**
 * One transaction: ledger insert, quota reservation, rollup. If the quota is short the
 * whole transaction rolls back, so the ledger never holds an event the quota refused.
 *
 * FOR SHARE on the period row orders this transaction against close (which takes FOR
 * UPDATE): either the period is still open and close waits for this commit, or close has
 * committed and the event becomes an adjustment on the next invoice.
 */
async function ingestInTx(
  ledger: Ledger,
  tx: Client,
  tenant: TenantContext,
  meterId: bigint,
  event: UsageEvent,
  period: PeriodRow,
): Promise<IngestResult> {
  const locked = await tx.query<{ status: string }>('select status from billing_periods where id = $1 for share', [period.id]);
  if (locked.rows[0]!.status === 'closed') return ingestLate(tx, tenant, meterId, event, period);

  const inserted = await insertEvent(tx, tenant.id, meterId, event, period.id, false);
  if (!inserted) return classifyExisting(tx, tenant.id, meterId, event);
  await failpoint('ingest.after_ledger_insert', tx);
  const shard = await reserveQuota(ledger, tx, { tenantId: tenant.id, meterId, periodId: period.id }, event.quantity);
  await failpoint('ingest.after_quota', tx);
  await addToRollup(tx, tenant.id, meterId, period.id, shard, event.quantity);
  await failpoint('ingest.before_commit', tx);
  return { event_id: event.eventId, status: 'accepted', period_id: period.id };
}

/**
 * The event's period is closed and invoiced. Record the event in the ledger (marked late,
 * so it stays deduplicated and auditable) and bill it as an adjustment on the next open
 * period. The closed invoice is not touched, and closed periods do not count against quota.
 */
async function ingestLate(tx: Client, tenant: TenantContext, meterId: bigint, event: UsageEvent, period: PeriodRow): Promise<IngestResult> {
  const billed = await lockNextOpenPeriod(tx, tenant.id, period.start_at);
  const inserted = await insertEvent(tx, tenant.id, meterId, event, period.id, true);
  if (!inserted) return classifyExisting(tx, tenant.id, meterId, event);
  await tx.query(
    `insert into adjustments (tenant_id, period_id, billed_period_id, meter_id, quantity_delta, reason, ref_event_id)
     values ($1, $2, $3, $4, $5, 'late_event', $6)`,
    [tenant.id, period.id, billed.id, meterId, event.quantity, event.eventId],
  );
  return { event_id: event.eventId, status: 'late_adjusted', period_id: period.id, billed_period_id: billed.id };
}

/**
 * Reserve against the period's quota, if the meter has one. Returns the rollup shard to
 * use: the quota shard charged, or a random shard for unlimited meters, so a busy tenant's
 * rollup is spread over the same number of rows as its quota.
 */
async function reserveQuota(ledger: Ledger, tx: Client, key: QuotaKey, qty: bigint): Promise<number> {
  const shards = await quotaShards(ledger, tx, key);
  if (shards === 0) return Math.floor(ledger.random() * ledger.config.quotaShards);
  if (ledger.config.quotaMode === 'atomic') {
    const shard = await reserveAtomic(tx, key, qty, shards, ledger.random);
    if (shard === null) throw new QuotaExceeded();
    return shard;
  }
  if (!(await reserveNaive(tx, key, qty, ledger.config.naiveRaceWindowMs))) throw new QuotaExceeded();
  return 0;
}

// Quota rows are created with their period and never added later, so the count is cacheable.
const shardCounts = new WeakMap<Ledger, Map<string, number>>();

async function quotaShards(ledger: Ledger, tx: Client, key: QuotaKey): Promise<number> {
  let cache = shardCounts.get(ledger);
  if (!cache) shardCounts.set(ledger, (cache = new Map()));
  const k = `${key.tenantId}|${key.meterId}|${key.periodId}`;
  const hit = cache.get(k);
  if (hit !== undefined) return hit;
  const { rows } = await tx.query<{ n: bigint }>(
    'select count(*) as n from quotas where tenant_id = $1 and meter_id = $2 and period_id = $3',
    [key.tenantId, key.meterId, key.periodId],
  );
  const n = Number(rows[0]!.n);
  if (cache.size > 100_000) cache.clear();
  cache.set(k, n);
  return n;
}

/** INSERT ... ON CONFLICT DO NOTHING. False when the (tenant_id, event_id) already exists. */
async function insertEvent(tx: Client, tenantId: string, meterId: bigint, event: UsageEvent, periodId: bigint, late: boolean): Promise<boolean> {
  const res = await tx.query(
    `insert into usage_events (tenant_id, meter_id, event_id, quantity, occurred_at, period_id, late, properties)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (tenant_id, event_id) do nothing`,
    [tenantId, meterId, event.eventId, event.quantity, event.occurredAt, periodId, late, JSON.stringify(event.properties)],
  );
  return res.rowCount === 1;
}

/**
 * The event id is already in the ledger. The same meter and quantity is a retry
 * (duplicate); anything else is a client bug that must not be hidden (conflict).
 */
async function classifyExisting(tx: Client, tenantId: string, meterId: bigint, event: UsageEvent): Promise<IngestResult> {
  const { rows } = await tx.query<{ meter_id: bigint; quantity: bigint; period_id: bigint }>(
    'select meter_id, quantity, period_id from usage_events where tenant_id = $1 and event_id = $2',
    [tenantId, event.eventId],
  );
  const existing = rows[0];
  if (!existing) throw new Error(`event ${event.eventId} conflicted but is not visible`);
  if (existing.meter_id === meterId && existing.quantity === event.quantity) {
    return { event_id: event.eventId, status: 'duplicate', period_id: existing.period_id };
  }
  return { event_id: event.eventId, status: 'conflict', period_id: existing.period_id, reason: 'event_id_reused_with_different_meter_or_quantity' };
}

async function addToRollup(tx: Client, tenantId: string, meterId: bigint, periodId: bigint, shard: number, qty: bigint): Promise<void> {
  await tx.query(
    `insert into rollups (tenant_id, meter_id, period_id, shard, total_qty, event_count)
     values ($1, $2, $3, $4, $5, 1)
     on conflict (tenant_id, meter_id, period_id, shard)
     do update set total_qty = rollups.total_qty + excluded.total_qty, event_count = rollups.event_count + 1`,
    [tenantId, meterId, periodId, shard, qty],
  );
}

async function reject(
  ledger: Ledger,
  tenantId: string,
  raw: unknown,
  eventId: string | null,
  status: IngestStatus,
  reason: string,
): Promise<IngestResult> {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const occurred = typeof r.occurred_at === 'string' ? new Date(r.occurred_at) : null;
  await ledger.pool.query(
    `insert into rejected_events (tenant_id, event_id, meter_key, quantity, occurred_at, reason)
     values ($1, $2, $3, $4, $5, $6)`,
    [
      tenantId,
      eventId,
      typeof r.meter === 'string' ? r.meter.slice(0, 200) : null,
      r.quantity === undefined ? null : String(r.quantity).slice(0, 100),
      occurred && !Number.isNaN(occurred.getTime()) ? occurred : null,
      reason,
    ],
  );
  return { event_id: eventId, status, reason };
}

/** Validate one event from the API: {event_id, meter, quantity, occurred_at, properties?}. */
export function parseUsageEvent(raw: unknown): UsageEvent | { invalid: string; eventId: string | null } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { invalid: 'event_must_be_an_object', eventId: null };
  const r = raw as Record<string, unknown>;
  const eventId = typeof r.event_id === 'string' && r.event_id.length > 0 && r.event_id.length <= 200 ? r.event_id : null;
  if (eventId === null) return { invalid: 'event_id_must_be_1_to_200_chars', eventId: null };
  if (typeof r.meter !== 'string' || r.meter.length === 0) return { invalid: 'meter_required', eventId };
  const quantity = parseInteger(r.quantity);
  if (quantity === null || quantity <= 0n) return { invalid: 'quantity_must_be_a_positive_integer', eventId };
  if (quantity > 9_223_372_036_854_775_807n) return { invalid: 'quantity_out_of_range', eventId };
  const occurredAt = typeof r.occurred_at === 'string' ? new Date(r.occurred_at) : null;
  if (occurredAt === null || Number.isNaN(occurredAt.getTime())) return { invalid: 'occurred_at_must_be_an_iso_timestamp', eventId };
  const properties = r.properties ?? {};
  if (typeof properties !== 'object' || properties === null || Array.isArray(properties)) return { invalid: 'properties_must_be_an_object', eventId };
  return { eventId, meter: r.meter, quantity, occurredAt, properties: properties as Record<string, unknown> };
}
