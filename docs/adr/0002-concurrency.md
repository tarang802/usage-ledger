# ADR 0002: How ingest, quotas and close stay correct under concurrency

Status: accepted

## Ingest is one READ COMMITTED transaction per event

```
select status from billing_periods where id = $p for share     -- orders us against close
insert into usage_events ... on conflict (tenant_id, event_id) do nothing
update quotas set used_qty = used_qty + $q
  where ... and used_qty + $q <= limit_qty                      -- zero rows: roll back, rejected_quota
insert into rollups ... on conflict do update set total_qty = total_qty + $q
commit
```

- **Duplicates.** The unique index makes a concurrent second insert of the same id wait
  for the first transaction. If the first commits, the second sees the conflict and
  compares meter and quantity: equal means `duplicate`, different means `conflict`. If the
  first rolls back (quota refused), the second proceeds as if it were first.
- **Quota.** The comparison and the increment are one statement under the row lock, so
  reservations queue and each one sees the result of the one before. The `CHECK
  (used_qty <= limit_qty)` constraint backs this up.
- **Crash safety.** The ledger row, the quota and the rollup commit together or not at all.
  The failpoint tests kill the backend between each step.

## The two other quota strategies are kept on purpose

- `naive_quota.ts` reads, compares in code and writes back an absolute value. Under READ
  COMMITTED this loses updates and over-admits. With 200 concurrent clients and 10 units
  left it admitted every request (see `bench/results/over-admission.md`).
- `serializable` runs the same naive code at SERIALIZABLE and retries on `40001`. It is
  exact, but pays in retries and in latency at high concurrency.

## Close versus ingest

Close takes `FOR UPDATE` on the period row and ingest takes `FOR SHARE`. Close therefore
waits for in-flight ingests. Ingests that arrive during the close wait for it and then
read the period as closed, so they take the late path: a late ledger row plus an
adjustment billed on the next open period, which they lock `FOR SHARE` in turn. An event is
either on the invoice or an adjustment after it, exactly once. Periods close in order and
only after they end.

## Sharded counters

With `QUOTA_SHARDS=N`, each period's quota and rollup are split over N rows. A reservation
tries one random shard with the same conditional update. If that shard is short, it locks
all shards in ascending order and takes what is left. Lock order is always quota shards
(ascending), then rollup shard. The reconciler's rebuild uses the same order.

One trap here: a fast-path `UPDATE` that fails its condition is not lock-free. Under READ
COMMITTED, an UPDATE that had to wait for a concurrent writer locks the newest row version
before re-checking its `WHERE` clause, and keeps the lock even when the re-check fails. A
spiller would then sweep the shards in order while already holding one out of order, and
deadlock (PostgreSQL's deadlock report showed exactly that cycle, four spillers in the
`FOR UPDATE` sweep). With more than one shard the fast path therefore runs in a savepoint
that is rolled back on failure, releasing that lock before the sweep. The sharded test runs
without any deadlock retry.
