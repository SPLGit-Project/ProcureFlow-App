import type { Item, SupplierProductMap } from '../types.ts';

/** Mirror the item join used by the database stock guard on every state refresh. */
export function enrichSupplierMappings(
  mappings: readonly SupplierProductMap[],
  items: readonly Pick<Item, 'id' | 'sku' | 'name'>[],
): SupplierProductMap[] {
  const byId = new Map(items.map(item => [item.id, item]));
  return mappings.map(mapping => {
    const item = byId.get(mapping.productId);
    return { ...mapping, internalSku: item?.sku, productName: item?.name };
  });
}
