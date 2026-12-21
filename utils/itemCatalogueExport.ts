import * as XLSX from 'xlsx';
import type { Supplier } from '../types.ts';
import { getCatalogueGroupSupplierId, groupCatalogueItems, type CatalogueSupplierLink } from './itemCatalogueSupplierGroups.ts';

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
  supplierOfferFor: (itemId: string, supplierId: string) => { cartonSize: number | null; unitPrice: number | null } | null,
) {
  const { groups } = groupCatalogueItems(items, links, suppliersById);
  const rows = groups.flatMap(({ id, name, items: groupItems }) => {
    const supplierId = getCatalogueGroupSupplierId(id);
    return groupItems.map(item => {
      const offer = supplierId ? supplierOfferFor(item.id, supplierId) : null;
      return {
        ...item.fields,
        Supplier: name,
        'Carton Size': offer?.cartonSize ?? undefined,
        'Unit Price': offer?.unitPrice ?? undefined,
        'Unit Price Source': offer?.unitPrice != null ? 'Supplier stock report' : undefined,
        'Item ID': item.id,
      };
    });
  });
  const header = [...columns.slice(0, 2), 'Supplier', ...columns.slice(2), 'Carton Size', 'Unit Price', 'Unit Price Source', 'Item ID'];
  const sheet = XLSX.utils.json_to_sheet(rows, { header, cellDates: true, dateNF: 'dd mmm yyyy' });
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Item Catalogue');
  return workbook;
}
