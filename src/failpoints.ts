import type { Queryable } from './db/pool.js';

/**
 * Named crash points for tests. Production code calls failpoint(name) at the moments where
 * a crash would hurt most; it costs one Map lookup when nothing is armed.
 *
 * - throw: raise an error, so the surrounding transaction rolls back
 * - kill:  terminate this connection's backend, as if the process or network died mid-transaction
 *
 * Arm from tests with arm(), or at startup with FAILPOINTS="name=throw,other=kill".
 */
export type FailAction = 'throw' | 'kill';

interface Armed {
  action: FailAction;
  /** hits to let through before firing */
  skip: number;
  /** firings left */
  times: number;
}

const armed = new Map<string, Armed>();

export class FailpointError extends Error {
  constructor(readonly point: string) {
    super(`failpoint ${point}`);
    this.name = 'FailpointError';
  }
}

export function arm(name: string, options: { action?: FailAction; skip?: number; times?: number } = {}): void {
  armed.set(name, { action: options.action ?? 'throw', skip: options.skip ?? 0, times: options.times ?? 1 });
}

export function disarmAll(): void {
  armed.clear();
}

export async function failpoint(name: string, conn?: Queryable): Promise<void> {
  if (armed.size === 0) return;
  const fp = armed.get(name);
  if (!fp) return;
  if (fp.skip > 0) {
    fp.skip -= 1;
    return;
  }
  fp.times -= 1;
  if (fp.times <= 0) armed.delete(name);
  if (fp.action === 'kill' && conn) {
    try {
      await conn.query('select pg_terminate_backend(pg_backend_pid())');
    } catch {
      // expected: the connection is gone
    }
  }
  throw new FailpointError(name);
}

export function armFromEnv(spec: string | undefined = process.env.FAILPOINTS): void {
  for (const part of (spec ?? '').split(',').filter(Boolean)) {
    const [name, action] = part.split('=');
    if (name && (action === 'throw' || action === 'kill')) arm(name, { action, times: Number.MAX_SAFE_INTEGER });
  }
}
