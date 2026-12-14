import assert from 'node:assert/strict';
import test from 'node:test';
import { groupCatalogueItems } from '../utils/itemCatalogueSupplierGroups.ts';

const item = (id, supplier_id = null) => ({ id, supplier_id });
const link = (product_id, supplier_id) => ({ product_id, supplier_id });
const alpha = { id: 'alpha', name: 'Alpha Supplies' };
const beta = { id: 'beta', name: 'Beta Textiles' };
const suppliers = new Map([
  ['alpha', alpha],
  ['alpha-alias', alpha],
  ['beta', beta],
]);

test('groups verified primary and confirmed relationships once per canonical supplier in catalogue order', () => {
  const filtered = [item('first', alpha.id), item('second', beta.id), item('third')];
  const confirmedLinks = [
    link('first', 'alpha-alias'), link('first', beta.id), link('first', beta.id),
    link('second', 'alpha-alias'), link('third', alpha.id),
    link('filtered-out', beta.id), link(null, beta.id), link('third', null),
  ];
  const result = groupCatalogueItems([...filtered, filtered[0]], confirmedLinks, suppliers);

  assert.equal(result.uniqueItemCount, 3);
  assert.equal(result.hasOverlappingGroups, true);
  assert.deepEqual(result.groups.map(({ name, items }) => [name, items.map(({ id }) => id)]), [
    ['Alpha Supplies', ['first', 'second', 'third']],
    ['Beta Textiles', ['first', 'second']],
  ]);
  assert.deepEqual(result.groups[0].items, filtered);
});

test('keeps unassigned items distinct from supplier links whose details are unavailable', () => {
  const result = groupCatalogueItems(
    [item('unassigned'), item('unknown-primary', 'unknown'), item('known', beta.id), item('unknown-mapping')],
    [link('unknown-mapping', 'unknown-2')],
    suppliers,
  );

  assert.equal(result.uniqueItemCount, 4);
  assert.equal(result.hasOverlappingGroups, false);
  assert.deepEqual(result.groups.map(({ name, items }) => [name, items.map(({ id }) => id)]), [
    ['Beta Textiles', ['known']],
    ['Supplier details unavailable', ['unknown-primary', 'unknown-mapping']],
    ['No supplier assigned', ['unassigned']],
  ]);
});
