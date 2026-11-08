/**
 * End-to-end ingest throughput and latency over HTTP: the Fastify app on a local port,
 * C clients posting batches of B events, spread across 20 tenants with quotas.
 */
import type { AddressInfo } from 'node:net';
import { createLedger } from '../src/ledger.js';
import { buildApp } from '../src/server.js';
import { benchPool, fireClients, freshBenchDatabase, markdownTable, percentile, writeReport } from './harness.js';
import { benchTenant, eventFor } from './fixtures.js';

const CLIENTS = (process.env.CLIENTS ?? '8,32').split(',').map(Number);
const BATCHES = (process.env.BATCH ?? '1,50').split(',').map(Number);
const EVENTS_PER_CLIENT = Number(process.env.EVENTS_PER_CLIENT ?? 200);
const TENANTS = 20;

const url = await freshBenchDatabase();
const rows: (string | number)[][] = [];

for (const clients of CLIENTS) {
  const pool = await benchPool(url, clients);
  const ledger = createLedger(pool);
  const app = buildApp(ledger);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const tenants: Awaited<ReturnType<typeof benchTenant>>[] = [];
  for (let t = 0; t < TENANTS; t++) tenants.push(await benchTenant(ledger, 10n ** 12n));

  for (const batch of BATCHES) {
    const requests = Math.max(1, Math.floor(EVENTS_PER_CLIENT / batch));
    const run = await fireClients(clients, requests, async (c, i) => {
      const { tenant, meter } = tenants[(c * 7 + i) % TENANTS]!;
      const res = await fetch(`${base}/v1/usage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-tenant-id': tenant.id },
        body: JSON.stringify({ events: Array.from({ length: batch }, () => eventFor(meter, 1)) }),
      });
      const body = (await res.json()) as { results: { status: string }[] };
      return body.results.filter((r) => r.status === 'accepted').length;
    });
    const events = run.results.reduce((a, b) => a + b, 0);
    rows.push([
      clients,
      batch,
      events,
      Math.round((events / run.durationMs) * 1000),
      percentile(run.latenciesMs, 50).toFixed(1),
      percentile(run.latenciesMs, 99).toFixed(1),
      (percentile(run.latenciesMs, 99) / batch).toFixed(2),
    ]);
    console.log(rows.at(-1)!.join('\t'));
  }
  await app.close();
  await pool.end();
}

await writeReport(
  'ingest-throughput',
  'Ingest throughput over HTTP',
  `${TENANTS} tenants, every event a new id against a quota. Each event is its own transaction.\n\n` +
    markdownTable(['clients', 'events per request', 'events accepted', 'events/s', 'request p50 ms', 'request p99 ms', 'p99 ms per event'], rows),
);
