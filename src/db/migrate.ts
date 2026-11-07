import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPool, withTx, type Pool } from './pool.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

/** Apply every migrations/*.sql file not yet recorded, in name order, each in its own transaction. */
export async function migrate(pool: Pool, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await pool.query(`create table if not exists schema_migrations (
    name text primary key, applied_at timestamptz not null default now())`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied = new Set(
    (await pool.query<{ name: string }>('select name from schema_migrations')).rows.map((r) => r.name),
  );
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await readFile(`${dir}${file}`, 'utf8');
    await withTx(pool, async (tx) => {
      // Serialize concurrent migrators (two API replicas starting together).
      await tx.query('select pg_advisory_xact_lock(7231001)');
      const done = await tx.query('select 1 from schema_migrations where name = $1', [file]);
      if (done.rowCount) return;
      await tx.query(sql);
      await tx.query('insert into schema_migrations (name) values ($1)', [file]);
      ran.push(file);
    });
  }
  return ran;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const pool = createPool();
  migrate(pool)
    .then((ran) => {
      console.log(ran.length ? `applied: ${ran.join(', ')}` : 'up to date');
    })
    .finally(() => pool.end());
}
