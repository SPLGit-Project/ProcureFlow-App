import type { Supplier } from '../types.ts';

interface CatalogueItem {
  id: string;
  supplier_id: string | null;
}

export interface CatalogueSupplierLink {
  product_id: string | null;
  supplier_id: string | null;
}

export interface CatalogueSupplierGroup<T> {
  id: string;
  name: string;
  items: T[];
}

const unassigned = { id: 'unassigned', name: 'No supplier assigned' };
const unavailable = { id: 'unavailable', name: 'Supplier details unavailable' };

export function getCatalogueGroupSupplierId(groupId: string) {
  return groupId.startsWith('supplier:') ? groupId.slice('supplier:'.length) : null;
}

export function groupCatalogueItems<T extends CatalogueItem>(
  items: readonly T[],
  confirmedLinks: readonly CatalogueSupplierLink[],
  suppliersById: ReadonlyMap<string, Pick<Supplier, 'id' | 'name'>>,
) {
  const linksByItem = new Map<string, Set<string>>();
  for (const { product_id: itemId, supplier_id: supplierId } of confirmedLinks) {
    if (!itemId || !supplierId) continue;
    const links = linksByItem.get(itemId) ?? new Set<string>();
    links.add(supplierId);
    linksByItem.set(itemId, links);
  }

  const groupsById = new Map<string, CatalogueSupplierGroup<T>>();
  const seenItemIds = new Set<string>();
  let hasOverlappingGroups = false;
  for (const item of items) {
    if (seenItemIds.has(item.id)) continue;
    seenItemIds.add(item.id);

    const linkedIds = linksByItem.get(item.id) ?? new Set<string>();
    if (item.supplier_id) linkedIds.add(item.supplier_id);
    const memberships = new Map<string, { id: string; name: string }>();
    for (const supplierId of linkedIds) {
      const supplier = suppliersById.get(supplierId);
      const group = supplier ? { id: `supplier:${supplier.id}`, name: supplier.name } : unavailable;
      memberships.set(group.id, group);
    }
    if (!memberships.size) memberships.set(unassigned.id, unassigned);
    if (memberships.size > 1) hasOverlappingGroups = true;

    for (const { id, name } of memberships.values()) {
      const existing = groupsById.get(id);
      if (existing) existing.items.push(item);
      else groupsById.set(id, { id, name, items: [item] });
    }
  }

  const groups = [...groupsById.values()].sort((a, b) => (
    Number(a.id === unassigned.id) - Number(b.id === unassigned.id) ||
    Number(a.id === unavailable.id) - Number(b.id === unavailable.id) ||
    a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  ));
  return { groups, uniqueItemCount: seenItemIds.size, hasOverlappingGroups };
}
