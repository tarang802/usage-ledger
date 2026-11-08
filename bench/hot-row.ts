/**
 * Hot-row contention: one busy tenant, one meter, one quota row per period, versus the same
 * quota split over N counter shards. Every request is a 1-unit event against a quota large
 * enough never to run out, so the only difference is lock contention on the counters.
 */
import { ingestEvent } from '../src/ingest.js';
import { createLedger } from '../src/ledger.js';
import { reconcile } from '../src/reconcile.js';
import { benchPool, fireClients, freshBenchDatabase, markdownTable, percentile, writeReport } from './harness.js';
import { benchTenant, eventFor } from './fixtures.js';

const CLIENTS = (process.env.CLIENTS ?? '16,64').split(',').map(Number);
const SHARDS = (process.env.SHARDS ?? '1,4,16').split(',').map(Number);
const PER_CLIENT = Number(process.env.PER_CLIENT ?? 50);

const url = await freshBenchDatabase();
const rows: (string | number)[][] = [];

for (const clients of CLIENTS) {
  for (const shards of SHARDS) {
    const pool = await benchPool(url, clients);
    const ledger = createLedger(pool, { config: { quotaShards: shards } });
    const { tenant, meter } = await benchTenant(ledger, 10n ** 12n);
    await ingestEvent(ledger, tenant, eventFor(meter, 1)); // create the period and its counters
    const run = await fireClients(clients, PER_CLIENT, () => ingestEvent(ledger, tenant, eventFor(meter, 1)));
    const failed = run.results.filter((r) => r.status !== 'accepted').length;
    const report = await reconcile(ledger, { tenantId: tenant.id });
    rows.push([
      clients,
      shards,
      run.results.length,
      Math.round((run.results.length / run.durationMs) * 1000),
      percentile(run.latenciesMs, 50).toFixed(1),
      percentile(run.latenciesMs, 99).toFixed(1),
      failed,
      report.differences.length,
    ]);
    console.log(rows.at(-1)!.join('\t'));
    await pool.end();
  }
}

await writeReport(
  'hot-row',
  'Hot quota row versus sharded counters',
  `One tenant, one meter. ${PER_CLIENT} sequential 1-unit events per client, all clients at once.\n\n` +
    markdownTable(['clients', 'shards', 'events', 'events/s', 'p50 ms', 'p99 ms', 'not accepted', 'reconcile differences'], rows),
);
