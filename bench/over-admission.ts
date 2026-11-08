/**
 * Over-admission, throughput and retry rate of the three quota strategies.
 *
 * For each strategy and concurrency level: a quota with exactly 10 units left, then
 * `clients` simultaneous 1-unit requests. Over-admission is units admitted beyond those 10.
 * Repeated `ROUNDS` times; the table shows the totals.
 */
import { ingestEvent } from '../src/ingest.js';
import { createLedger, type QuotaMode } from '../src/ledger.js';
import { RetriesExhausted } from '../src/quota/serializable.js';
import { benchPool, fireClients, freshBenchDatabase, markdownTable, percentile, writeReport } from './harness.js';
import { benchTenant, eventFor } from './fixtures.js';

const LEVELS = (process.env.LEVELS ?? '10,50,100,200').split(',').map(Number);
const ROUNDS = Number(process.env.ROUNDS ?? 5);
const STRATEGIES: { label: string; mode: QuotaMode; raceWindowMs: number }[] = [
  { label: 'naive', mode: 'naive', raceWindowMs: 0 },
  { label: 'naive (+2 ms gap)', mode: 'naive', raceWindowMs: 2 },
  { label: 'atomic', mode: 'atomic', raceWindowMs: 0 },
  { label: 'serializable', mode: 'serializable', raceWindowMs: 0 },
];

const url = await freshBenchDatabase();
const rows: (string | number)[][] = [];

for (const strategy of STRATEGIES) {
  for (const clients of LEVELS) {
    const pool = await benchPool(url, clients);
    const ledger = createLedger(pool, {
      config: { quotaMode: strategy.mode, naiveRaceWindowMs: strategy.raceWindowMs, serializableMaxRetries: 200 },
    });
    let admitted = 0;
    let retries = 0;
    let exhausted = 0;
    let requests = 0;
    let totalMs = 0;
    const latencies: number[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const { tenant, meter } = await benchTenant(ledger, 1000n);
      await ingestEvent(ledger, tenant, eventFor(meter, 990)); // 10 units left; also creates the period
      const run = await fireClients(clients, 1, async () => {
        try {
          return await ingestEvent(ledger, tenant, eventFor(meter, 1));
        } catch (err) {
          if (err instanceof RetriesExhausted) return { status: 'retries_exhausted' as const, retries: err.retries };
          throw err;
        }
      });
      for (const r of run.results) {
        if (r.status === 'accepted') admitted += 1;
        if (r.status === 'retries_exhausted') exhausted += 1;
        retries += r.retries ?? 0;
      }
      requests += clients;
      totalMs += run.durationMs;
      latencies.push(...run.latenciesMs);
    }
    const allowed = 10 * ROUNDS;
    rows.push([
      strategy.label,
      clients,
      `${admitted} / ${allowed}`,
      Math.max(0, admitted - allowed),
      Math.round((requests / totalMs) * 1000),
      percentile(latencies, 99).toFixed(1),
      (retries / requests).toFixed(2),
      exhausted,
    ]);
    console.log(rows.at(-1)!.join('\t'));
    await pool.end();
  }
}

await writeReport(
  'over-admission',
  'Quota over-admission by strategy',
  `${ROUNDS} rounds per row. Each round: 10 units left, N clients each request 1 unit at the same moment.\n\n` +
    markdownTable(
      ['strategy', 'clients', 'admitted / allowed', 'over-admitted', 'requests/s', 'p99 ms', 'retries per request', 'gave up'],
      rows,
    ),
);
