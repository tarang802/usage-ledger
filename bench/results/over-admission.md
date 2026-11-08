# Quota over-admission by strategy

Generated 2026-11-07T21:16:45.834Z on Node v24.19.0, PostgreSQL 16 in Docker.

5 rounds per row. Each round: 10 units left, N clients each request 1 unit at the same moment.

| strategy | clients | admitted / allowed | over-admitted | requests/s | p99 ms | retries per request | gave up |
| --- | --- | --- | --- | --- | --- | --- | --- |
| naive | 10 | 50 / 50 | 0 | 123 | 100.7 | 0.00 | 0 |
| naive | 50 | 250 / 50 | 200 | 126 | 496.5 | 0.00 | 0 |
| naive | 100 | 500 / 50 | 450 | 142 | 975.1 | 0.00 | 0 |
| naive | 200 | 1000 / 50 | 950 | 109 | 3015.3 | 0.00 | 0 |
| naive (+2 ms gap) | 10 | 50 / 50 | 0 | 24 | 484.7 | 0.00 | 0 |
| naive (+2 ms gap) | 50 | 250 / 50 | 200 | 75 | 830.7 | 0.00 | 0 |
| naive (+2 ms gap) | 100 | 500 / 50 | 450 | 89 | 1473.7 | 0.00 | 0 |
| naive (+2 ms gap) | 200 | 1000 / 50 | 950 | 37 | 9655.5 | 0.00 | 0 |
| atomic | 10 | 50 / 50 | 0 | 83 | 175.9 | 0.00 | 0 |
| atomic | 50 | 50 / 50 | 0 | 118 | 594.8 | 0.00 | 0 |
| atomic | 100 | 50 / 50 | 0 | 146 | 905.5 | 0.00 | 0 |
| atomic | 200 | 50 / 50 | 0 | 156 | 1740.1 | 0.00 | 0 |
| serializable | 10 | 50 / 50 | 0 | 20 | 1025.4 | 4.20 | 0 |
| serializable | 50 | 50 / 50 | 0 | 40 | 1730.0 | 0.81 | 0 |
| serializable | 100 | 50 / 50 | 0 | 87 | 1635.9 | 0.37 | 0 |
| serializable | 200 | 50 / 50 | 0 | 49 | 8156.9 | 0.18 | 0 |
