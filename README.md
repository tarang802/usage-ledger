# usage-ledger

[![ci](https://github.com/tarang802/usage-ledger/actions/workflows/ci.yml/badge.svg)](https://github.com/tarang802/usage-ledger/actions/workflows/ci.yml)

The backend of a usage-based billing system on PostgreSQL. Applications report usage
events: API calls, compute seconds, LLM tokens. usage-ledger does the following with them:

- stores them in an **append-only ledger**, counting each event id exactly once, even when
  clients retry or send the same event concurrently;
- enforces **quotas that cannot be exceeded** by concurrent requests;
- rates usage into invoice lines with **graduated tiers in exact integer money**;
- **closes billing periods** without racing ingestion. Late events become adjustments on
  the next invoice and never edit a closed one;
- **proves its totals** with a reconciler that recomputes everything from the ledger.

TypeScript (Node 22+, strict), Fastify, PostgreSQL 16, `pg`, vitest and fast-check. The
ingestion, quota, rating, close and reconciliation logic is written from scratch. Libraries
are used only for the web server, the database driver and the tests.

## The example, end to end

A plan includes 1,000,000 tokens a month and charges 2,000 micro-units ($0.002) per
thousand after that.

```bash
curl -XPOST localhost:3000/admin/meters -H 'content-type: application/json' \
  -d '{"key":"tokens","unit":"token"}'
curl -XPOST localhost:3000/admin/plans -H 'content-type: application/json' -d '{
  "name":"starter",
  "prices":[{"meter":"tokens","included_qty":1000000,"price_unit_qty":1000,
             "tiers":[{"up_to":null,"unit_price_micro":2000}]}]}'
curl -XPOST localhost:3000/admin/tenants -H 'content-type: application/json' \
  -d '{"id":"acme","plan":"starter","period_anchor":"2026-10-01T00:00:00Z"}'

# The client library retries and sends the same event twice.
curl -XPOST localhost:3000/v1/usage -H 'content-type: application/json' -H 'x-tenant-id: acme' -d '{
  "events":[{"event_id":"a","meter":"tokens","quantity":1250500,"occurred_at":"2026-10-20T00:00:00Z"},
            {"event_id":"a","meter":"tokens","quantity":1250500,"occurred_at":"2026-10-20T00:00:00Z"}]}'
# -> accepted, duplicate

curl -XPOST localhost:3000/v1/periods/1/close -H 'x-tenant-id: acme'
# -> total_micro "501000": 1,000,000 included + 250,500 tokens at 2 micro each
```

An event for October that arrives after October's invoice was issued comes back as
`late_adjusted`. It is billed on November's invoice at October's marginal tier price.
October's invoice never changes.

## Run it

```bash
docker compose up -d --build        # Postgres 16 on :5433, API on :3000 (migrates on start)
```

For local development:

```bash
docker compose up -d db
npm install
npm run migrate && npm run dev
npm test                            # recreates a throwaway ledger_test database
```

Configuration (environment variables):

| variable | default | meaning |
| --- | --- | --- |
| `DATABASE_URL` | `postgres://ledger:ledger@localhost:5433/ledger` | |
| `QUOTA_MODE` | `atomic` | `atomic`, or `naive` / `serializable` for comparison only |
| `QUOTA_SHARDS` | `1` | counter rows per quota and rollup for new periods |
| `MAX_FUTURE_SKEW_MS` | `300000` | events dated further ahead than this are rejected |
| `MIGRATE_ON_START` | unset | `1` applies migrations at startup |
| `FAILPOINTS` | unset | e.g. `ingest.after_quota=kill`, for crash drills |

## API

| | |
| --- | --- |
| `POST /v1/usage` | batch of up to 1,000 events; each result is `accepted`, `duplicate`, `rejected_quota`, `late_adjusted`, `conflict` or `rejected_invalid` |
| `GET /v1/usage/summary[?period_id=]` | per-meter totals and quota for a period (default: current) |
| `POST /v1/periods/:id/close` | close a period that has ended and issue its invoice |
| `GET /v1/invoices/:id` | invoice with exact lines |
| `POST /admin/reconcile` | `{"tenant_id"?, "rebuild"?}`: report differences, optionally rebuild |
| `POST /admin/adjustments` | manual credit or debit on a closed period, billed on the next invoice |
| `POST /admin/meters`, `/admin/plans`, `/admin/tenants` | catalogue setup |

The tenant is named in an `X-Tenant-Id` header, because authentication is out of scope.
Every integer in a response is a decimal string, so values beyond 2^53 stay exact.

## How it works

```
client --POST /v1/usage--> API
  one transaction per event:
    period row FOR SHARE                      (orders against close)
    INSERT usage_events ON CONFLICT DO NOTHING (UNIQUE tenant_id, event_id)
    UPDATE quotas ... WHERE used_qty + q <= limit_qty   (0 rows -> roll back, rejected_quota)
    UPSERT rollups total_qty + q
period close: period row FOR UPDATE -> aggregate ledger -> rate -> invoice -> status closed
reconciler: recompute from usage_events, compare with rollups, quotas, adjustments, invoices
```

- **Idempotency.** `UNIQUE (tenant_id, event_id)`. A repeated id with the same meter and
  quantity is a `duplicate`. A different quantity is a `conflict`, never merged silently.
- **Quotas.** A single conditional `UPDATE` does the check and the increment under the row
  lock, backed by `CHECK (used_qty <= limit_qty)`. The naive read-then-write version is
  kept in [`src/quota/naive_quota.ts`](src/quota/naive_quota.ts) with a test that shows it
  over-admitting. A SERIALIZABLE variant with retry is kept for comparison.
- **Immutability.** Triggers reject `UPDATE`, `DELETE` and `TRUNCATE` on the ledger,
  adjustments, invoices and prices. A billing period changes once, from open to closed.
  Corrections are new rows in `adjustments`.
- **Periods.** An event belongs to the period containing `occurred_at`. If that period is
  closed, the event is stored as a late ledger row plus an adjustment on the next open
  period. Far-future timestamps are rejected.
- **Money.** Quantities are integers and money is integer micro-units, with no floating
  point anywhere. Line amounts are exact, and the total is rounded half-even exactly once.
  See [ADR 0001](docs/adr/0001-money-and-rounding.md).
- **Concurrency.** Lock order and the close/ingest protocol are described in
  [ADR 0002](docs/adr/0002-concurrency.md).
- **Hot rows.** `QUOTA_SHARDS=N` splits a busy tenant's quota and rollup over N rows. Each
  reservation hits one random shard, and spills across all of them (locked in a fixed order)
  only when that shard runs short.

## Guarantees and their tests

| guarantee | test |
| --- | --- |
| A duplicate event, even sent concurrently, is counted once | `tests/ingest.test.ts` (40 concurrent copies) |
| Admitted quantity never exceeds the quota under concurrency | `tests/quota.test.ts` (100 clients, 10 units left; also sharded) |
| The ledger cannot be modified | `tests/integrity.test.ts` |
| Rollups equal ledger aggregates after every crash test | `tests/integrity.test.ts` (throw and backend kill at 3 points, mid-batch crash, crash during close) |
| The invoice total is independent of event order and batching | `tests/billing.test.ts` (fast-check over orderings, batch splits and retries) |
| A closed invoice never changes | `tests/billing.test.ts`, `tests/integrity.test.ts` |
| Close and ingest never interleave unsafely | `tests/billing.test.ts` (close racing 240 concurrent events) |

There are 40 tests in total. The suite also covers the naive over-admission demonstration,
negative adjustments, skewed timestamps, a replayed batch and one very busy tenant.

## Experiments

Run with `npm run bench:quota`, `bench:hot-row`, `bench:ingest` and `bench:reconcile`. The
full tables are in [`bench/results`](bench/results). They were measured on a Windows laptop
with PostgreSQL in Docker Desktop, where every query round trip costs about 1.5 ms and other
databases share the VM. Read the absolute throughput as a floor and compare the rows with
each other.

**Over-admission** (10 units left, N clients request 1 unit each at once, 5 rounds):

| strategy | 50 clients | 200 clients | retries per request (10 clients) |
| --- | --- | --- | --- |
| naive read-then-write | 200 over | 950 over (every request admitted) | 0 |
| atomic conditional update | 0 | 0 | 0 |
| SERIALIZABLE + retry | 0 | 0 | 4.2 |

At 200 clients the atomic update kept p99 at 1.7 s, against 8.2 s for SERIALIZABLE.

**Hot row versus sharded counters** (one tenant, 50 events per client):

| shards | 16 clients: events/s | p99 ms | 64 clients: events/s | p99 ms |
| --- | --- | --- | --- | --- |
| 1 | 340 | 173 | 145 | 2010 |
| 4 | 375 | 137 | 218 | 1513 |
| 16 | 231 | 157 | 281 | 691 |

Sharding pays off once contention is real. At 64 clients it doubles throughput and cuts p99
by two thirds. At 16 clients one row is not yet the bottleneck, and 16 shards cost more
(an extra savepoint round trip, more rows to touch) than they save.

**Reconciler** (full recompute): 36 ms at 10k ledger rows, 98 ms at 100k, 540 ms at 1M.

## Out of scope

Payment collection, tax, a customer portal, multi-currency conversion and real
authentication.

## License

MIT
