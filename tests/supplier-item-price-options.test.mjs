import assert from 'node:assert/strict';
import test from 'node:test';
import { getSupplierItemPriceOptions } from '../utils/itemPricing.ts';

const item = {
  supplierId: 'supplier-a',
  unitPrice: 4,
  specs: { priceOptions: [
    { id: 'base', label: 'Standard', price: 4, isDefault: true },
    { id: 'special', label: 'Special contract', price: 3.25, activeFlag: true },
    { id: 'expired', label: 'Expired', price: 1, activeFlag: false },
  ] },
};

test('supplier price is the default and explicit additional price remains selectable', () => {
  const options = getSupplierItemPriceOptions(item, new Set(['supplier-a', 'alias']), 5.50);
  assert.deepEqual(options.map(option => [option.id, option.price, option.isDefault]), [
    ['supplier-current', 5.50, true], ['special', 3.25, false],
  ]);
  assert.match(options[1].label, /Additional app price/);
  assert.equal(item.specs.priceOptions[1].label, 'Special contract');
});

test('item-level prices do not leak into a different supplier offer', () => {
  const options = getSupplierItemPriceOptions(item, new Set(['supplier-b']), 8);
  assert.deepEqual(options.map(option => [option.id, option.price]), [['supplier-current', 8]]);
});

test('missing extra options do not create an implicit master-price override', () => {
  const options = getSupplierItemPriceOptions({ ...item, specs: {} }, new Set(['supplier-a']), 6);
  assert.deepEqual(options.map(option => [option.id, option.price]), [['supplier-current', 6]]);
});
