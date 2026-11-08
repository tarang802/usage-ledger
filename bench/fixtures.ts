import { createMeter, createPlan, createTenant, loadTenant, type TenantContext } from '../src/catalog.js';
import type { Ledger } from '../src/ledger.js';

let n = 0;
const id = (p: string) => `${p}_${Date.now().toString(36)}_${(n++).toString(36)}`;

/** A tenant with one meter. quotaQty null means unlimited. */
export async function benchTenant(ledger: Ledger, quotaQty: bigint | null): Promise<{ tenant: TenantContext; meter: string }> {
  const meter = id('m');
  await createMeter(ledger, { key: meter, unit: 'unit' });
  const plan = id('plan');
  await createPlan(ledger, {
    name: plan,
    prices: [{ meter, includedQty: 0n, quotaQty, priceUnitQty: 1n, tiers: [{ upTo: null, unitPriceMicro: 1n }] }],
  });
  const tenantId = id('t');
  await createTenant(ledger, { id: tenantId, name: tenantId, plan, periodAnchor: new Date('2026-01-01T00:00:00Z') });
  return { tenant: await loadTenant(ledger.pool, tenantId), meter };
}

export function eventFor(meter: string, quantity: number, eventId: string = id('e')) {
  return { event_id: eventId, meter, quantity, occurred_at: new Date().toISOString() };
}
