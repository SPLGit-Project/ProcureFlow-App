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
  let matches = !mapping ? [] : exact.length ? exact : candidates.filter(s =>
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
  const sourceCode = (row: SupplierStockSnapshot) => code(row.sourceSupplierSku) || code(row.supplierSku);
  const poolSku = snapshot ? sourceCode(snapshot) : mappedSku;
  const poolCustomerCode = snapshot ? customerCode(snapshot) : '';
  const itemIds = new Set([itemId]);
  let unresolvedMembership = false;
  // A supplier SKU is not proof that two catalogue items share physical stock.
  // Resolve each other mapping through its customer identity and latest source
  // row; if the relationship cannot be established, do not offer this pool.
  if (snapshot && poolSku) {
    const related = mappings.filter(m => ids.has(m.supplierId) && m.mappingStatus === 'CONFIRMED' &&
      code(m.supplierSku) !== '' && code(m.supplierSku) === code(snapshot.supplierSku));
    for (const other of related) {
      if (other.productId === itemId) continue;
      const otherCustomer = code(other.supplierCustomerStockCode) || code(other.internalSku);
      if (poolCustomerCode && otherCustomer === poolCustomerCode) {
        itemIds.add(other.productId);
        continue;
      }
      if (isNcc) continue; // NCC pools already have an explicit customer identity.
      const evidence = otherCustomer ? snapshots.filter(row => ids.has(row.supplierId) &&
        code(row.supplierSku) === code(other.supplierSku) && customerCode(row) === otherCustomer) : [];
      const latest = Math.max(...evidence.map(row => Date.parse(row.snapshotDate)).filter(Number.isFinite));
      const sourceKeys = new Set(evidence.filter(row => Date.parse(row.snapshotDate) === latest)
        .map(sourceCode).filter(Boolean));
      if (sourceKeys.size !== 1 || sourceKeys.has(code(poolSku))) unresolvedMembership = true;
    }
    if (isNcc && poolCustomerCode) mappings.filter(m => ids.has(m.supplierId) && m.mappingStatus === 'CONFIRMED' &&
      [m.supplierCustomerStockCode, m.supplierSku, m.internalSku].some(c => code(c) === poolCustomerCode))
      .forEach(m => itemIds.add(m.productId));
  }
  const sourceRows = snapshot ? snapshots.filter(s => ids.has(s.supplierId) && sourceCode(s) === code(poolSku) &&
    Date.parse(s.snapshotDate) === Date.parse(snapshot.snapshotDate)) : [];
  // Different customer codes against one native/fallback SKU do not establish
  // whether the quantities describe one physical pool or separate stock.
  const unresolvedSource = !isNcc && sourceRows.some(row => customerCode(row) !== poolCustomerCode);
  const peers = sourceRows.filter(row => customerCode(row) === poolCustomerCode);
  const sameDateMatches = snapshot ? datedMatches.filter(s => Date.parse(s.snapshotDate) === Date.parse(snapshot.snapshotDate) && (!isNcc || s.stockType === snapshot.stockType)) : [];
  const ambiguousMapping = new Set(sameDateMatches.map(s => sourceCode(s))).size > 1;
  const hasConflict = missingIdentity || ambiguousCustomer || unresolvedMembership || unresolvedSource || ambiguousMapping || new Set(peers.map(s => Number(s.availableQty ?? s.stockOnHand ?? 0))).size > 1;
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
