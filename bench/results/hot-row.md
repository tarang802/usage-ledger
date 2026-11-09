# Hot quota row versus sharded counters

Generated 2026-11-09T01:50:37.491Z on Node v24.19.0, PostgreSQL 16 in Docker.

One tenant, one meter. 50 sequential 1-unit events per client, all clients at once.

| clients | shards | events | events/s | p50 ms | p99 ms | not accepted | reconcile differences |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 16 | 1 | 800 | 340 | 35.2 | 173.4 | 0 | 0 |
| 16 | 4 | 800 | 375 | 32.4 | 137.0 | 0 | 0 |
| 16 | 16 | 800 | 231 | 63.4 | 156.7 | 0 | 0 |
| 64 | 1 | 3200 | 145 | 273.3 | 2010.0 | 0 | 0 |
| 64 | 4 | 3200 | 218 | 161.1 | 1512.6 | 0 | 0 |
| 64 | 16 | 3200 | 281 | 187.8 | 690.7 | 0 | 0 |
