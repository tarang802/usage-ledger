import { createPool } from './db/pool.js';
import { migrate } from './db/migrate.js';
import { armFromEnv } from './failpoints.js';
import { configFromEnv, createLedger } from './ledger.js';
import { buildApp } from './server.js';

const pool = createPool();
if (process.env.MIGRATE_ON_START === '1') {
  const ran = await migrate(pool);
  if (ran.length) console.log(`migrations applied: ${ran.join(', ')}`);
}

armFromEnv();
const ledger = createLedger(pool, { config: configFromEnv() });
const app = buildApp(ledger, { logger: true });

const shutdown = async () => {
  await app.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

await app.listen({ port: Number(process.env.PORT ?? 3000), host: process.env.HOST ?? '0.0.0.0' });
