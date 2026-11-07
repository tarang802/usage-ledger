import { DEFAULT_DATABASE_URL } from '../src/db/pool.js';

export const TEST_DATABASE_NAME = process.env.TEST_DATABASE_NAME ?? 'ledger_test';

/** DATABASE_URL (or the compose default) pointed at the throwaway test database. */
export function testDatabaseUrl(): string {
  const url = new URL(process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL);
  url.pathname = `/${TEST_DATABASE_NAME}`;
  return url.toString();
}
