import { SCALE, parseInteger } from './money.js';

/** One graduated tier. upTo is cumulative over the billable quantity; null means unbounded. */
export interface Tier {
  upTo: bigint | null;
  unitPriceMicro: bigint;
}

export interface MeterPrice {
  /** Free allowance, consumed before any tier. */
  includedQty: bigint;
  /** Tier prices are micro-units per this many units. Divides 1e6. */
  priceUnitQty: bigint;
  tiers: readonly Tier[];
}

/** The part of a quantity that falls in one tier. tier -1 is the included allowance. */
export interface Slice {
  tier: number;
  quantity: bigint;
  unitPriceMicro: bigint;
  /** Exact amount in 1e-6 micro-units. */
  amountScaled: bigint;
}

export const INCLUDED_TIER = -1;

const PRICE_UNITS = new Set([1n, 10n, 100n, 1000n, 10000n, 100000n, 1000000n]);

export class PriceError extends Error {}

/** Check a price definition; throws PriceError with the first problem found. */
export function validatePrice(price: MeterPrice): void {
  if (price.includedQty < 0n) throw new PriceError('included_qty must be >= 0');
  if (!PRICE_UNITS.has(price.priceUnitQty)) throw new PriceError('price_unit_qty must be a power of ten from 1 to 1000000');
  if (price.tiers.length === 0) throw new PriceError('at least one tier is required');
  let previous = 0n;
  price.tiers.forEach((tier, i) => {
    const last = i === price.tiers.length - 1;
    if (tier.unitPriceMicro < 0n) throw new PriceError(`tier ${i}: unit_price_micro must be >= 0`);
    if (last && tier.upTo !== null) throw new PriceError('the last tier must have up_to null');
    if (!last) {
      if (tier.upTo === null) throw new PriceError(`tier ${i}: only the last tier may have up_to null`);
      if (tier.upTo <= previous) throw new PriceError(`tier ${i}: up_to must increase`);
      previous = tier.upTo;
    }
  });
}

/** Split qty across the included allowance and the tiers, with exact amounts. */
export function rate(price: MeterPrice, qty: bigint): Slice[] {
  if (qty < 0n) throw new RangeError('quantity must be >= 0');
  const slices: Slice[] = [];
  const included = qty < price.includedQty ? qty : price.includedQty;
  if (included > 0n) {
    slices.push({ tier: INCLUDED_TIER, quantity: included, unitPriceMicro: 0n, amountScaled: 0n });
  }
  const perUnit = SCALE / price.priceUnitQty;
  let remaining = qty - included;
  let floor = 0n;
  for (let i = 0; i < price.tiers.length && remaining > 0n; i++) {
    const tier = price.tiers[i]!;
    const width = tier.upTo === null ? remaining : tier.upTo - floor;
    const take = remaining < width ? remaining : width;
    slices.push({
      tier: i,
      quantity: take,
      unitPriceMicro: tier.unitPriceMicro,
      amountScaled: take * tier.unitPriceMicro * perUnit,
    });
    remaining -= take;
    if (tier.upTo !== null) floor = tier.upTo;
  }
  return slices;
}

/**
 * What changes when a period's quantity moves from `before` to `after`: per tier, the
 * quantity and amount differences (negative for a reduction). Used to bill late usage and
 * credits at the marginal tier price of the period they belong to.
 */
export function rateDelta(price: MeterPrice, before: bigint, after: bigint): Slice[] {
  const byTier = new Map<number, Slice>();
  for (const s of rate(price, after)) byTier.set(s.tier, { ...s });
  for (const s of rate(price, before)) {
    const cur = byTier.get(s.tier) ?? { tier: s.tier, quantity: 0n, unitPriceMicro: s.unitPriceMicro, amountScaled: 0n };
    cur.quantity -= s.quantity;
    cur.amountScaled -= s.amountScaled;
    byTier.set(s.tier, cur);
  }
  return [...byTier.values()].filter((s) => s.quantity !== 0n).sort((a, b) => a.tier - b.tier);
}

export function sumScaled(slices: readonly { amountScaled: bigint }[]): bigint {
  return slices.reduce((acc, s) => acc + s.amountScaled, 0n);
}

/** Parse the stored/API JSON form: [{up_to, unit_price_micro}]. */
export function parseTiers(raw: unknown): Tier[] {
  if (!Array.isArray(raw)) throw new PriceError('tiers must be an array');
  return raw.map((t, i) => {
    if (typeof t !== 'object' || t === null) throw new PriceError(`tier ${i} must be an object`);
    const { up_to, unit_price_micro } = t as Record<string, unknown>;
    const upTo = up_to === null || up_to === undefined ? null : parseInteger(up_to);
    const unitPriceMicro = parseInteger(unit_price_micro);
    if (up_to !== null && up_to !== undefined && upTo === null) throw new PriceError(`tier ${i}: up_to must be an integer`);
    if (unitPriceMicro === null) throw new PriceError(`tier ${i}: unit_price_micro must be an integer`);
    return { upTo, unitPriceMicro };
  });
}

/** Stored JSON form. Integers are strings so values beyond 2^53 survive JSON.parse. */
export function tiersToJson(tiers: readonly Tier[]): { up_to: string | null; unit_price_micro: string }[] {
  return tiers.map((t) => ({ up_to: t.upTo === null ? null : t.upTo.toString(), unit_price_micro: t.unitPriceMicro.toString() }));
}
