import { loadPlanPrices } from './catalog.js';
import type { Queryable } from './db/pool.js';
import { LedgerError } from './errors.js';
import type { Ledger } from './ledger.js';
import { formatScaled, parseScaled, roundHalfEven } from './money.js';
import { rate, rateDelta, sumScaled, type MeterPrice } from './rating.js';
import type { PeriodRow } from './periods.js';

export interface ComputedLine {
  kind: 'usage' | 'adjustment';
  meterId: bigint;
  originPeriodId: bigint;
  tier: number;
  quantity: bigint;
  unitPriceMicro: bigint;
  priceUnitQty: bigint;
  amountScaled: bigint;
}

export interface ComputedInvoice {
  lines: ComputedLine[];
  subtotalScaled: bigint;
  totalMicro: bigint;
}

export interface UsageInput {
  meterId: bigint;
  quantity: bigint;
  price: MeterPrice;
}

/** Corrections to one earlier period and meter, billed on this invoice. */
export interface AdjustmentInput {
  meterId: bigint;
  originPeriodId: bigint;
  /** on-time usage of the origin period, from the ledger */
  base: bigint;
  /** corrections already billed on earlier invoices */
  prior: bigint;
  /** corrections billed on this invoice */
  delta: bigint;
  price: MeterPrice;
}

/**
 * Price a period. Usage lines rate the period's on-time total. Adjustment lines bill the
 * change from (base + prior) to (base + prior + delta) at the origin period's tiers, so a
 * late event costs what it would have cost on time. Lines are exact; the total is rounded
 * once. Depends only on the inputs' sums, never on event order or batching.
 */
export function computeInvoice(periodId: bigint, usage: UsageInput[], adjustments: AdjustmentInput[]): ComputedInvoice {
  const lines: ComputedLine[] = [];
  for (const u of [...usage].sort((a, b) => cmp(a.meterId, b.meterId))) {
    for (const s of rate(u.price, u.quantity)) {
      lines.push({ kind: 'usage', meterId: u.meterId, originPeriodId: periodId, tier: s.tier, quantity: s.quantity, unitPriceMicro: s.unitPriceMicro, priceUnitQty: u.price.priceUnitQty, amountScaled: s.amountScaled });
    }
  }
  const sortedAdj = [...adjustments].sort((a, b) => cmp(a.originPeriodId, b.originPeriodId) || cmp(a.meterId, b.meterId));
  for (const a of sortedAdj) {
    const before = a.base + a.prior;
    for (const s of rateDelta(a.price, before, before + a.delta)) {
      lines.push({ kind: 'adjustment', meterId: a.meterId, originPeriodId: a.originPeriodId, tier: s.tier, quantity: s.quantity, unitPriceMicro: s.unitPriceMicro, priceUnitQty: a.price.priceUnitQty, amountScaled: s.amountScaled });
    }
  }
  const subtotalScaled = sumScaled(lines);
  return { lines, subtotalScaled, totalMicro: roundHalfEven(subtotalScaled) };
}

function cmp(a: bigint, b: bigint): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Gather a period's invoice inputs from the ledger (never from rollups). Close uses this to
 * issue the invoice and the reconciler uses it to check an issued one.
 */
export async function loadInvoiceInputs(q: Queryable, period: PeriodRow): Promise<{ usage: UsageInput[]; adjustments: AdjustmentInput[] }> {
  const priceCache = new Map<bigint, Map<bigint, MeterPrice>>();
  const priceFor = async (planId: bigint, meterId: bigint): Promise<MeterPrice> => {
    let prices = priceCache.get(planId);
    if (!prices) priceCache.set(planId, (prices = await loadPlanPrices(q, planId)));
    const price = prices.get(meterId);
    if (!price) throw new Error(`plan ${planId} has no price for meter ${meterId}`);
    return price;
  };

  const usageRows = await q.query<{ meter_id: bigint; qty: bigint }>(
    `select meter_id, sum(quantity)::bigint as qty from usage_events
     where period_id = $1 and not late group by meter_id`,
    [period.id],
  );
  const usage: UsageInput[] = [];
  for (const r of usageRows.rows) usage.push({ meterId: r.meter_id, quantity: r.qty, price: await priceFor(period.plan_id, r.meter_id) });

  const adjRows = await q.query<{ origin: bigint; origin_plan: bigint; meter_id: bigint; delta: bigint; base: bigint; prior: bigint }>(
    `select a.period_id as origin, o.plan_id as origin_plan, a.meter_id, sum(a.quantity_delta)::bigint as delta,
            (select coalesce(sum(e.quantity), 0) from usage_events e
              where e.period_id = a.period_id and e.meter_id = a.meter_id and not e.late)::bigint as base,
            (select coalesce(sum(p.quantity_delta), 0) from adjustments p
              join billing_periods b on b.id = p.billed_period_id
              where p.period_id = a.period_id and p.meter_id = a.meter_id and b.start_at < $2)::bigint as prior
     from adjustments a join billing_periods o on o.id = a.period_id
     where a.billed_period_id = $1
     group by a.period_id, o.plan_id, a.meter_id`,
    [period.id, period.start_at],
  );
  const adjustments: AdjustmentInput[] = [];
  for (const r of adjRows.rows) {
    adjustments.push({ meterId: r.meter_id, originPeriodId: r.origin, base: r.base, prior: r.prior, delta: r.delta, price: await priceFor(r.origin_plan, r.meter_id) });
  }
  return { usage, adjustments };
}

export interface InvoiceView {
  id: bigint;
  tenant_id: string;
  period_id: bigint;
  status: string;
  issued_at: Date;
  subtotal_micro: string;
  total_micro: bigint;
  lines: {
    line_no: number;
    kind: string;
    meter: string;
    origin_period_id: bigint;
    tier: number;
    quantity: bigint;
    unit_price_micro: bigint;
    price_unit_qty: bigint;
    amount_micro: string;
  }[];
}

export async function getInvoice(ledger: Ledger, invoiceId: bigint, tenantId?: string): Promise<InvoiceView> {
  const inv = await ledger.pool.query<{ id: bigint; tenant_id: string; period_id: bigint; status: string; issued_at: Date; subtotal_micro: string; total_micro: bigint }>(
    'select id, tenant_id, period_id, status, issued_at, subtotal_micro::text, total_micro from invoices where id = $1',
    [invoiceId],
  );
  const row = inv.rows[0];
  if (!row || (tenantId !== undefined && row.tenant_id !== tenantId)) throw new LedgerError('unknown_invoice', `invoice ${invoiceId} not found`, 404);
  const lines = await ledger.pool.query<InvoiceView['lines'][number]>(
    `select l.line_no, l.kind, m.key as meter, l.origin_period_id, l.tier, l.quantity, l.unit_price_micro, l.price_unit_qty, l.amount_micro::text
     from invoice_lines l join meters m on m.id = l.meter_id where l.invoice_id = $1 order by l.line_no`,
    [invoiceId],
  );
  return { ...row, subtotal_micro: formatScaled(parseScaled(row.subtotal_micro)), lines: lines.rows.map((l) => ({ ...l, amount_micro: formatScaled(parseScaled(l.amount_micro)) })) };
}
