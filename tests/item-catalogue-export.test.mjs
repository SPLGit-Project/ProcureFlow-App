import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import { buildCatalogueWorkbook } from '../utils/itemCatalogueExport.ts';

const alpha = { id: 'alpha', name: 'Alpha Supplies' };
const beta = { id: 'beta', name: 'Beta Textiles' };
const suppliers = new Map([['alpha', alpha], ['alpha-alias', alpha], ['beta', beta]]);
const columns = ['SKU', 'Name', 'Status', 'Unit Price'];

function readExport(items, links) {
  const cartons = new Map([['sheet:alpha', 24], ['sheet:beta', 12]]);
  const workbook = buildCatalogueWorkbook(items, columns, links, suppliers, (itemId, supplierId) => cartons.get(`${itemId}:${supplierId}`) ?? null);
  return XLSX.read(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }), { type: 'buffer' });
}

test('exports catalogue fields and one row per canonical item and supplier on a single sheet', () => {
  const items = [
    { id: 'sheet', supplier_id: 'alpha', fields: { SKU: 'SHEET1', Name: 'Sheet', Status: 'Active', 'Unit Price': 9.8 } },
    { id: 'towel', supplier_id: null, fields: { SKU: 'TOWEL1', Name: 'Towel', Status: 'Archived', 'Unit Price': 0 } },
    { id: 'mat', supplier_id: 'missing', fields: { SKU: 'MAT1', Name: 'Mat', Status: 'Active', 'Unit Price': 2 } },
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
      { ...items[0].fields, Supplier: 'Alpha Supplies', 'Carton Size': 24, 'Item ID': 'sheet' },
      { ...items[0].fields, Supplier: 'Beta Textiles', 'Carton Size': 12, 'Item ID': 'sheet' },
      { ...items[2].fields, Supplier: 'Supplier details unavailable', 'Item ID': 'mat' },
      { ...items[1].fields, Supplier: 'No supplier assigned', 'Item ID': 'towel' },
    ],
  );
});

test('retains supplier, carton size and item ID headers when filters exclude all items', () => {
  const workbook = readExport([], []);
  assert.deepEqual(workbook.SheetNames, ['Item Catalogue']);
  assert.deepEqual(XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue'], { header: 1 }), [
    ['SKU', 'Name', 'Supplier', 'Status', 'Unit Price', 'Carton Size', 'Item ID'],
  ]);
});
