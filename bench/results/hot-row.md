# Hot quota row versus sharded counters

Generated 2026-11-08T09:10:13.647Z on Node v24.19.0, PostgreSQL 16 in Docker.

One tenant, one meter. 50 sequential 1-unit events per client, all clients at once.

| clients | shards | events | events/s | p50 ms | p99 ms | not accepted | reconcile differences |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 16 | 1 | 800 | 97 | 114.4 | 649.4 | 0 | 0 |
| 16 | 4 | 800 | 220 | 56.9 | 242.2 | 0 | 0 |
| 16 | 16 | 800 | 275 | 51.1 | 137.1 | 0 | 0 |
| 64 | 1 | 3200 | 64 | 530.8 | 5660.8 | 0 | 0 |
| 64 | 4 | 3200 | 198 | 104.3 | 2389.3 | 0 | 0 |
| 64 | 16 | 3200 | 164 | 239.8 | 2012.7 | 0 | 0 |
