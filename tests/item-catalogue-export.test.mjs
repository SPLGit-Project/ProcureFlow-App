import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { buildCatalogueWorkbook } from '../utils/itemCatalogueExport.ts';

const alpha = { id: 'alpha', name: 'Alpha Supplies' };
const beta = { id: 'beta', name: 'Beta Textiles' };
const suppliers = new Map([['alpha', alpha], ['alpha-alias', alpha], ['beta', beta]]);
const columns = ['SKU', 'Name', 'Status', 'Catalogue Unit Price'];

function readExport(items, links) {
  const offers = new Map([
    ['sheet:alpha', { cartonSize: 24, unitPrice: 3.2 }],
    ['sheet:beta', { cartonSize: 12, unitPrice: 4.6 }],
    ['pillow:beta', { cartonSize: 5, unitPrice: null }],
  ]);
  const workbook = buildCatalogueWorkbook(items, columns, links, suppliers, (itemId, supplierId) => offers.get(`${itemId}:${supplierId}`) ?? null);
  return XLSX.read(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
}

test('exports catalogue fields and one row per canonical item and supplier on a single sheet', () => {
  const items = [
    { id: 'sheet', supplier_id: 'alpha', fields: { SKU: 'SHEET1', Name: 'Sheet', Status: 'Active', 'Catalogue Unit Price': 9.8 } },
    { id: 'towel', supplier_id: null, fields: { SKU: 'TOWEL1', Name: 'Towel', Status: 'Archived', 'Catalogue Unit Price': 0 } },
    { id: 'mat', supplier_id: 'missing', fields: { SKU: 'MAT1', Name: 'Mat', Status: 'Active', 'Catalogue Unit Price': 2 } },
    { id: 'pillow', supplier_id: 'beta', fields: { SKU: 'PILLOW1', Name: 'Pillow', Status: 'Active', 'Catalogue Unit Price': 1.9 } },
  ];
  const links = ['alpha-alias', 'beta', 'beta'].map(supplier_id => ({ product_id: 'sheet', supplier_id }));
  links.push({ product_id: 'filtered-out', supplier_id: 'alpha' });
  const workbook = readExport([...items, items[0]], links);
  assert.deepEqual(workbook.SheetNames, ['Item Catalogue']);
  assert.equal(workbook.Sheets['Item Catalogue'].C1.v, 'Supplier');
  assert.equal(workbook.Sheets['Item Catalogue'].C2.v, 'Alpha Supplies');

  assert.deepEqual(
    XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue']),
    [
      { ...items[0].fields, Supplier: 'Alpha Supplies', 'Carton Size': 24, 'Unit Price': 3.2, 'Unit Price Source': 'Supplier stock report', 'Item ID': 'sheet' },
      { ...items[0].fields, Supplier: 'Beta Textiles', 'Carton Size': 12, 'Unit Price': 4.6, 'Unit Price Source': 'Supplier stock report', 'Item ID': 'sheet' },
      { ...items[3].fields, Supplier: 'Beta Textiles', 'Carton Size': 5, 'Item ID': 'pillow' },
      { ...items[2].fields, Supplier: 'Supplier details unavailable', 'Item ID': 'mat' },
      { ...items[1].fields, Supplier: 'No supplier assigned', 'Item ID': 'towel' },
    ],
  );
});

test('retains supplier, carton size and item ID headers when filters exclude all items', () => {
  const workbook = readExport([], []);
  assert.deepEqual(workbook.SheetNames, ['Item Catalogue']);
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue'], { header: 1 }), [
    ['SKU', 'Name', 'Supplier', 'Status', 'Catalogue Unit Price', 'Carton Size', 'Unit Price', 'Unit Price Source', 'Item ID'],
  ]);
});
