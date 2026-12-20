import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAllSupplierMappings } from '../utils/supplierMappingPagination.ts';
import { getMappedSkuCartonSizes } from '../utils/supplierCartons.ts';

test('mapping reads all pages with stable, nonoverlapping bounds and rejects partial errors', async () => {
  const all = Array.from({ length: 2505 }, (_, id) => ({ id }));
  const calls = [];
  const rows = await readAllSupplierMappings(async (from, to) => { calls.push([from, to]); return { data: all.slice(from, to + 1), error: null }; });
  assert.deepEqual(rows, all);
  assert.deepEqual(calls, [[0,999], [1000,1999], [2000,2999]]);
  await assert.rejects(readAllSupplierMappings(async (from) => from ? { data: null, error: new Error('page failed') } : { data: all.slice(0, 1000), error: null }), /page failed/);
  await assert.rejects(readAllSupplierMappings(async () => ({ data: null, error: null })), /no data/);
});

test('mapping carton is same supplier and SKU, latest, with missing or conflicting cartons unknown', () => {
 const suppliers = [{ id:'a', name:'Alpha' }, {id:'b', name:'Beta'}];
 const row = (id, supplierId, supplierSku, snapshotDate, cartonQty, customerStockCode='') => ({ id, supplierId, supplierSku, snapshotDate, cartonQty, customerStockCode });
 const snapshots = [row('1','a','sku','2026-12-01',4), row('2','a','sku','2026-12-02',10), row('3','b','sku','2026-12-02',24), row('4','a','missing','2026-12-02',null), row('5','a','conflict','2026-12-02',5), row('6','a','conflict','2026-12-02',8), row('7','a','mixed','2026-12-02',12,'A'), row('8','a','mixed','2026-12-02',12,'B')];
 const carton = getMappedSkuCartonSizes(snapshots, suppliers);
 assert.equal(carton('a',' SKU '),10); assert.equal(carton('b','sku'),24);
 assert.equal(carton('a','missing'),null); assert.equal(carton('a','conflict'),null);
 assert.equal(carton('a','mixed'),null); assert.equal(carton('b','other'),null);
});
