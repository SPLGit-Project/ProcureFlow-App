import type { Supplier, SupplierProductMap, SupplierStockSnapshot } from '../types.ts';
import type { CatalogueSupplierLink } from './itemCatalogueSupplierGroups.ts';
import { resolveStockPool } from './stockOffers.ts';

interface CatalogueStockItem { id: string; sku: string; name: string }

export type CatalogueSupplierMapping = CatalogueSupplierLink & {
  id: string;
  supplier_sku: string;
  supplier_customer_stock_code?: string;
  match_priority: number;
  pack_conversion_factor: number;
  mapping_method: SupplierProductMap['mappingMethod'];
  confidence_score: number;
  updated_at: string;
  manual_override?: boolean;
};

export function catalogueStockPoolLookup<T extends CatalogueStockItem>(
  items: readonly T[], links: CatalogueSupplierMapping[], suppliers: Supplier[], snapshots: SupplierStockSnapshot[],
) {
  const itemsById = new Map(items.map(item => [item.id, item]));
  const mappings: SupplierProductMap[] = [];
  for (const link of links) {
    if (!link.product_id || !link.supplier_id || !link.supplier_sku) continue;
    const item = itemsById.get(link.product_id);
    mappings.push({
      id: link.id,
      productId: link.product_id,
      supplierId: link.supplier_id,
      supplierSku: link.supplier_sku,
      supplierCustomerStockCode: link.supplier_customer_stock_code,
      internalSku: item?.sku,
      productName: item?.name,
      matchPriority: link.match_priority,
      packConversionFactor: link.pack_conversion_factor,
      mappingStatus: 'CONFIRMED',
      mappingMethod: link.mapping_method,
      confidenceScore: link.confidence_score,
      updatedAt: link.updated_at,
      manualOverride: link.manual_override,
    });
  }
  return (itemId: string, supplierId: string) => {
    const item = itemsById.get(itemId);
    if (!item || !mappings.some(mapping => mapping.productId === itemId) || !snapshots.length) return null;
    return { item, mappings, pool: resolveStockPool(itemId, supplierId, suppliers, mappings, snapshots, item) };
  };
}
