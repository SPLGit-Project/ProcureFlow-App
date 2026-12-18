import type { Supplier, SupplierStockSnapshot } from '../types.ts';
import { canonicalSupplierName } from './suppliers.ts';

const code = (value?: string) => value?.trim().toUpperCase() || '';

export function getSourceSupplierSku(snapshot: SupplierStockSnapshot) {
  return snapshot.sourceSupplierSku?.trim() || snapshot.supplierSku || '';
}

/** Resolve carton size on directly displayed report rows without a catalogue mapping. */
export function getSnapshotCartonSizes(
  snapshots: SupplierStockSnapshot[],
  suppliers: Pick<Supplier, 'id' | 'name'>[],
) {
  const supplierKeys = new Map(suppliers.map(supplier => [supplier.id, canonicalSupplierName(supplier.name)]));
  const cartonBySource = new Map<string, number | null>();
  const sourceById = new Map<string, string>();

  for (const snapshot of snapshots) {
    const supplier = supplierKeys.get(snapshot.supplierId) || snapshot.supplierId;
    const customerCode = supplier.includes('ncc')
      ? code(snapshot.customerStockCode || snapshot.customerStockCodeRaw || snapshot.customerStockCodeNorm)
      : '';
    const sku = code(getSourceSupplierSku(snapshot));
    const date = Date.parse(snapshot.snapshotDate);
    if (!sku || !Number.isFinite(date)) continue;

    const source = JSON.stringify([supplier, sku, customerCode, date]);
    const quantity = Number(snapshot.cartonQty);
    const previous = cartonBySource.get(source);
    const valid = Number.isInteger(quantity) && quantity > 0;
    cartonBySource.set(source, valid && (previous === undefined || previous === quantity) ? quantity : null);
    sourceById.set(snapshot.id, source);
  }

  return new Map([...sourceById].map(([id, source]) => [id, cartonBySource.get(source) ?? null]));
}
