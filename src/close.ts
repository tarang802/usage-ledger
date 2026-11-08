import { withTx, type Client } from './db/pool.js';
import { LedgerError } from './errors.js';
import { failpoint } from './failpoints.js';
import { computeInvoice, getInvoice, loadInvoiceInputs, type InvoiceView } from './invoice.js';
import type { Ledger } from './ledger.js';
import { formatScaled } from './money.js';
import { PERIOD_COLUMNS, type PeriodRow } from './periods.js';

/**
 * Close a period and issue its invoice.
 *
 * Takes FOR UPDATE on the period row. Every ingest holds FOR SHARE on the same row for its
 * whole transaction, so close waits for in-flight ingests to commit, and ingests that start
 * afterwards wait for close and then see the period closed (they become adjustments on the
 * next invoice). An event therefore lands either before the close, and is on this invoice,
 * or after it, and is an adjustment. It is never lost and never billed twice.
 */
export async function closePeriod(ledger: Ledger, periodId: bigint, tenantId?: string): Promise<InvoiceView> {
  const invoiceId = await withTx(ledger.pool, async (tx) => {
    const { rows } = await tx.query<PeriodRow>(`select ${PERIOD_COLUMNS} from billing_periods where id = $1 for update`, [periodId]);
    const period = rows[0];
    if (!period || (tenantId !== undefined && period.tenant_id !== tenantId)) {
      throw new LedgerError('unknown_period', `period ${periodId} not found`, 404);
    }
    if (period.status === 'closed') throw new LedgerError('period_closed', `period ${periodId} is already closed`, 409);
    if (period.end_at > ledger.now()) throw new LedgerError('period_not_ended', `period ${periodId} ends at ${period.end_at.toISOString()}`, 409);
    const earlier = await tx.query(
      "select 1 from billing_periods where tenant_id = $1 and start_at < $2 and status = 'open' limit 1",
      [period.tenant_id, period.start_at],
    );
    if (earlier.rowCount) throw new LedgerError('earlier_period_open', 'close earlier periods first', 409);

    return issueInvoice(tx, period, ledger.now());
  });
  return getInvoice(ledger, invoiceId);
}

async function issueInvoice(tx: Client, period: PeriodRow, now: Date): Promise<bigint> {
  const { usage, adjustments } = await loadInvoiceInputs(tx, period);
  const invoice = computeInvoice(period.id, usage, adjustments);
  const inserted = await tx.query<{ id: bigint }>(
    'insert into invoices (tenant_id, period_id, subtotal_micro, total_micro) values ($1, $2, $3, $4) returning id',
    [period.tenant_id, period.id, formatScaled(invoice.subtotalScaled), invoice.totalMicro],
  );
  const invoiceId = inserted.rows[0]!.id;
  for (const [i, l] of invoice.lines.entries()) {
    await tx.query(
      `insert into invoice_lines (invoice_id, line_no, kind, meter_id, origin_period_id, tier, quantity, unit_price_micro, price_unit_qty, amount_micro)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [invoiceId, i + 1, l.kind, l.meterId, l.originPeriodId, l.tier, l.quantity, l.unitPriceMicro, l.priceUnitQty, formatScaled(l.amountScaled)],
    );
  }
  await failpoint('close.after_invoice_insert', tx);
  await tx.query("update billing_periods set status = 'closed', closed_at = $2 where id = $1", [period.id, now]);
  return invoiceId;
}
