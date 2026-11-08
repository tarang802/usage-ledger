export interface QuotaKey {
  tenantId: string;
  meterId: bigint;
  periodId: bigint;
}

/** Thrown inside the ingest transaction so the ledger insert rolls back with it. */
export class QuotaExceeded extends Error {
  constructor() {
    super('quota exceeded');
    this.name = 'QuotaExceeded';
  }
}
