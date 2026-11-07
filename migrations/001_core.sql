-- Catalogue, subscriptions, billing periods and the usage ledger.
-- Quantities are bigint. Money is bigint micro-units (1e-6 of a currency unit).

create table tenants (
  id          text primary key check (length(id) between 1 and 100),
  name        text not null,
  created_at  timestamptz not null default now()
);

create table meters (
  id           bigserial primary key,
  key          text not null unique check (key ~ '^[a-z0-9_.-]{1,64}$'),
  unit         text not null,
  aggregation  text not null default 'sum' check (aggregation in ('sum'))
);

create table plans (
  id    bigserial primary key,
  name  text not null unique
);

-- tiers: [{"up_to": "<int>" | null, "unit_price_micro": "<int>"}, ...]
-- Tiers apply to the quantity above included_qty. A tier's price is in micro-units per
-- price_unit_qty units ("2000 micro per 1000 tokens"). price_unit_qty divides 1e6, so every
-- line amount is an exact multiple of 1e-6 micro (see docs/adr/0001-money-and-rounding.md).
create table plan_prices (
  plan_id         bigint not null references plans(id),
  meter_id        bigint not null references meters(id),
  included_qty    bigint not null default 0 check (included_qty >= 0),
  quota_qty       bigint check (quota_qty is null or quota_qty >= 0),
  price_unit_qty  bigint not null default 1
                  check (price_unit_qty in (1, 10, 100, 1000, 10000, 100000, 1000000)),
  tiers           jsonb not null check (jsonb_typeof(tiers) = 'array'),
  primary key (plan_id, meter_id)
);

-- Periods are whole calendar months counted from period_anchor (UTC). Anchor days stop at
-- the 28th so every month has the same day.
create table subscriptions (
  tenant_id      text primary key references tenants(id),
  plan_id        bigint not null references plans(id),
  period_anchor  timestamptz not null
                 check (extract(day from period_anchor at time zone 'UTC') <= 28)
);

create table billing_periods (
  id         bigserial primary key,
  tenant_id  text not null references tenants(id),
  plan_id    bigint not null references plans(id),
  start_at   timestamptz not null,
  end_at     timestamptz not null,
  status     text not null default 'open' check (status in ('open', 'closed')),
  closed_at  timestamptz,
  unique (tenant_id, start_at),
  check (end_at > start_at),
  check ((status = 'closed') = (closed_at is not null))
);

-- The ledger. One row per accepted event id; late rows (their period was already closed)
-- are billed through adjustments and never counted in the period's rollup.
create table usage_events (
  id           bigserial primary key,
  tenant_id    text not null references tenants(id),
  meter_id     bigint not null references meters(id),
  event_id     text not null check (length(event_id) between 1 and 200),
  quantity     bigint not null check (quantity > 0),
  occurred_at  timestamptz not null,
  received_at  timestamptz not null default clock_timestamp(),
  period_id    bigint not null references billing_periods(id),
  late         boolean not null default false,
  properties   jsonb not null default '{}',
  unique (tenant_id, event_id)
);
create index usage_events_period_meter on usage_events (period_id, meter_id) where not late;

-- Audit trail for events that were not admitted (quota, validation).
create table rejected_events (
  id           bigserial primary key,
  tenant_id    text not null,
  event_id     text,
  meter_key    text,
  quantity     text,
  occurred_at  timestamptz,
  reason       text not null,
  received_at  timestamptz not null default clock_timestamp()
);
create index rejected_events_tenant on rejected_events (tenant_id, received_at);

-- Running totals of on-time ledger rows. Split into shards so a single busy tenant does not
-- serialize on one row; readers sum over shards.
create table rollups (
  tenant_id    text not null,
  meter_id     bigint not null,
  period_id    bigint not null references billing_periods(id),
  shard        int not null default 0 check (shard >= 0),
  total_qty    bigint not null default 0 check (total_qty >= 0),
  event_count  bigint not null default 0 check (event_count >= 0),
  primary key (tenant_id, meter_id, period_id, shard)
);

create table quotas (
  tenant_id  text not null,
  meter_id   bigint not null,
  period_id  bigint not null references billing_periods(id),
  shard      int not null default 0 check (shard >= 0),
  limit_qty  bigint not null check (limit_qty >= 0),
  used_qty   bigint not null default 0 check (used_qty >= 0),
  primary key (tenant_id, meter_id, period_id, shard),
  check (used_qty <= limit_qty)
);
