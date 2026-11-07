import { withTx, type Client } from './db/pool.js';
import { loadTenant, type TenantContext } from './catalog.js';
import type { Ledger } from './ledger.js';
import { parseInteger } from './money.js';
import { ensurePeriodAt, type PeriodRow } from './periods.js';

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
  reason?: string;
}

export const MAX_BATCH = 1000;

/**
 * Ingest a batch. Each event is its own transaction, processed in order, so one bad event
 * never takes the rest of the batch with it and a replayed batch is safe.
 */
export async function ingestBatch(ledger: Ledger, tenantId: string, events: unknown[]): Promise<IngestResult[]> {
  const tenant = await loadTenant(ledger.pool, tenantId);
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

  return withTx(ledger.pool, (tx) => ingestInTx(tx, tenant, meterId, event, period));
}

async function ingestInTx(tx: Client, tenant: TenantContext, meterId: bigint, event: UsageEvent, period: PeriodRow): Promise<IngestResult> {
  const inserted = await insertEvent(tx, tenant.id, meterId, event, period.id, false);
  if (!inserted) return classifyExisting(tx, tenant.id, meterId, event);
  await addToRollup(tx, tenant.id, meterId, period.id, 0, event.quantity);
  return { event_id: event.eventId, status: 'accepted', period_id: period.id };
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
