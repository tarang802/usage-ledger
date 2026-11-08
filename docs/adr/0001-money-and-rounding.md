# ADR 0001: Integer money, exact lines, one rounding at the invoice total

Status: accepted

## Context

Prices are often quoted per thousand or per million units ("$0.0015 per 1,000 tokens").
Charged per unit, that is 1.5 micro-units, which is not a whole number of micro-units.
If each line is rounded, totals depend on how usage is split into lines. A late event
billed as a separate adjustment line would then cost a different amount than the same
event billed on time. Floating point makes it worse: sums depend on addition order.

## Decision

1. **Quantities are `bigint`.** `int8` in PostgreSQL. The `pg` driver is configured to parse
   `int8` straight to JavaScript `bigint`. API input accepts safe integers or digit strings
   and rejects floats. API output writes every bigint as a decimal string.
2. **Money is integer micro-units** (1e-6 of a currency unit). There is no floating point
   anywhere in the code path.
3. **Each tier price is micro-units per `price_unit_qty` units.** `price_unit_qty` must be
   a power of ten from 1 to 1,000,000 (a `CHECK` constraint enforces it). Every line amount,
   `quantity * unit_price_micro / price_unit_qty`, is therefore an exact multiple of 1e-6
   micro-units. Lines are computed in that scaled integer unit and stored exactly as
   `numeric(38,6)` micro-units. They are never rounded.
4. **Rounding happens once.** The invoice `total_micro` is the exact subtotal rounded to
   whole micro-units, **half to even** (banker's rounding). Half-even has no upward bias
   when summed over many invoices, and it treats credits (negative subtotals)
   symmetrically with charges.
5. **Adjustments are priced by difference.** A correction moving a period from quantity
   `a` to `b` is billed as `rate(b) - rate(a)`, tier by tier, at the origin period's plan.
   The sum of a period's original invoice and every later adjustment therefore equals
   rating the period's final quantity in one go. No rounding ever enters the lines.

## Consequences

- The invoice total depends only on the total quantity per meter, never on event order,
  batching, how many late adjustments there were, or line order. This is tested in
  `tests/billing.test.ts` (an ingestion-level property test) and `tests/rating.test.ts`.
- Displayed line amounts can carry up to six fraction digits of a micro-unit. Their sum is
  the exact `subtotal_micro`, and `total_micro` differs from it by at most half a micro-unit.
- Prices that would need a `price_unit_qty` other than a power of ten (per 3 units, say)
  are not supported. That is a deliberate limit that keeps every amount exact.

## Tests

- `roundHalfEven` is checked against a rational-arithmetic reference over random values,
  signs and scales, plus explicit tie cases.
- Graduated rating is checked against pricing every unit one at a time.
- `rateDelta` chained over any sequence of corrections equals rating the final quantity.
