import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { buildCatalogueWorkbook } from '../utils/itemCatalogueExport.ts';

const alpha = { id: 'alpha', name: 'Alpha Supplies' };
const beta = { id: 'beta', name: 'Beta Textiles' };
const suppliers = new Map([['alpha', alpha], ['alpha-alias', alpha], ['beta', beta]]);
const columns = ['SKU', 'Status', 'Unit Price'];

function readExport(items, links) {
  const workbook = buildCatalogueWorkbook(items, columns, links, suppliers);
  return XLSX.read(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
}

test('exports unique catalogue items and individually pivotable canonical supplier rows', () => {
  const items = [
    { id: 'sheet', supplier_id: 'alpha', fields: { SKU: 'SHEET1', Status: 'Active', 'Unit Price': 9.8 } },
    { id: 'towel', supplier_id: null, fields: { SKU: 'TOWEL1', Status: 'Archived', 'Unit Price': 0 } },
    { id: 'mat', supplier_id: 'missing', fields: { SKU: 'MAT1', Status: 'Active', 'Unit Price': 2 } },
  ];
  const links = ['alpha-alias', 'beta', 'beta'].map(supplier_id => ({ product_id: 'sheet', supplier_id }));
  links.push({ product_id: 'filtered-out', supplier_id: 'alpha' });
  const workbook = readExport([...items, items[0]], links);
  assert.deepEqual(workbook.SheetNames, ['Item Catalogue', 'By Supplier']);

  assert.deepEqual(
    XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue']),
    [
      { ...items[0].fields, Supplier: 'Alpha Supplies; Beta Textiles' },
      { ...items[1].fields, Supplier: 'No supplier assigned' },
      { ...items[2].fields, Supplier: 'Supplier details unavailable' },
    ],
  );
  assert.deepEqual(
    XLSX.utils.sheet_to_json(workbook.Sheets['By Supplier']),
    [
      { ...items[0].fields, Supplier: 'Alpha Supplies', 'Item ID': 'sheet' },
      { ...items[0].fields, Supplier: 'Beta Textiles', 'Item ID': 'sheet' },
      { ...items[2].fields, Supplier: 'Supplier details unavailable', 'Item ID': 'mat' },
      { ...items[1].fields, Supplier: 'No supplier assigned', 'Item ID': 'towel' },
    ],
  );
});

test('retains the supplier header on both sheets when filters exclude all items', () => {
  const workbook = readExport([], []);
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue'], { header: 1 }), [[...columns, 'Supplier']]);
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['By Supplier'], { header: 1 }), [[...columns, 'Supplier', 'Item ID']]);
});
