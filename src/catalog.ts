import { withTx, pgCode, type Queryable } from './db/pool.js';
import { LedgerError } from './errors.js';
import type { Ledger } from './ledger.js';
import { parseTiers, PriceError, tiersToJson, validatePrice, type MeterPrice, type Tier } from './rating.js';

export interface PlanPriceInput {
  meter: string;
  includedQty: bigint;
  /** Hard cap per period; null means unlimited. */
  quotaQty: bigint | null;
  priceUnitQty: bigint;
  tiers: readonly Tier[];
}

export interface TenantContext {
  id: string;
  planId: bigint;
  periodAnchor: Date;
  /** meter key -> meter id, for the meters priced in the tenant's plan */
  meters: Map<string, bigint>;
}

export async function createMeter(ledger: Ledger, input: { key: string; unit: string }): Promise<{ id: bigint; key: string; unit: string }> {
  try {
    const { rows } = await ledger.pool.query<{ id: bigint }>(
      'insert into meters (key, unit) values ($1, $2) returning id',
      [input.key, input.unit],
    );
    return { id: rows[0]!.id, key: input.key, unit: input.unit };
  } catch (err) {
    if (pgCode(err) === '23505') throw new LedgerError('meter_exists', `meter ${input.key} already exists`, 409);
    if (pgCode(err) === '23514') throw new LedgerError('invalid_meter', 'meter key must match ^[a-z0-9_.-]{1,64}$');
    throw err;
  }
}

/** Plans are immutable once created; a price change is a new plan. */
export async function createPlan(ledger: Ledger, input: { name: string; prices: PlanPriceInput[] }): Promise<{ id: bigint }> {
  for (const p of input.prices) {
    try {
      validatePrice(p);
    } catch (err) {
      if (err instanceof PriceError) throw new LedgerError('invalid_price', `${p.meter}: ${err.message}`);
      throw err;
    }
    if (p.quotaQty !== null && p.quotaQty < 0n) throw new LedgerError('invalid_price', `${p.meter}: quota_qty must be >= 0`);
  }
  return withTx(ledger.pool, async (tx) => {
    let planId: bigint;
    try {
      planId = (await tx.query<{ id: bigint }>('insert into plans (name) values ($1) returning id', [input.name])).rows[0]!.id;
    } catch (err) {
      if (pgCode(err) === '23505') throw new LedgerError('plan_exists', `plan ${input.name} already exists`, 409);
      throw err;
    }
    for (const p of input.prices) {
      const meter = await tx.query<{ id: bigint }>('select id from meters where key = $1', [p.meter]);
      if (!meter.rows[0]) throw new LedgerError('unknown_meter', `meter ${p.meter} does not exist`, 404);
      await tx.query(
        `insert into plan_prices (plan_id, meter_id, included_qty, quota_qty, price_unit_qty, tiers)
         values ($1, $2, $3, $4, $5, $6)`,
        [planId, meter.rows[0].id, p.includedQty, p.quotaQty, p.priceUnitQty, JSON.stringify(tiersToJson(p.tiers))],
      );
    }
    return { id: planId };
  });
}

export async function createTenant(
  ledger: Ledger,
  input: { id: string; name: string; plan: string; periodAnchor: Date },
): Promise<{ id: string }> {
  if (input.periodAnchor.getUTCDate() > 28) {
    throw new LedgerError('invalid_anchor', 'period_anchor must fall on day 1 to 28 (UTC) so every period is a whole month');
  }
  return withTx(ledger.pool, async (tx) => {
    const plan = await tx.query<{ id: bigint }>('select id from plans where name = $1', [input.plan]);
    if (!plan.rows[0]) throw new LedgerError('unknown_plan', `plan ${input.plan} does not exist`, 404);
    try {
      await tx.query('insert into tenants (id, name) values ($1, $2)', [input.id, input.name]);
    } catch (err) {
      if (pgCode(err) === '23505') throw new LedgerError('tenant_exists', `tenant ${input.id} already exists`, 409);
      throw err;
    }
    await tx.query('insert into subscriptions (tenant_id, plan_id, period_anchor) values ($1, $2, $3)', [
      input.id,
      plan.rows[0].id,
      input.periodAnchor,
    ]);
    return { id: input.id };
  });
}

export async function loadTenant(q: Queryable, tenantId: string): Promise<TenantContext> {
  const sub = await q.query<{ plan_id: bigint; period_anchor: Date }>(
    'select plan_id, period_anchor from subscriptions where tenant_id = $1',
    [tenantId],
  );
  const row = sub.rows[0];
  if (!row) throw new LedgerError('unknown_tenant', `tenant ${tenantId} does not exist`, 404);
  const meters = await q.query<{ key: string; id: bigint }>(
    'select m.key, m.id from plan_prices pp join meters m on m.id = pp.meter_id where pp.plan_id = $1',
    [row.plan_id],
  );
  return {
    id: tenantId,
    planId: row.plan_id,
    periodAnchor: row.period_anchor,
    meters: new Map(meters.rows.map((m) => [m.key, m.id])),
  };
}

/** Prices of a plan, keyed by meter id. */
export async function loadPlanPrices(q: Queryable, planId: bigint): Promise<Map<bigint, MeterPrice>> {
  const { rows } = await q.query<{ meter_id: bigint; included_qty: bigint; price_unit_qty: bigint; tiers: unknown }>(
    'select meter_id, included_qty, price_unit_qty, tiers from plan_prices where plan_id = $1',
    [planId],
  );
  return new Map(
    rows.map((r) => [r.meter_id, { includedQty: r.included_qty, priceUnitQty: r.price_unit_qty, tiers: parseTiers(r.tiers) }]),
  );
}
