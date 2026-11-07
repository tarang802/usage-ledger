import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { formatScaled, parseInteger, parseScaled, roundHalfEven, SCALE } from '../src/money.js';
import { INCLUDED_TIER, PriceError, rate, rateDelta, sumScaled, validatePrice, type MeterPrice, type Tier } from '../src/rating.js';

const priceUnits = [1n, 10n, 100n, 1000n, 10000n, 100000n, 1000000n];

const arbPrice: fc.Arbitrary<MeterPrice> = fc
  .record({
    includedQty: fc.bigInt({ min: 0n, max: 5_000n }),
    priceUnitQty: fc.constantFrom(...priceUnits),
    widths: fc.array(fc.bigInt({ min: 1n, max: 2_000n }), { maxLength: 4 }),
    prices: fc.array(fc.bigInt({ min: 0n, max: 10_000_000n }), { minLength: 5, maxLength: 5 }),
  })
  .map(({ includedQty, priceUnitQty, widths, prices }) => {
    let upTo = 0n;
    const tiers: Tier[] = widths.map((w, i) => {
      upTo += w;
      return { upTo, unitPriceMicro: prices[i]! };
    });
    tiers.push({ upTo: null, unitPriceMicro: prices[widths.length]! });
    return { includedQty, priceUnitQty, tiers };
  });

/** Reference implementation: price every unit one at a time. */
function bruteForce(price: MeterPrice, qty: bigint): bigint {
  let total = 0n;
  for (let unit = 1n; unit <= qty; unit++) {
    if (unit <= price.includedQty) continue;
    const billableIndex = unit - price.includedQty; // 1-based position among billable units
    const tier = price.tiers.find((t) => t.upTo === null || billableIndex <= t.upTo)!;
    total += tier.unitPriceMicro * (SCALE / price.priceUnitQty);
  }
  return total;
}

describe('roundHalfEven', () => {
  it('matches a rational reference for every value, sign and scale', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 15n), max: 10n ** 15n }), fc.constantFrom(1n, 2n, 10n, 1000n, SCALE), (x, scale) => {
        const r = roundHalfEven(x, scale);
        // |x/scale - r| <= 1/2, i.e. |x - r*scale| * 2 <= scale
        const diff = x - r * scale;
        const twice = (diff < 0n ? -diff : diff) * 2n;
        expect(twice <= scale).toBe(true);
        // On an exact tie the result is even.
        if (twice === scale) expect(r % 2n).toBe(0n);
      }),
    );
  });

  it('rounds ties to even', () => {
    expect(roundHalfEven(2_500_000n)).toBe(2n);
    expect(roundHalfEven(3_500_000n)).toBe(4n);
    expect(roundHalfEven(-2_500_000n)).toBe(-2n);
    expect(roundHalfEven(-3_500_000n)).toBe(-4n);
    expect(roundHalfEven(2_500_001n)).toBe(3n);
    expect(roundHalfEven(-1n)).toBe(0n);
  });
});

describe('micro-unit decimals', () => {
  it('format and parse are inverse', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: -(10n ** 24n), max: 10n ** 24n }), (x) => {
        expect(parseScaled(formatScaled(x))).toBe(x);
      }),
    );
  });

  it('parses PostgreSQL numeric output', () => {
    expect(parseScaled('12')).toBe(12_000_000n);
    expect(parseScaled('-0.5')).toBe(-500_000n);
    expect(parseScaled('1.000001')).toBe(1_000_001n);
  });

  it('refuses floats and unsafe integers on input', () => {
    expect(parseInteger(1.5)).toBeNull();
    expect(parseInteger(2 ** 53)).toBeNull();
    expect(parseInteger('1e3')).toBeNull();
    expect(parseInteger('9007199254740993')).toBe(9007199254740993n);
    expect(parseInteger(42)).toBe(42n);
  });
});

describe('graduated rating', () => {
  it('equals pricing each unit individually', () => {
    fc.assert(
      fc.property(arbPrice, fc.bigInt({ min: 0n, max: 12_000n }), (price, qty) => {
        validatePrice(price);
        expect(sumScaled(rate(price, qty))).toBe(bruteForce(price, qty));
      }),
      { numRuns: 200 },
    );
  });

  it('slices partition the quantity', () => {
    fc.assert(
      fc.property(arbPrice, fc.bigInt({ min: 0n, max: 10n ** 12n }), (price, qty) => {
        const slices = rate(price, qty);
        expect(slices.reduce((a, s) => a + s.quantity, 0n)).toBe(qty);
        for (const s of slices) expect(s.quantity > 0n).toBe(true);
      }),
    );
  });

  it('delta between two quantities is exactly the difference of their ratings', () => {
    fc.assert(
      fc.property(arbPrice, fc.bigInt({ min: 0n, max: 20_000n }), fc.bigInt({ min: 0n, max: 20_000n }), (price, a, b) => {
        const delta = sumScaled(rateDelta(price, a, b));
        expect(delta).toBe(sumScaled(rate(price, b)) - sumScaled(rate(price, a)));
        expect(rateDelta(price, a, b).reduce((acc, s) => acc + s.quantity, 0n)).toBe(b - a);
      }),
    );
  });

  it('chained deltas add up to rating the final quantity (late events in any grouping)', () => {
    fc.assert(
      fc.property(arbPrice, fc.bigInt({ min: 0n, max: 5_000n }), fc.array(fc.bigInt({ min: 1n, max: 3_000n }), { maxLength: 6 }), (price, base, deltas) => {
        let q = base;
        let total = sumScaled(rate(price, base));
        for (const d of deltas) {
          total += sumScaled(rateDelta(price, q, q + d));
          q += d;
        }
        expect(total).toBe(sumScaled(rate(price, q)));
      }),
    );
  });

  it('example: 1,000,000 included tokens, then 2000 micro per 1000 tokens', () => {
    const price: MeterPrice = { includedQty: 1_000_000n, priceUnitQty: 1000n, tiers: [{ upTo: null, unitPriceMicro: 2000n }] };
    const slices = rate(price, 1_250_500n);
    expect(slices[0]).toMatchObject({ tier: INCLUDED_TIER, quantity: 1_000_000n });
    expect(slices[1]).toMatchObject({ tier: 0, quantity: 250_500n });
    // 250,500 tokens * 2 micro/token = 501,000 micro exactly
    expect(roundHalfEven(sumScaled(slices))).toBe(501_000n);
  });

  it('rejects malformed tier lists', () => {
    const bad = (tiers: Tier[]) => () => validatePrice({ includedQty: 0n, priceUnitQty: 1n, tiers });
    expect(bad([])).toThrow(PriceError);
    expect(bad([{ upTo: 10n, unitPriceMicro: 1n }])).toThrow(/last tier/);
    expect(bad([{ upTo: 10n, unitPriceMicro: 1n }, { upTo: 5n, unitPriceMicro: 1n }, { upTo: null, unitPriceMicro: 1n }])).toThrow(/increase/);
    expect(bad([{ upTo: null, unitPriceMicro: -1n }])).toThrow(/>= 0/);
  });
});
