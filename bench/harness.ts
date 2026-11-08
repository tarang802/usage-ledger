import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { createPool, DEFAULT_DATABASE_URL, type Pool } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';

const BENCH_DB = process.env.BENCH_DATABASE_NAME ?? 'ledger_bench';

/** Recreate the benchmark database and return its URL. */
export async function freshBenchDatabase(): Promise<string> {
  const base = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL;
  const admin = new pg.Client({ connectionString: base });
  await admin.connect();
  await admin.query(`drop database if exists ${BENCH_DB} with (force)`);
  await admin.query(`create database ${BENCH_DB}`);
  await admin.end();
  const url = new URL(base);
  url.pathname = `/${BENCH_DB}`;
  const pool = createPool(url.toString(), 2);
  await migrate(pool);
  await pool.end();
  return url.toString();
}

/** A pool with all `max` connections already open, so connection setup is not measured. */
export async function benchPool(url: string, max: number): Promise<Pool> {
  const pool = createPool(url, max);
  const clients = await Promise.all(Array.from({ length: max }, () => pool.connect()));
  for (const c of clients) c.release();
  return pool;
}

export interface LoadResult<T> {
  results: T[];
  latenciesMs: number[];
  durationMs: number;
}

/**
 * Fire `clients` concurrent workers, each running `perClient` operations back to back.
 * All workers start on the same tick. Latency is measured per operation.
 */
export async function fireClients<T>(clients: number, perClient: number, op: (client: number, i: number) => Promise<T>): Promise<LoadResult<T>> {
  const results: T[] = [];
  const latenciesMs: number[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const workers = Array.from({ length: clients }, (_, c) =>
    gate.then(async () => {
      for (let i = 0; i < perClient; i++) {
        const t0 = performance.now();
        results.push(await op(c, i));
        latenciesMs.push(performance.now() - t0);
      }
    }),
  );
  const start = performance.now();
  release();
  await Promise.all(workers);
  return { results, latenciesMs, durationMs: performance.now() - start };
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

export function markdownTable(headers: string[], rows: (string | number)[][]): string {
  const line = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;
  return [line(headers), line(headers.map(() => '---')), ...rows.map(line)].join('\n');
}

export async function writeReport(name: string, title: string, body: string): Promise<void> {
  const dir = new URL('./results/', import.meta.url);
  await mkdir(dir, { recursive: true });
  const header = `# ${title}\n\nGenerated ${new Date().toISOString()} on Node ${process.version}, PostgreSQL 16 in Docker.\n\n`;
  await writeFile(new URL(`${name}.md`, dir), header + body + '\n');
  console.log(header + body);
}
