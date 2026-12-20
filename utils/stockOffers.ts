import type { Item, SupplierProductMap, SupplierStockSnapshot } from '../types.ts';
import { canonicalSupplierName } from './suppliers.ts';

const code = (value?: string) => (value || '').trim().toUpperCase();

/** Resolve an actual supplier stock pool, preferring the confirmed supplier SKU. */
export function resolveStockPool(itemId: string, supplierId: string,
  suppliers: Array<{ id: string; name: string }>, mappings: SupplierProductMap[], snapshots: SupplierStockSnapshot[], item?: Pick<Item, 'name' | 'sku'>) {
  const supplier = suppliers.find(s => s.id === supplierId);
  const canonical = supplier ? canonicalSupplierName(supplier.name) : supplierId;
  const ids = new Set(suppliers.filter(s => canonicalSupplierName(s.name) === canonical).map(s => s.id));
  ids.add(supplierId);
  const maps = mappings.filter(m => m.productId === itemId && ids.has(m.supplierId) && m.mappingStatus === 'CONFIRMED')
    .sort((a, b) => Number(b.manualOverride) - Number(a.manualOverride) || (b.matchPriority || 0) - (a.matchPriority || 0) || (a.id || '').localeCompare(b.id));
  const mapping = maps[0];
  const candidates = snapshots.filter(s => ids.has(s.supplierId));
  const mappedSku = code(mapping?.supplierSku);
  const exact = mappedSku ? candidates.filter(s => code(s.supplierSku) === mappedSku) : [];
  const targets = new Set([mapping?.supplierSku, mapping?.supplierCustomerStockCode, mapping?.internalSku, item?.sku].map(code).filter(Boolean));
  let matches = exact.length ? exact : candidates.filter(s =>
    [s.supplierSku, s.customerStockCode, s.customerStockCodeRaw, s.customerStockCodeNorm].some(c => {
      const candidateCode = code(c);
      return candidateCode !== '' && targets.has(candidateCode);
    }));
  const isNcc = canonical.includes('ncc');
  // Establish the customer identity before applying freshness. A product name
  // is descriptive and may change in a later supplier report.
  const requiredCustomer = code(mapping?.supplierCustomerStockCode);
  const customerTargets = new Set([requiredCustomer || item?.sku].filter(Boolean).map(code));
  const customerCode = (row: SupplierStockSnapshot) => code(row.customerStockCode || row.customerStockCodeRaw || row.customerStockCodeNorm);
  const customerMatches = matches.filter(row => customerTargets.has(customerCode(row)) && !!customerCode(row));
  const unqualified = matches;
  if (customerMatches.length) matches = customerMatches;
  const latestQualified = Math.max(...matches.map(row => Date.parse(row.snapshotDate)).filter(Number.isFinite));
  // A newer or simultaneous row without customer identity cannot safely be
  // discarded when we already know there are customer-specific rows.
  const missingIdentity = (!!requiredCustomer && customerMatches.length === 0) ||
    (customerMatches.length > 0 && unqualified.some(row =>
      !customerCode(row) && Date.parse(row.snapshotDate) >= latestQualified));
  matches = matches.filter(row => Date.parse(row.snapshotDate) === latestQualified);
  const datedMatches = matches;
  const distinctCustomers = new Set(matches.map(customerCode).filter(Boolean));
  const ambiguousCustomer = !customerMatches.length && distinctCustomers.size > 1;
  // Name is only a tie-breaker among same-date rows for a resolved identity.
  const itemMatches = item ? matches.filter(row => code(row.productName) === code(item.name)) : [];
  if (itemMatches.length && !ambiguousCustomer) matches = itemMatches;
  const snapshot = matches.sort((a, b) => Date.parse(b.snapshotDate) - Date.parse(a.snapshotDate) ||
    (isNcc ? Number(b.stockType === 'CUSTOM') - Number(a.stockType === 'CUSTOM') : 0) || (a.id || '').localeCompare(b.id))[0];
  const conflictingIdentity = !!snapshot && !!item?.name && code(snapshot.productName) !== code(item.name) &&
    unqualified.some(row => Date.parse(row.snapshotDate) === Date.parse(snapshot.snapshotDate) &&
      code(row.productName) === code(item.name) && !!customerCode(row) && customerCode(row) !== customerCode(snapshot));
  const poolSku = snapshot?.sourceSupplierSku || snapshot?.supplierSku || mapping?.supplierSku;
  const poolCustomerCode = code(snapshot?.customerStockCode || snapshot?.customerStockCodeRaw || snapshot?.customerStockCodeNorm);
  const itemIds = new Set([itemId]);
  if (poolSku) mappings.filter(m => ids.has(m.supplierId) && m.mappingStatus === 'CONFIRMED' && (isNcc
    ? !!poolCustomerCode && [m.supplierCustomerStockCode, m.supplierSku, m.internalSku].some(c => code(c) === poolCustomerCode)
    : code(m.supplierSku) === code(snapshot?.supplierSku || poolSku)))
    .forEach(m => itemIds.add(m.productId));
  const peers = snapshot ? snapshots.filter(s => ids.has(s.supplierId) && code(s.sourceSupplierSku || s.supplierSku) === code(poolSku) &&
    Date.parse(s.snapshotDate) === Date.parse(snapshot.snapshotDate) && (!isNcc || code(s.customerStockCode || s.customerStockCodeRaw || s.customerStockCodeNorm) === poolCustomerCode)) : [];
  const sameDateMatches = snapshot ? datedMatches.filter(s => Date.parse(s.snapshotDate) === Date.parse(snapshot.snapshotDate) && (!isNcc || s.stockType === snapshot.stockType)) : [];
  const ambiguousMapping = new Set(sameDateMatches.map(s => code(s.sourceSupplierSku || s.supplierSku))).size > 1;
  const hasConflict = missingIdentity || ambiguousCustomer || conflictingIdentity || ambiguousMapping || new Set(peers.map(s => Number(s.availableQty ?? s.stockOnHand ?? 0))).size > 1;
  const hasPriceConflict = new Set(sameDateMatches.map(s => {
    const price = s.sellPrice ?? s.unitPrice;
    return price == null ? 'missing' : String(Number(price));
  })).size > 1;
  const cartonRows = peers.length ? peers : snapshot ? [snapshot] : [];
  const cartonValues = cartonRows.map(row => Number(row.cartonQty));
  const distinctCartons = new Set(cartonValues);
  const cartonQty = !hasConflict && cartonValues.length > 0 &&
    cartonValues.every(value => Number.isFinite(value) && value > 0) && distinctCartons.size === 1
    ? cartonValues[0]
    : null;
  return { mapping, snapshot, supplierIds: ids, itemIds, canonical, cartonQty,
    hasConflict, hasPriceConflict, priceVaries: new Set(peers.map(s => Number(s.sellPrice ?? s.unitPrice ?? 0))).size > 1,
    key: `${canonical}:${code(poolSku) || itemId}${isNcc && poolCustomerCode ? ':' + poolCustomerCode : ''}` };
}

/** Never borrow another supplier's catalogue price for an offer. */
export function getSupplierOfferPrice(item: Item, supplierId: string,
  suppliers: Array<{ id: string; name: string }>, mappings: SupplierProductMap[], snapshots: SupplierStockSnapshot[]): number {
  const pool = resolveStockPool(item.id, supplierId, suppliers, mappings, snapshots, item);
  if (pool.hasConflict || pool.hasPriceConflict) return 0;
  const supplierPrice = Number(pool.snapshot?.sellPrice ?? pool.snapshot?.unitPrice ?? 0);
  return Number.isFinite(supplierPrice) && supplierPrice > 0 ? supplierPrice : 0;
}
