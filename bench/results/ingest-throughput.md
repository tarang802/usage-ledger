# Ingest throughput over HTTP

Generated 2026-11-08T09:15:16.121Z on Node v24.19.0, PostgreSQL 16 in Docker.

20 tenants, every event a new id against a quota. Each event is its own transaction.

| clients | events per request | events accepted | events/s | request p50 ms | request p99 ms | p99 ms per event |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | 1 | 1600 | 26 | 266.8 | 1117.3 | 1117.33 |
| 8 | 50 | 1600 | 90 | 3776.1 | 6909.0 | 138.18 |
| 32 | 1 | 6400 | 63 | 378.8 | 2322.0 | 2321.97 |
| 32 | 50 | 6400 | 209 | 7252.1 | 9725.0 | 194.50 |
