# Reconciler run time by ledger size

Generated 2026-11-08T09:18:22.448Z on Node v24.19.0, PostgreSQL 16 in Docker.

One tenant, 4 meters, 12 periods. Time is a full reconcile (rollups, quotas, late events, invoices).

| ledger rows | rollup keys | differences | reconcile ms | bulk load ms |
| --- | --- | --- | --- | --- |
| 10,000 | 12 | 0 | 36 | 3526 |
| 100,000 | 12 | 0 | 98 | 15391 |
| 1,000,000 | 12 | 0 | 540 | 158825 |
