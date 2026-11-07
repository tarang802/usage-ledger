import type { Pool } from './db/pool.js';

/**
 * How a quota reservation is made:
 * - atomic: conditional UPDATE ... WHERE used_qty + q <= limit_qty (the production path)
 * - naive: read, compare in application code, write back (kept to show the race)
 * - serializable: the naive code under SERIALIZABLE isolation, retried on conflicts
 */
export type QuotaMode = 'atomic' | 'naive' | 'serializable';

export interface LedgerConfig {
  /** Events dated further than this past now are rejected. */
  maxFutureSkewMs: number;
  /** Counter rows per quota and rollup created for new periods. 1 = no sharding. */
  quotaShards: number;
  quotaMode: QuotaMode;
  /** naive mode only: pause between the read and the write, to make the race easy to hit. */
  naiveRaceWindowMs: number;
  /** serializable mode only: attempts after the first before giving up. */
  serializableMaxRetries: number;
}

export interface Ledger {
  pool: Pool;
  config: LedgerConfig;
  now: () => Date;
  random: () => number;
}

export const DEFAULT_CONFIG: LedgerConfig = {
  maxFutureSkewMs: 5 * 60_000,
  quotaShards: 1,
  quotaMode: 'atomic',
  naiveRaceWindowMs: 0,
  serializableMaxRetries: 100,
};

export function createLedger(
  pool: Pool,
  options: { config?: Partial<LedgerConfig>; now?: () => Date; random?: () => number } = {},
): Ledger {
  const config = { ...DEFAULT_CONFIG, ...options.config };
  if (!Number.isInteger(config.quotaShards) || config.quotaShards < 1 || config.quotaShards > 256) {
    throw new RangeError('quotaShards must be an integer from 1 to 256');
  }
  return { pool, config, now: options.now ?? (() => new Date()), random: options.random ?? Math.random };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<LedgerConfig> {
  const config: Partial<LedgerConfig> = {};
  if (env.MAX_FUTURE_SKEW_MS) config.maxFutureSkewMs = Number(env.MAX_FUTURE_SKEW_MS);
  if (env.QUOTA_SHARDS) config.quotaShards = Number(env.QUOTA_SHARDS);
  if (env.QUOTA_MODE) {
    if (!['atomic', 'naive', 'serializable'].includes(env.QUOTA_MODE)) throw new Error(`unknown QUOTA_MODE ${env.QUOTA_MODE}`);
    config.quotaMode = env.QUOTA_MODE as QuotaMode;
  }
  return config;
}
