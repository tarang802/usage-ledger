import { createMeter, createPlan, createTenant, loadTenant, type TenantContext } from '../src/catalog.js';
import { createPool } from '../src/db/pool.js';
import { createLedger, type Ledger, type LedgerConfig } from '../src/ledger.js';
import type { Tier } from '../src/rating.js';
import { testDatabaseUrl } from './db-url.js';

let counter = 0;

/** Lowercase id unique across test runs and files (the database is shared and append-only). */
export function uid(prefix: string): string {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}_${process.pid.toString(36)}_${counter.toString(36)}`;
}

export function testLedger(
  options: { config?: Partial<LedgerConfig>; now?: () => Date; poolMax?: number; random?: () => number } = {},
): Ledger {
  return createLedger(createPool(testDatabaseUrl(), options.poolMax ?? 30), options);
}

export interface MeterSpec {
  includedQty?: bigint;
  quotaQty?: bigint | null;
  priceUnitQty?: bigint;
  tiers?: readonly Tier[];
}

export interface Seeded {
  tenantId: string;
  /** meter keys in the order given */
  meters: string[];
  tenant: TenantContext;
}

/** A tenant on a fresh plan with fresh meters. */
export async function seedTenant(
  ledger: Ledger,
  options: { meters?: MeterSpec[]; anchor?: Date } = {},
): Promise<Seeded> {
  return (await seedTenants(ledger, 1, options))[0]!;
}

/** n tenants sharing one fresh plan. */
export async function seedTenants(
  ledger: Ledger,
  n: number,
  options: { meters?: MeterSpec[]; anchor?: Date } = {},
): Promise<Seeded[]> {
  const specs = options.meters ?? [{}];
  const meters: string[] = [];
  for (const _ of specs) {
    const key = uid('m');
    await createMeter(ledger, { key, unit: 'unit' });
    meters.push(key);
  }
  const plan = uid('plan');
  await createPlan(ledger, {
    name: plan,
    prices: specs.map((s, i) => ({
      meter: meters[i]!,
      includedQty: s.includedQty ?? 0n,
      quotaQty: s.quotaQty ?? null,
      priceUnitQty: s.priceUnitQty ?? 1n,
      tiers: s.tiers ?? [{ upTo: null, unitPriceMicro: 10n }],
    })),
  });
  const out: Seeded[] = [];
  for (let i = 0; i < n; i++) {
    const tenantId = uid('t');
    await createTenant(ledger, { id: tenantId, name: tenantId, plan, periodAnchor: options.anchor ?? new Date('2026-01-01T00:00:00Z') });
    out.push({ tenantId, meters, tenant: await loadTenant(ledger.pool, tenantId) });
  }
  return out;
}

/** Midnight UTC on the 1st of last month: period 0 has ended and can be closed; period 1 is current. */
export function lastMonthAnchor(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
}

/** A timestamp inside last month (offsetMs from its start). */
export function inLastMonth(offsetMs = 3_600_000, now: Date = new Date()): Date {
  return new Date(lastMonthAnchor(now).getTime() + offsetMs);
}

export async function periodAt(ledger: Ledger, tenantId: string, at: Date): Promise<bigint> {
  const { rows } = await ledger.pool.query<{ id: bigint }>(
    'select id from billing_periods where tenant_id = $1 and start_at <= $2 and end_at > $2',
    [tenantId, at],
  );
  if (!rows[0]) throw new Error('no period');
  return rows[0].id;
}

export function event(meter: string, quantity: bigint | number | string, occurredAt: Date | string, eventId: string = uid('e')) {
  return {
    event_id: eventId,
    meter,
    quantity: typeof quantity === 'bigint' ? quantity.toString() : quantity,
    occurred_at: typeof occurredAt === 'string' ? occurredAt : occurredAt.toISOString(),
  };
}

/** Start n calls together and wait for all of them. */
export async function concurrently<T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const running = Array.from({ length: n }, (_, i) => gate.then(() => fn(i)));
  release();
  return Promise.all(running);
}

export function countBy<T extends string>(values: T[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const v of values) out[v] = (out[v] ?? 0) + 1;
  return out;
}

export async function ledgerTotal(ledger: Ledger, tenantId: string, meter: string): Promise<{ qty: bigint; count: bigint }> {
  const { rows } = await ledger.pool.query<{ qty: bigint; count: bigint }>(
    `select coalesce(sum(e.quantity), 0)::bigint as qty, count(*)::bigint as count
     from usage_events e join meters m on m.id = e.meter_id
     where e.tenant_id = $1 and m.key = $2 and not e.late`,
    [tenantId, meter],
  );
  return rows[0]!;
}
