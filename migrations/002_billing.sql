-- Corrections and invoices.

-- A correction to a closed period: a late event (ref_event_id set) or a manual credit/debit.
-- period_id is the period whose usage changes; billed_period_id is the open period whose
-- invoice carries the difference. Closed invoices are never edited.
create table adjustments (
  id                bigserial primary key,
  tenant_id         text not null references tenants(id),
  period_id         bigint not null references billing_periods(id),
  billed_period_id  bigint not null references billing_periods(id),
  meter_id          bigint not null references meters(id),
  quantity_delta    bigint not null check (quantity_delta <> 0),
  reason            text not null,
  ref_event_id      text,
  created_at        timestamptz not null default clock_timestamp(),
  unique (tenant_id, ref_event_id),
  check (billed_period_id <> period_id)
);
create index adjustments_billed on adjustments (billed_period_id);
create index adjustments_origin on adjustments (period_id, meter_id);

create table invoices (
  id              bigserial primary key,
  tenant_id       text not null references tenants(id),
  period_id       bigint not null unique references billing_periods(id),
  -- exact sum of the lines, in micro-units with six fraction digits
  subtotal_micro  numeric(38, 6) not null,
  -- subtotal rounded half-even to whole micro-units: the only rounding step
  total_micro     bigint not null,
  status          text not null default 'issued' check (status in ('issued')),
  issued_at       timestamptz not null default clock_timestamp()
);

create table invoice_lines (
  invoice_id        bigint not null references invoices(id),
  line_no           int not null,
  kind              text not null check (kind in ('usage', 'adjustment')),
  meter_id          bigint not null references meters(id),
  -- the period whose usage is priced (differs from the invoice's period for adjustments)
  origin_period_id  bigint not null references billing_periods(id),
  tier              int not null,           -- -1 = included allowance
  quantity          bigint not null,        -- negative for a credit
  unit_price_micro  bigint not null,
  price_unit_qty    bigint not null,
  amount_micro      numeric(38, 6) not null, -- exact: quantity * unit_price_micro / price_unit_qty
  primary key (invoice_id, line_no)
);
