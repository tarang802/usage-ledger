import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createAdjustment } from './adjustments.js';
import { closePeriod } from './close.js';
import { getInvoice } from './invoice.js';
import { createMeter, createPlan, createTenant, type PlanPriceInput } from './catalog.js';
import { LedgerError } from './errors.js';
import { ingestBatch, MAX_BATCH } from './ingest.js';
import type { Ledger } from './ledger.js';
import { parseInteger } from './money.js';
import { parseTiers, PriceError } from './rating.js';
import { reconcile } from './reconcile.js';
import { getUsageSummary } from './summary.js';

/** JSON with bigints written as decimal strings, so no client ever sees a rounded integer. */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
}

export function buildApp(ledger: Ledger, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 4 * 1024 * 1024 });
  app.setReplySerializer((payload) => toJson(payload));

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof LedgerError) return reply.status(err.status).send({ error: err.code, message: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.status(status).send({ error: 'bad_request', message: (err as Error).message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'internal error' });
  });

  app.get('/health', async () => ({ ok: true }));

  app.post('/v1/usage', async (req) => {
    const tenantId = tenantOf(req);
    const body = req.body as { events?: unknown } | null;
    if (!body || !Array.isArray(body.events)) throw new LedgerError('invalid_body', 'body must be {"events": [...]}');
    if (body.events.length === 0 || body.events.length > MAX_BATCH) {
      throw new LedgerError('invalid_batch', `a batch holds 1 to ${MAX_BATCH} events`);
    }
    return { results: await ingestBatch(ledger, tenantId, body.events) };
  });

  app.get('/v1/usage/summary', async (req) => {
    const q = req.query as { period_id?: string };
    return getUsageSummary(ledger, tenantOf(req), q.period_id === undefined ? undefined : idParam(q.period_id, 'period_id'));
  });

  app.post('/v1/periods/:id/close', async (req) => {
    const { id } = req.params as { id: string };
    return closePeriod(ledger, idParam(id, 'id'), tenantOf(req));
  });

  app.get('/v1/invoices/:id', async (req) => {
    const { id } = req.params as { id: string };
    return getInvoice(ledger, idParam(id, 'id'), tenantOf(req));
  });

  app.post('/admin/adjustments', async (req, reply) => {
    const b = objectBody(req);
    const delta = parseInteger(b.quantity_delta);
    if (typeof b.tenant_id !== 'string' || typeof b.meter !== 'string' || typeof b.reason !== 'string' || delta === null || b.period_id === undefined) {
      throw new LedgerError('invalid_body', 'tenant_id, period_id, meter, quantity_delta (integer) and reason are required');
    }
    const periodId = idParam(String(b.period_id), 'period_id');
    return reply.status(201).send(await createAdjustment(ledger, { tenantId: b.tenant_id, periodId, meter: b.meter, quantityDelta: delta, reason: b.reason }));
  });

  app.post('/admin/reconcile', async (req) => {
    const b = (req.body ?? {}) as { rebuild?: unknown; tenant_id?: unknown };
    return reconcile(ledger, { rebuild: b.rebuild === true, tenantId: typeof b.tenant_id === 'string' ? b.tenant_id : undefined });
  });

  app.post('/admin/meters', async (req, reply) => {
    const b = objectBody(req);
    if (typeof b.key !== 'string' || typeof b.unit !== 'string') throw new LedgerError('invalid_body', 'key and unit are required');
    return reply.status(201).send(await createMeter(ledger, { key: b.key, unit: b.unit }));
  });

  app.post('/admin/plans', async (req, reply) => {
    const b = objectBody(req);
    if (typeof b.name !== 'string' || !Array.isArray(b.prices)) throw new LedgerError('invalid_body', 'name and prices are required');
    const prices = b.prices.map(parsePlanPrice);
    return reply.status(201).send(await createPlan(ledger, { name: b.name, prices }));
  });

  app.post('/admin/tenants', async (req, reply) => {
    const b = objectBody(req);
    const anchor = typeof b.period_anchor === 'string' ? new Date(b.period_anchor) : null;
    if (typeof b.id !== 'string' || typeof b.plan !== 'string' || !anchor || Number.isNaN(anchor.getTime())) {
      throw new LedgerError('invalid_body', 'id, plan and period_anchor (ISO timestamp) are required');
    }
    const name = typeof b.name === 'string' ? b.name : b.id;
    return reply.status(201).send(await createTenant(ledger, { id: b.id, name, plan: b.plan, periodAnchor: anchor }));
  });

  return app;
}

/** Stand-in for authentication (out of scope): the caller names its tenant. */
function tenantOf(req: FastifyRequest): string {
  const id = req.headers['x-tenant-id'];
  if (typeof id !== 'string' || id.length === 0) throw new LedgerError('missing_tenant', 'X-Tenant-Id header is required', 401);
  return id;
}

export function idParam(value: string, name: string): bigint {
  if (!/^\d{1,18}$/.test(value)) throw new LedgerError('invalid_id', `${name} must be a positive integer`);
  return BigInt(value);
}

function objectBody(req: FastifyRequest): Record<string, unknown> {
  const b = req.body;
  if (typeof b !== 'object' || b === null || Array.isArray(b)) throw new LedgerError('invalid_body', 'body must be a JSON object');
  return b as Record<string, unknown>;
}

function parsePlanPrice(raw: unknown): PlanPriceInput {
  if (typeof raw !== 'object' || raw === null) throw new LedgerError('invalid_price', 'each price must be an object');
  const p = raw as Record<string, unknown>;
  if (typeof p.meter !== 'string') throw new LedgerError('invalid_price', 'price.meter is required');
  const includedQty = p.included_qty === undefined ? 0n : parseInteger(p.included_qty);
  const quotaQty = p.quota_qty === undefined || p.quota_qty === null ? null : parseInteger(p.quota_qty);
  const priceUnitQty = p.price_unit_qty === undefined ? 1n : parseInteger(p.price_unit_qty);
  if (includedQty === null || priceUnitQty === null || (p.quota_qty != null && quotaQty === null)) {
    throw new LedgerError('invalid_price', `${p.meter}: included_qty, quota_qty and price_unit_qty must be integers`);
  }
  try {
    return { meter: p.meter, includedQty, quotaQty, priceUnitQty, tiers: parseTiers(p.tiers) };
  } catch (err) {
    if (err instanceof PriceError) throw new LedgerError('invalid_price', `${p.meter}: ${err.message}`);
    throw err;
  }
}
