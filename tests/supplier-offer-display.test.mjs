import test from 'node:test';
import assert from 'node:assert/strict';
import { getKnownSupplierOfferPrice } from '../utils/supplierOfferPrice.ts';
const item = {id:'i', sku:'SKU', name:'Sheet'};
const suppliers = [{id:'a',name:'Alpha'},{id:'b',name:'Beta'}];
const mappings = [
  {id:'m1',productId:'i',supplierId:'a',supplierSku:'A',mappingStatus:'CONFIRMED'},
  {id:'m2',productId:'i',supplierId:'b',supplierSku:'B',mappingStatus:'CONFIRMED'},
];
const snap = (id,supplierId,supplierSku,sellPrice) => ({id,supplierId,supplierSku,sellPrice,productName:'Sheet',snapshotDate:'2026-12-18',availableQty:10});
test('mapped offers show their own report prices, including true zero', () => {
  const rows=[snap('a','a','A',3.2),snap('b','b','B',0)];
  assert.equal(getKnownSupplierOfferPrice(item,'a',suppliers,mappings,rows),3.2);
  assert.equal(getKnownSupplierOfferPrice(item,'b',suppliers,mappings,rows),0);
});
test('missing, unmapped and indistinguishable conflicting offers are unavailable', () => {
  assert.equal(getKnownSupplierOfferPrice(item,'a',suppliers,mappings,[snap('a','a','A',null)]),null);
  assert.equal(getKnownSupplierOfferPrice(item,'a',suppliers,[],[snap('a','a','A',3)]),null);
  assert.equal(getKnownSupplierOfferPrice(item,'a',suppliers,mappings,[snap('a','a','A',3),snap('b','a','A',4)]),null);
});
