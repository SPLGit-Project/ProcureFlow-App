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
  const { groups } = groupCatalogueItems(items, links, suppliersById);
  const rows = groups.flatMap(({ name, items: groupItems }) =>
    groupItems.map(item => ({ ...item.fields, Supplier: name, 'Item ID': item.id })),
  );
  const header = [...columns.slice(0, 2), 'Supplier', ...columns.slice(2), 'Item ID'];
  const sheet = XLSX.utils.json_to_sheet(rows, { header, cellDates: true, dateNF: 'dd mmm yyyy' });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Item Catalogue');
  return workbook;
}
