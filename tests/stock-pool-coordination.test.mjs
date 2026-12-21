import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { resolveStockPool, getSupplierOfferPrice } from '../utils/stockOffers.ts';
import { calculateItemRunningStock } from '../utils/reservationUtils.ts';

const u = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const base = await readFile(new URL('../supabase/migrations/20261006033300_supplier_stock_accuracy.sql', import.meta.url), 'utf8');
const candidate = await readFile(new URL('../supabase/migrations/20261219000000_stock_pool_identity_freshness.sql', import.meta.url), 'utf8');
const compat = await readFile(new URL('../supabase/migrations/20261006034116_stock_schema_compatibility.sql', import.meta.url), 'utf8');
const capacity = compat.slice(compat.indexOf('CREATE OR REPLACE FUNCTION private.assert_reservation_capacity'), compat.indexOf('CREATE OR REPLACE FUNCTION private.get_supplier_stock_allocations'));
const definitions = base.slice(base.indexOf('CREATE OR REPLACE FUNCTION private.stock_supplier_key'), base.indexOf('CREATE OR REPLACE FUNCTION private.assert_reservation_capacity'));
const item = { id: u(1), sku: 'BR7', name: 'Bath robe' };
const suppliers = [{ id:u(2), name:'Simba Accommodation' }, {id:u(3), name:'Simba Accommodation Pty Ltd'}];
const mappings = [
  { id:u(4), productId:item.id, supplierId:u(2), supplierSku:'POOL', mappingStatus:'CONFIRMED', packConversionFactor:2 },
  { id:u(5), productId:u(6), supplierId:u(3), supplierSku:'POOL', internalSku:'BR7', mappingStatus:'CONFIRMED', packConversionFactor:2 },
];
const row = (id, date, name, customer, qty, price, supplierId=u(2), type=null) => ({ id:u(id), supplierId, supplierSku:'POOL', sourceSupplierSku:'NATIVE', productName:name, customerStockCode:customer, customerStockCodeRaw:customer, snapshotDate:date, availableQty:qty, stockOnHand:qty, sellPrice:price, cartonQty:12, stockType:type });
const fixtures = [
  { name:'newer renamed row wins within the same customer identity', rows:[row(10,'2026-12-01T00:00:00Z','Bath robe','BR7',547,20),row(11,'2026-12-14T00:00:00Z','Bath robe revised','BR7',10000,2.55,u(3))], id:u(11), qty:20000, price:2.55 },
  { name:'different customer codes on one source cannot establish shared or separate pools', rows:[row(12,'2026-12-14T00:00:00Z','Bath robe','BR7',100,2.55),row(13,'2026-12-14T00:00:00Z','Bath robe','OTHER',100,20)], conflict:true },
  { name:'conflicting code and name cannot silently select an offer', rows:[row(14,'2026-12-14T00:00:00Z','Bath robe','OTHER',100,20),row(15,'2026-12-14T00:00:00Z','Other','BR7',100,2.55)], conflict:true },
  { name:'newer missing customer identity fails closed', rows:[row(16,'2026-12-01T00:00:00Z','Bath robe','BR7',100,20),row(17,'2026-12-14T00:00:00Z','Bath robe revised',null,100,2.55)], conflict:true },
  { name:'different customers without matching identity fail closed', rows:[row(18,'2026-12-14T00:00:00Z','Bath robe','OTHER',100,20),row(19,'2026-12-14T00:00:00Z','Bath robe','THIRD',100,2.55)], conflict:true },
  { name:'same customer, same date with different physical source is unverified', rows:[row(20,'2026-12-14T00:00:00Z','Bath robe','BR7',100,20),{...row(21,'2026-12-14T00:00:00Z','Other name','BR7',100,20),sourceSupplierSku:'DIFFERENT'}], conflict:true },
  { name:'same customer and date with divergent prices holds price', rows:[row(22,'2026-12-14T00:00:00Z','Bath robe','BR7',100,20),row(23,'2026-12-14T00:00:00Z','Other name','BR7',100,2.55)], id:u(22), qty:200, price:0, priceConflict:true },
];

test('same supplier fixtures agree between client and actual SQL migration', async () => {
  const db = new PGlite();
  try {
    await db.exec(`CREATE ROLE anon; CREATE ROLE authenticated; CREATE SCHEMA private;
      CREATE TABLE public.suppliers(id uuid PRIMARY KEY,name text);
      CREATE TABLE public.items(id uuid PRIMARY KEY,sku text,name text);
      CREATE TABLE public.supplier_product_map(id uuid PRIMARY KEY,product_id uuid,supplier_id uuid,supplier_sku text,supplier_customer_stock_code text,mapping_status text,manual_override boolean,match_priority int,pack_conversion_factor numeric);
      CREATE TABLE public.stock_snapshots(id uuid PRIMARY KEY,supplier_id uuid,supplier_sku text,source_supplier_sku text,product_name text,customer_stock_code_raw text,customer_stock_code_norm text,snapshot_date timestamptz,available_qty numeric,stock_on_hand numeric,stock_type text);
      CREATE TABLE public.po_requests(id uuid PRIMARY KEY,status text,supplier_id uuid,concur_po_number text,concur_request_number text,reservation_expires_at timestamptz,approved_at timestamptz,request_date timestamptz,concur_linked_at timestamptz);
      CREATE TABLE public.po_lines(id uuid PRIMARY KEY,po_request_id uuid,item_id uuid,sku text,quantity_ordered numeric,quantity_received numeric,is_force_closed boolean,concur_po_number text);`);
    await db.exec(definitions);
    await db.exec('REVOKE ALL ON FUNCTION private.stock_pool(uuid,uuid) FROM PUBLIC,anon;');
    const grantsBefore = (await db.query("SELECT proacl::text AS acl FROM pg_proc WHERE oid='private.stock_pool(uuid,uuid)'::regprocedure")).rows[0].acl;
    await db.exec(candidate);
    await db.exec(capacity);
    assert.equal((await db.query("SELECT proacl::text AS acl FROM pg_proc WHERE oid='private.stock_pool(uuid,uuid)'::regprocedure")).rows[0].acl, grantsBefore);
    await db.query('INSERT INTO suppliers VALUES ($1,$2),($3,$4)', [u(2),suppliers[0].name,u(3),suppliers[1].name]);
    await db.query('INSERT INTO items VALUES ($1,$2,$3),($4,$5,$6)', [item.id,item.sku,item.name,u(6),'BR7','Different catalogue name']);
    for (const m of mappings) await db.query('INSERT INTO supplier_product_map VALUES ($1,$2,$3,$4,NULL,$5,false,1,$6)', [m.id,m.productId,m.supplierId,m.supplierSku,m.mappingStatus,m.packConversionFactor]);
    for (const fixture of fixtures) for (const rows of [fixture.rows, [...fixture.rows].reverse()]) {
      await db.exec('DELETE FROM stock_snapshots');
      for (const s of rows) await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [s.id,s.supplierId,s.supplierSku,s.sourceSupplierSku,s.productName,s.customerStockCodeRaw,s.customerStockCodeNorm||null,s.snapshotDate,s.availableQty,s.stockOnHand,s.stockType]);
      const ts = resolveStockPool(item.id,u(2),suppliers,mappings,rows,item);
      const sql = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
      assert.equal(ts.hasConflict, !!fixture.conflict, `${fixture.name}: client conflict`);
      assert.equal(sql.snapshot_at === null, !!fixture.conflict, `${fixture.name}: database conflict`);
      if (!fixture.conflict) {
        assert.equal(ts.snapshot.id, fixture.id, fixture.name);
        assert.equal(Number(sql.baseline), fixture.qty, fixture.name);
        assert.equal(ts.snapshot.availableQty*2, Number(sql.baseline), fixture.name);
        assert.equal(new Date(sql.snapshot_at).toISOString(), new Date(ts.snapshot.snapshotDate).toISOString(), fixture.name);
        assert.deepEqual([...ts.itemIds].sort(), [...sql.item_ids].sort(), `${fixture.name}: hold members`);
        assert.ok(ts.itemIds.has(u(6)), `${fixture.name}: renamed alias still holds stock`);
        assert.equal(ts.hasPriceConflict, !!fixture.priceConflict, fixture.name);
        assert.equal(getSupplierOfferPrice(item,u(2),suppliers,mappings,rows), fixture.price, fixture.name);
      } else {
        assert.equal(Number(sql.baseline), 0, fixture.name);
        assert.equal(getSupplierOfferPrice(item,u(2),suppliers,mappings,rows), 0, fixture.name);
      }
    }
    // A matching row without a confirmed mapping is never a verified offer.
    await db.query("UPDATE supplier_product_map SET mapping_status='PENDING' WHERE id=$1",[u(4)]);
    const unmappedClient = resolveStockPool(item.id,u(2),suppliers,[],fixtures[0].rows,item);
    const unmappedDatabase = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
    assert.equal(unmappedClient.snapshot,undefined);
    assert.equal(unmappedDatabase.snapshot_at,null);
    await db.query("UPDATE supplier_product_map SET mapping_status='CONFIRMED' WHERE id=$1",[u(4)]);
    // Blank customer or supplier codes must never match an unrelated stock row.
    // The server guard must fail closed when the confirmed SKU has no snapshot.
    await db.query('UPDATE items SET sku=NULL WHERE id=$1',[item.id]);
    await db.query("INSERT INTO po_requests(id,status,supplier_id) VALUES ($1,'CANCELLED',$2)",[u(70),u(2)]);
    await db.query("INSERT INTO po_lines VALUES ($1,$2,$3,'EXPECTED',1,0,false,NULL)",[u(71),u(70),item.id]);
    for (const {mapSku, snapshotSku, raw, norm} of [
      {mapSku:'EXPECTED',snapshotSku:'UNRELATED',raw:null,norm:null},
      {mapSku:'EXPECTED',snapshotSku:'UNRELATED',raw:'  ',norm:''},
      {mapSku:'  ',snapshotSku:'',raw:null,norm:null},
    ]) {
      await db.query('UPDATE supplier_product_map SET supplier_sku=$2 WHERE id=$1',[u(4),mapSku]);
      await db.exec('DELETE FROM stock_snapshots');
      await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[u(72),u(2),snapshotSku,'UNRELATED','Unrelated',raw,norm,'2026-12-14',999,999,null]);
      const mapping = [{...mappings[0],supplierSku:mapSku}];
      const unrelated = {...row(72,'2026-12-14T00:00:00Z','Unrelated',raw,999,55),supplierSku:snapshotSku,sourceSupplierSku:'UNRELATED',customerStockCodeNorm:norm};
      const client = resolveStockPool(item.id,u(2),suppliers,mapping,[unrelated],{...item,sku:''});
      const database = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
      assert.equal(client.snapshot,undefined,`client must reject blank match: ${JSON.stringify({mapSku,raw,norm})}`);
      assert.equal(database.snapshot_at,null,`database must reject blank match: ${JSON.stringify({mapSku,raw,norm})}`);
      assert.equal(Number(database.baseline),0);
      await assert.rejects(db.query('SELECT private.assert_reservation_capacity($1)',[u(70)]),/No verified supplier stock baseline/);
    }
    // A real nonblank customer-code match still supports fallback resolution.
    await db.query('UPDATE supplier_product_map SET supplier_sku=$2, supplier_customer_stock_code=$3 WHERE id=$1',[u(4),'EXPECTED','CUSTOMER-REF']);
    await db.exec('DELETE FROM stock_snapshots');
    await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[u(73),u(2),'UNRELATED','UNRELATED','Renamed','CUSTOMER-REF',null,'2026-12-14',50,50,null]);
    const validMapping = [{...mappings[0],supplierSku:'EXPECTED',supplierCustomerStockCode:'CUSTOMER-REF'}];
    const validRow = {...row(73,'2026-12-14T00:00:00Z','Renamed','CUSTOMER-REF',50,12),supplierSku:'UNRELATED',sourceSupplierSku:'UNRELATED'};
    const validClient = resolveStockPool(item.id,u(2),suppliers,validMapping,[validRow],{...item,sku:''});
    const validDatabase = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
    assert.equal(validClient.snapshot.id,u(73));
    assert.equal(Number(validDatabase.baseline),100);
    assert.notEqual(validDatabase.snapshot_at,null);
    await db.query('UPDATE supplier_product_map SET supplier_customer_stock_code=NULL WHERE id=$1',[u(4)]);
    await db.query('UPDATE items SET sku=$2 WHERE id=$1',[item.id,item.sku]);
    await db.query('UPDATE supplier_product_map SET supplier_sku=$2 WHERE id=$1',[u(4),'POOL']);
    await db.query('DELETE FROM po_lines WHERE id=$1',[u(71)]);
    await db.query('DELETE FROM po_requests WHERE id=$1',[u(70)]);
    // Explicit supplier customer code is authoritative over the catalogue SKU.
    await db.query('UPDATE supplier_product_map SET supplier_customer_stock_code=$2 WHERE id=$1',[u(4),'SUPPLIER-CUSTOMER']);
    const requiredMappings = mappings.map(m => m.id === u(4) ? {...m,supplierCustomerStockCode:'SUPPLIER-CUSTOMER'} : m);
    await db.exec('DELETE FROM stock_snapshots');
    const missingRequired = row(24,'2026-12-14T00:00:00Z','Bath robe','BR7',100,20);
    await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [missingRequired.id,missingRequired.supplierId,missingRequired.supplierSku,missingRequired.sourceSupplierSku,missingRequired.productName,missingRequired.customerStockCodeRaw,null,missingRequired.snapshotDate,100,100,null]);
    assert.equal(resolveStockPool(item.id,u(2),suppliers,requiredMappings,[missingRequired],item).hasConflict,true);
    assert.equal((await db.query('SELECT snapshot_at FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0].snapshot_at,null);
    await db.query('UPDATE supplier_product_map SET supplier_customer_stock_code=NULL WHERE id=$1',[u(4)]);
    // Exercise the actual capacity guard with two item aliases, an active PR hold,
    // a post-snapshot committed PO and two lines sharing one physical pool.
    const rows = fixtures[0].rows;
    await db.exec('DELETE FROM stock_snapshots');
    for (const s of rows) await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [s.id,s.supplierId,s.supplierSku,s.sourceSupplierSku,s.productName,s.customerStockCodeRaw,s.customerStockCodeNorm||null,s.snapshotDate,s.availableQty,s.stockOnHand,s.stockType]);
    await db.query(`INSERT INTO po_requests(id,status,supplier_id,concur_request_number,concur_po_number,concur_linked_at)
      VALUES ($1,'CANCELLED',$4,NULL,NULL,NULL),($2,'APPROVED_PENDING_CONCUR',$5,'PR-FIXTURE',NULL,NULL),($3,'ACTIVE',$5,NULL,'PO-FIXTURE','2026-12-15')`, [u(40),u(41),u(42),u(2),u(3)]);
    await db.query(`INSERT INTO po_lines VALUES ($1,$5,$8,'BR7',10000,0,false,NULL),($2,$5,$9,'ALIAS',9977,0,false,NULL),($3,$6,$9,'ALIAS',15,0,false,NULL),($4,$7,$9,'ALIAS',10,2,false,'PO-FIXTURE')`, [u(50),u(51),u(52),u(53),u(40),u(41),u(42),item.id,u(6)]);
    const pos = [
      { supplierId:u(3), status:'APPROVED_PENDING_CONCUR', concurRequestNumber:'PR-FIXTURE', lines:[{itemId:u(6),quantityOrdered:15,quantityReceived:0}] },
      { supplierId:u(3), status:'ACTIVE', concurPoNumber:'PO-FIXTURE', concurLinkedAt:'2026-12-15T00:00:00Z', lines:[{itemId:u(6),quantityOrdered:10,quantityReceived:2}] },
    ];
    const running = calculateItemRunningStock(item.id,u(2),suppliers,mappings,rows,pos,1,item);
    assert.equal(running.baseAvailableUnits, 20000);
    assert.equal(running.reservedUnits, 15);
    assert.equal(running.committedUnits, 8);
    assert.equal(running.availableOrderQty, 19977);
    await db.query('SELECT private.assert_reservation_capacity($1)', [u(40)]);
    await db.query('UPDATE po_lines SET quantity_ordered=9978 WHERE id=$1',[u(51)]);
    await assert.rejects(db.query('SELECT private.assert_reservation_capacity($1)',[u(40)]), /Insufficient supplier stock/);
    assert.equal((await db.query('SELECT status FROM po_requests WHERE id=$1',[u(40)])).rows[0].status, 'CANCELLED');
    // Synthetic versions of the two observed HOST shapes: one supplier SKU,
    // different customer codes/items, equal quantities and no native source SKU.
    // Equal counts do not prove shared physical stock; both views must hold it.
    await db.exec('DELETE FROM po_lines; DELETE FROM po_requests;');
    for (const [sku, firstCode, secondCode, qty] of [
      ['CBK280','TBA456','TLB24',313],
      ['HCBKAB','AP14','HAP14',3328],
    ]) {
      const firstItem = {...item, sku:firstCode, name:'Fixture size one'};
      const secondItem = {id:u(6), sku:secondCode, name:'Fixture size two'};
      const groupMappings = [
        {...mappings[0],supplierSku:sku,internalSku:firstCode,packConversionFactor:1},
        {...mappings[1],supplierSku:sku,internalSku:secondCode,packConversionFactor:1},
      ];
      await db.query('UPDATE items SET sku=$2,name=$3 WHERE id=$1',[item.id,firstCode,firstItem.name]);
      await db.query('UPDATE items SET sku=$2,name=$3 WHERE id=$1',[u(6),secondCode,secondItem.name]);
      await db.query('UPDATE supplier_product_map SET supplier_sku=$2,pack_conversion_factor=1 WHERE id=$1',[u(4),sku]);
      await db.query('UPDATE supplier_product_map SET supplier_sku=$2,pack_conversion_factor=1 WHERE id=$1',[u(5),sku]);
      const sourceRows = [
        {...row(74,'2026-12-14T00:00:00Z',firstItem.name,firstCode,qty,2,u(2)),supplierSku:sku,sourceSupplierSku:null},
        {...row(75,'2026-12-14T00:00:00Z',secondItem.name,secondCode,qty,3,u(3)),supplierSku:sku,sourceSupplierSku:null},
      ];
      const insertRows = async () => {
        await db.exec('DELETE FROM stock_snapshots');
        for (const snap of sourceRows) await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',[snap.id,snap.supplierId,snap.supplierSku,snap.sourceSupplierSku,snap.productName,snap.customerStockCodeRaw,null,snap.snapshotDate,snap.availableQty,snap.stockOnHand,snap.stockType]);
      };
      await db.exec('DELETE FROM po_lines; DELETE FROM po_requests;');
      await db.query("INSERT INTO po_requests(id,status,supplier_id,concur_request_number) VALUES ($1,'CANCELLED',$3,NULL),($2,'APPROVED_PENDING_CONCUR',$3,'PR-FIXTURE')",[u(80),u(81),u(2)]);
      await db.query("INSERT INTO po_lines VALUES ($1,$3,$5,'FIRST',$6,0,false,NULL),($2,$4,$7,'SECOND',30,0,false,NULL)",[u(82),u(83),u(80),u(81),item.id,qty,u(6)]);
      await insertRows();
      for (const currentItem of [firstItem,secondItem]) {
        const client = resolveStockPool(currentItem.id,u(2),suppliers,groupMappings,sourceRows,currentItem);
        const database = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[currentItem.id,u(2)])).rows[0];
        assert.equal(client.hasConflict,true,`${sku} missing native source: client hold`);
        assert.equal(database.snapshot_at,null,`${sku} missing native source: database hold`);
        assert.equal(client.itemIds.has(currentItem.id === item.id ? u(6) : item.id),false,`${sku}: don't merge unrelated holds`);
      }
      await assert.rejects(db.query('SELECT private.assert_reservation_capacity($1)',[u(80)]),/No verified supplier stock baseline/);
      assert.equal((await db.query('SELECT status FROM po_requests WHERE id=$1',[u(80)])).rows[0].status,'CANCELLED');
      // Empty or whitespace native SKUs provide no more evidence than null.
      sourceRows[0].sourceSupplierSku = '   ';
      sourceRows[1].sourceSupplierSku = '   ';
      await insertRows();
      assert.equal(resolveStockPool(item.id,u(2),suppliers,groupMappings,sourceRows,firstItem).hasConflict,true);
      assert.equal((await db.query('SELECT snapshot_at FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0].snapshot_at,null);
      // A sibling mapping without a source row is unresolved, not silently excluded.
      const sibling = sourceRows.pop();
      await insertRows();
      assert.equal(resolveStockPool(item.id,u(2),suppliers,groupMappings,sourceRows,firstItem).hasConflict,true);
      assert.equal((await db.query('SELECT snapshot_at FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0].snapshot_at,null);
      sourceRows.push(sibling);
      // A separate, verified native source for each customer establishes distinct pools.
      sourceRows[0].sourceSupplierSku = `${sku}-SOURCE-A`;
      sourceRows[1].sourceSupplierSku = `${sku}-SOURCE-B`;
      await insertRows();
      const firstPool = resolveStockPool(item.id,u(2),suppliers,groupMappings,sourceRows,firstItem);
      const secondPool = resolveStockPool(u(6),u(2),suppliers,groupMappings,sourceRows,secondItem);
      const firstSql = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
      const secondSql = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[u(6),u(2)])).rows[0];
      assert.equal(firstPool.hasConflict,false,`${sku}: first distinct offer`);
      assert.equal(secondPool.hasConflict,false,`${sku}: second distinct offer`);
      assert.notEqual(firstPool.key,secondPool.key);
      assert.equal(firstPool.key,firstSql.pool_key);
      assert.equal(secondPool.key,secondSql.pool_key);
      assert.deepEqual([...firstPool.itemIds].sort(),[...firstSql.item_ids].sort());
      assert.deepEqual([...secondPool.itemIds].sort(),[...secondSql.item_ids].sort());
      assert.equal(firstPool.itemIds.has(u(6)),false);
      assert.equal(secondPool.itemIds.has(item.id),false);
      assert.equal(getSupplierOfferPrice(firstItem,u(2),suppliers,groupMappings,sourceRows),2);
      assert.equal(getSupplierOfferPrice(secondItem,u(2),suppliers,groupMappings,sourceRows),3);
      await db.query('SELECT private.assert_reservation_capacity($1)',[u(80)]);
    }
    // Restore the shared fixture before the NCC-specific checks below.
    await db.query('UPDATE items SET sku=$2,name=$3 WHERE id=$1',[item.id,item.sku,item.name]);
    await db.query("UPDATE items SET sku='BR7',name='Different catalogue name' WHERE id=$1",[u(6)]);
    await db.query("UPDATE supplier_product_map SET supplier_sku='POOL',pack_conversion_factor=2 WHERE id IN ($1,$2)",[u(4),u(5)]);
    // NCC prefers its CUSTOM range only within the same dated customer identity.
    await db.query('UPDATE suppliers SET name=$2 WHERE id=$1',[u(2),'NCC Apparel']);
    await db.query('UPDATE suppliers SET name=$2 WHERE id=$1',[u(3),'NCC Apparel Pty Ltd']);
    const nccSuppliers = [{id:u(2),name:'NCC Apparel'}, {id:u(3),name:'NCC Apparel Pty Ltd'}];
    const nccRows = [row(60,'2026-12-14T00:00:00Z','Bath robe','BR7',100,7,u(2),'STANDARD'),row(61,'2026-12-14T00:00:00Z','Bath robe','BR7',100,5,u(2),'CUSTOM')];
    await db.exec('DELETE FROM stock_snapshots');
    for (const s of nccRows) await db.query('INSERT INTO stock_snapshots VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)', [s.id,s.supplierId,s.supplierSku,s.sourceSupplierSku,s.productName,s.customerStockCodeRaw,null,s.snapshotDate,s.availableQty,s.stockOnHand,s.stockType]);
    const ncc = resolveStockPool(item.id,u(2),nccSuppliers,mappings,nccRows,item);
    const nccSql = (await db.query('SELECT * FROM private.stock_pool($1,$2)',[item.id,u(2)])).rows[0];
    assert.equal(ncc.snapshot.stockType,'CUSTOM');
    assert.equal(getSupplierOfferPrice(item,u(2),nccSuppliers,mappings,nccRows),5);
    assert.equal(ncc.key,nccSql.pool_key);
    assert.equal(Number(nccSql.baseline),200);
    assert.deepEqual([...ncc.itemIds].sort(),[...nccSql.item_ids].sort());

  } finally { await db.close(); }
});
