import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import { buildCatalogueWorkbook } from '../utils/itemCatalogueExport.ts';
import { dateForLastOrdered } from '../utils/catalogueLastOrdered.ts';

test('same item has the same typed receipt date across supplier rows and unknown stays text', () => {
  const items = [
    { id: 'item-a', supplier_id: 'a', fields: { Name: 'Item A', 'Last Ordered': dateForLastOrdered('2026-12-17') } },
    { id: 'item-b', supplier_id: null, fields: { Name: 'Item B', 'Last Ordered': 'No request history' } },
  ];
  const links = [
    { product_id: 'item-a', supplier_id: 'a' },
    { product_id: 'item-a', supplier_id: 'b' },
  ];
  const suppliers = new Map([['a', { id: 'a', name: 'Alpha' }], ['b', { id: 'b', name: 'Beta' }]]);
  const workbook = buildCatalogueWorkbook(items, ['Name', 'Last Ordered'], links, suppliers, () => null);
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx', cellDates: true });
  const sheet = XLSX.read(buffer, { type: 'buffer', cellDates: true }).Sheets['Item Catalogue'];
  const rows = XLSX.utils.sheet_to_json(sheet);
  const known = rows.filter(row => row.Name === 'Item A');
  assert.equal(known.length, 2);
  for (const row of known) assert.equal(row['Last Ordered'].toISOString().slice(0, 10), '2026-12-17');
  assert.equal(rows.find(row => row.Name === 'Item B')['Last Ordered'], 'No request history');
});
