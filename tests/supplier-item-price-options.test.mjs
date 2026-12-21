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
    ['supplier-current', 5.50, true], ['base', 4, false], ['special', 3.25, false],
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

test('unassigned item-level options remain visible with their supplier scope stated', () => {
  const options = getSupplierItemPriceOptions({ ...item, supplierId: '' }, new Set(['supplier-b']), 8);
  assert.deepEqual(options.map(option => [option.id, option.price]), [['supplier-current', 8], ['base', 4], ['special', 3.25]]);
  assert.match(options[1].label, /supplier unspecified/);
});

test('stored prices without an explicit default stay available', () => {
  const options = getSupplierItemPriceOptions({
    ...item, supplierId: '', specs: { priceOptions: [{ id: 'extra', label: 'Contract', price: 9 }] },
  }, new Set(['supplier-b']), 8);
  assert.deepEqual(options.map(option => [option.id, option.price]), [['supplier-current', 8], ['extra', 9]]);
  assert.match(options[1].label, /supplier unspecified/);
});

test('an explicitly named app default remains selectable after a supplier price change', () => {
  const options = getSupplierItemPriceOptions({
    ...item, unitPrice: 12.5,
    specs: { priceOptions: [{ id: 'contract', label: 'Contract VIP', price: 4, isDefault: true }] },
  }, new Set(['supplier-a']), 12.5, true);
  assert.deepEqual(options.map(option => [option.id, option.price, option.isDefault]), [
    ['supplier-current', 12.5, true], ['contract', 4, false],
  ]);
  assert.match(options[1].label, /Additional app price: Contract VIP/);
});

test('a legacy Standard of unknown provenance is held for review after a master price update', () => {
  const options = getSupplierItemPriceOptions({
    ...item, unitPrice: 20,
    specs: { priceOptions: [
      { id: 'standard', label: 'Standard', price: 10, isDefault: true },
      { id: 'price-123', label: 'Contract', price: 8 },
    ] },
  }, new Set(['supplier-a']), 20, true);
  assert.deepEqual(options.map(({id, price}) => [id, price]), [
    ['supplier-current', 20], ['standard', 10], ['price-123', 8],
  ]);
  assert.equal(options[1].provenance, 'legacy_unverified');
  assert.match(options[1].label, /Legacy price needs review/);
});

test('an explicitly renamed generated default remains a selectable app option', () => {
  const options = getSupplierItemPriceOptions({
    ...item, unitPrice: 20,
    specs: { priceOptions: [{ id: 'standard', label: 'VIP rate', price: 10, isDefault: true }] },
  }, new Set(['supplier-a']), 20, true);
  assert.deepEqual(options.map(({id, price}) => [id, price]), [
    ['supplier-current', 20], ['standard', 10],
  ]);
});

test('a marked generated default stays hidden even if the supplier price changes', () => {
  const options = getSupplierItemPriceOptions({
    ...item, unitPrice: 20,
    specs: { priceOptions: [{ id: 'standard', label: 'Standard', price: 10, isDefault: true, provenance: 'generated' }] },
  }, new Set(['supplier-a']), 20, true);
  assert.deepEqual(options.map(({id}) => id), ['supplier-current']);
});

test('a marked explicit Standard is selectable after the supplier price changes', () => {
  const options = getSupplierItemPriceOptions({
    ...item, unitPrice: 20,
    specs: { priceOptions: [{ id: 'standard', label: 'Standard', price: 10, isDefault: true, provenance: 'explicit' }] },
  }, new Set(['supplier-a']), 20, true);
  assert.deepEqual(options.map(({id}) => id), ['supplier-current', 'standard']);
  assert.match(options[1].label, /Additional app price/);
});
