import pg from 'pg';
import { createPool, DEFAULT_DATABASE_URL } from '../src/db/pool.js';
import { migrate } from '../src/db/migrate.js';
import { TEST_DATABASE_NAME, testDatabaseUrl } from './db-url.js';

/**
 * Recreate the test database from scratch. The ledger is append-only (rows cannot be
 * deleted), so a fresh database per run is the only clean slate.
 */
export default async function setup(): Promise<void> {
  const admin = new pg.Client({ connectionString: process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL });
  await admin.connect();
  await admin.query(`drop database if exists ${TEST_DATABASE_NAME} with (force)`);
  await admin.query(`create database ${TEST_DATABASE_NAME}`);
  await admin.end();

  const pool = createPool(testDatabaseUrl(), 2);
  await migrate(pool);
  await pool.end();
}
