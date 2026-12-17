import * as XLSX from 'xlsx';
import type { Supplier } from '../types.ts';
import { groupCatalogueItems, type CatalogueSupplierLink } from './itemCatalogueSupplierGroups.ts';

interface CatalogueExportItem {
  id: string;
  supplier_id: string | null;
  fields: Record<string, unknown>;
}

export function buildCatalogueWorkbook(
  items: readonly CatalogueExportItem[],
  columns: readonly string[],
  links: readonly CatalogueSupplierLink[],
  suppliersById: ReadonlyMap<string, Pick<Supplier, 'id' | 'name'>>,
) {
  const itemsById = new Map<string, CatalogueExportItem>();
  for (const item of items) {
    if (!itemsById.has(item.id)) itemsById.set(item.id, item);
  }
  const catalogueItems = [...itemsById.values()];
  const { groups } = groupCatalogueItems(catalogueItems, links, suppliersById);
  const supplierNamesByItem = new Map<string, string[]>();
  const supplierRows = groups.flatMap(({ name, items: groupItems }) =>
    groupItems.map(item => {
      const names = supplierNamesByItem.get(item.id) ?? [];
      names.push(name);
      supplierNamesByItem.set(item.id, names);
      return { ...item.fields, Supplier: name, 'Item ID': item.id };
    }),
  );
  const catalogueRows = catalogueItems.map(item => ({
    ...item.fields,
    Supplier: supplierNamesByItem.get(item.id)?.join('; ') ?? '',
  }));
  const header = [...columns, 'Supplier'];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook, XLSX.utils.json_to_sheet(catalogueRows, { header: [...header] }), 'Item Catalogue',
  );
  XLSX.utils.book_append_sheet(
    workbook, XLSX.utils.json_to_sheet(supplierRows, { header: [...header, 'Item ID'] }), 'By Supplier',
  );
  return workbook;
}
