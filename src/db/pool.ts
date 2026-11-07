import pg from 'pg';

// int8 columns come back as bigint. Quantities and money never pass through JS numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => BigInt(value));

export const DEFAULT_DATABASE_URL = 'postgres://ledger:ledger@localhost:5433/ledger';

export type Pool = pg.Pool;
export type Client = pg.PoolClient;
export type Queryable = Pick<pg.PoolClient, 'query'>;
export type Isolation = 'read committed' | 'serializable';

export function createPool(
  connectionString: string = process.env.DATABASE_URL ?? DEFAULT_DATABASE_URL,
  max = Number(process.env.PG_POOL_MAX ?? 20),
): pg.Pool {
  const pool = new pg.Pool({ connectionString, max });
  // An idle client whose backend died (restart, failpoint kill) must not crash the process.
  pool.on('error', () => {});
  return pool;
}

/**
 * Run fn inside one transaction. Any throw rolls back. A connection that broke mid-way
 * (backend terminated) is destroyed instead of being returned to the pool.
 */
export async function withTx<T>(
  pool: pg.Pool,
  fn: (tx: pg.PoolClient) => Promise<T>,
  isolation: Isolation = 'read committed',
): Promise<T> {
  const client = await pool.connect();
  let broken = false;
  const onError = () => {
    broken = true;
  };
  client.on('error', onError);
  try {
    await client.query(isolation === 'serializable' ? 'BEGIN ISOLATION LEVEL SERIALIZABLE' : 'BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.off('error', onError);
    client.release(broken ? true : undefined);
  }
}

export function pgCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}
