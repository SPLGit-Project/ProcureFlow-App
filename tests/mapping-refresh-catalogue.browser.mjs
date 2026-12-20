import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
const require = createRequire(resolve('package.json'));
const { chromium, expect } = require('@playwright/test');
const XLSX = require('xlsx');
const app = 'https://127.0.0.1:4367';
const api = 'https://procureflow-test.invalid';
const items = [
  {id:'ncc-item-a',sku:'NCC-CODE',name:'NCC fixture one',supplier_id:'ncc-supplier',unit_price:4,active_flag:true},
  {id:'ncc-item-b',sku:'NCC-CODE',name:'NCC fixture alias',supplier_id:'ncc-supplier',unit_price:4,active_flag:true},
  {id:'host-item-a',sku:'HOST-A',name:'HOST Fixture One',supplier_id:'host-supplier',unit_price:5,active_flag:true},
  {id:'host-item-b',sku:'HOST-B',name:'HOST Fixture Two',supplier_id:'host-supplier',unit_price:5,active_flag:true},
];
const suppliers = [{id:'ncc-supplier',name:'NCC Apparel'}, {id:'host-supplier',name:'HOST Supplies'}];
const rawMappings = [
  ['map-01','ncc-item-a','ncc-supplier','NCC-POOL'],['map-02','ncc-item-b','ncc-supplier','NCC-POOL'],
  ['map-03','host-item-a','host-supplier','HOST-SAME'],['map-04','host-item-b','host-supplier','HOST-SAME'],
].map(([id,product_id,supplier_id,supplier_sku]) => ({id,product_id,supplier_id,supplier_sku,supplier_customer_stock_code:null,mapping_status:'CONFIRMED',mapping_method:'AUTO_V2',match_priority:1,pack_conversion_factor:1,confidence_score:1,updated_at:'2026-12-18T00:00:00Z'}));
const snapshots = [
  {id:'snap-ncc',supplier_id:'ncc-supplier',supplier_sku:'NCC-POOL',source_supplier_sku:'NCC-NATIVE',product_name:'NCC fixture one',customer_stock_code_raw:'NCC-CODE',snapshot_date:'2026-12-18T00:00:00Z',available_qty:100,stock_on_hand:100,sell_price:4,carton_qty:12,stock_type:'CUSTOM'},
  {id:'snap-host',supplier_id:'host-supplier',supplier_sku:'HOST-SAME',source_supplier_sku:'HOST-NATIVE-A',product_name:'HOST Fixture One',customer_stock_code_raw:'HOST-A',snapshot_date:'2026-12-18T00:00:00Z',available_qty:100,stock_on_hand:100,sell_price:5,carton_qty:24},
];
let autoMapStarted = false;
let failMappingReads = false;
let failAvailabilityWrites = false;
let scenario = null;
let scenarioCommitted = false;
let failStageEnabled = false;
const autoSnapshot = {id:'auto-snapshot',supplier_id:'ncc-supplier',supplier_sku:'AUTO-NEW',product_name:'HOST Fixture One',customer_stock_code:'HOST-A',customer_stock_code_norm:'HOSTA',snapshot_date:'2026-12-18T00:00:00Z',available_qty:80,stock_on_hand:80,sell_price:12};
const allocations = [{supplierId:'ncc-supplier',status:'APPROVED_PENDING_CONCUR',concurRequestNumber:'PR-FIXTURE',lines:[{itemId:'ncc-item-b',quantityOrdered:30,quantityReceived:0}]}];
const writes = [];
const headers = {'Access-Control-Allow-Origin':app,'Access-Control-Allow-Headers':'authorization, apikey, content-type, prefer, x-client-info, accept-profile, range, range-unit','Access-Control-Allow-Methods':'GET, OPTIONS, POST, HEAD'};
const browser = await chromium.launch({channel:'msedge',args:['--disable-background-networking']});
try {
  const context = await browser.newContext({ignoreHTTPSErrors:true,acceptDownloads:true,serviceWorkers:'block',viewport:{width:1440,height:1000}});
  context.setDefaultTimeout(15000);
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.addInitScript(() => {
    localStorage.setItem('pf_test_user',JSON.stringify({id:'fixture-user',name:'Fixture',email:'fixture@invalid',role:'FIXTURE',roleIds:['FIXTURE'],siteIds:['site-test'],permissions:['view_dashboard','view_items','view_reports','create_request','view_mapping'],preferences:{featureUpdatesHidden:true}}));
    localStorage.setItem('pf_test_session_id','fixture-session');
    localStorage.setItem('activeSiteIds',JSON.stringify(['site-test']));
  });
  await context.route('**/*',async route => {
    const req=route.request(), url=new URL(req.url());
    if (url.origin===app && url.pathname==='/version.json') return route.fulfill({json:{}});
    if (url.origin===app) return route.continue();
    if (url.href==='https://cdn.tailwindcss.com/') return route.fulfill({contentType:'text/javascript',body:'window.tailwind = {config:{}};'});
    if (url.origin!==api) return route.abort();
    if (req.method()==='OPTIONS') return route.fulfill({status:204,headers});
    if (url.pathname==='/rest/v1/rpc/get_supplier_stock_allocations') return route.fulfill({headers,json:allocations});
    if (url.pathname==='/rest/v1/rpc/get_catalogue_last_ordered') return route.fulfill({headers,json:{}});
    if (url.pathname==='/rest/v1/rpc/expire_stale_reservations') return route.fulfill({headers,json:{cancelled_count:0,cancelled_items:[]}});
    if (!['GET','HEAD'].includes(req.method())) {
      writes.push({path:url.pathname,method:req.method(),body:req.postDataJSON()});
      if (url.pathname==='/rest/v1/supplier_product_map' && req.method()==='DELETE') {
        const id=url.searchParams.get('id')?.replace(/^eq\./,'');
        const index=rawMappings.findIndex(m=>m.id===id);
        if (index>=0) rawMappings.splice(index,1);
      }
      if (url.pathname==='/rest/v1/supplier_product_map' && req.method()==='POST' && scenario && Array.isArray(req.postDataJSON())) {
        scenarioCommitted = true;
        for (const row of req.postDataJSON()) rawMappings.push({...row,id:'synthetic-auto-map',pack_conversion_factor:1,match_priority:1});
      }
      if (url.pathname==='/rest/v1/items' && req.method()==='PATCH' && scenario==='auto-sync' && failStageEnabled) return route.fulfill({headers,status:500,json:{message:'synthetic sync write failure'}});
      if (url.pathname==='/rest/v1/product_availability' && (failAvailabilityWrites || (scenarioCommitted && failStageEnabled && ['auto-recalc','batch-recalc'].includes(scenario)))) return route.fulfill({headers,status:500,json:{message:'synthetic recalculation failure'}});
      if (['/rest/v1/product_availability','/rest/v1/system_audit_logs','/rest/v1/users','/rest/v1/supplier_product_map','/rest/v1/items'].includes(url.pathname)) return route.fulfill({headers,status:201,json:[]});
      return route.fulfill({headers,status:403,json:{message:'Fixture blocks write'}});
    }
    const table=url.pathname.split('/').pop(), select=url.searchParams.get('select');
    let data=[];
    if (table==='items') data=items;
    if (table==='sites') data=[{id:'site-test',name:'Fixture Site',active_flag:true}];
    if (table==='suppliers') data=suppliers;
    if (table==='stock_snapshots') {
      const isAutoRead=url.searchParams.get('supplier_id')==='eq.ncc-supplier' && select==='*';
      if (isAutoRead) autoMapStarted = true;
      if (scenario && isAutoRead) data=[autoSnapshot];
      else if (scenario==='auto-sync' && select==='supplier_sku,sell_price,total_stock_qty,snapshot_date') data=[autoSnapshot];
      else if (scenario && url.searchParams.get('supplier_id')==='eq.host-supplier' && select==='*') data=[];
      else data = snapshots.map(row => row.id==='snap-ncc' && !autoMapStarted ? {...row,available_qty:60,stock_on_hand:60} : row);
    }
    if (table==='supplier_product_map') {
      if (failMappingReads || (scenarioCommitted && failStageEnabled && ['auto-read','batch-read'].includes(scenario) && select==='*' && !url.searchParams.has('mapping_status'))) return route.fulfill({headers,status:500,json:{message:'synthetic refresh failure'}});
      if (select==='product_id,supplier_sku') data=scenario==='auto-sync' ? [{product_id:'host-item-a',supplier_sku:'AUTO-NEW'}] : []; // writes remain synthetic
      else if (url.searchParams.has('id')) data=[];
      else data=rawMappings;
    }
    return route.fulfill({headers,json:data});
  });
  const page=await context.newPage();
  const errors=[]; page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`${app}/tests/fixtures/stock-context.html`);
  const output=page.getByTestId('state');
  await expect.poll(async()=>JSON.parse(await output.textContent()).stock).toBe(30);
  await page.getByRole('button',{name:'Run auto mapping'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied');
  const state=JSON.parse(await output.textContent());
  assert.equal(state.stock,70);
  assert.equal(state.reserved,30);
  assert.equal(state.mappings.find(m=>m.id==='map-02').sku,'NCC-CODE');
  const availability=writes.filter(w=>w.path==='/rest/v1/product_availability').at(-1)?.body;
  assert.ok(availability?.some(a=>a.product_id==='ncc-item-a' && a.available_order_qty===70));
  await page.getByRole('button',{name:'Save mapping'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied');
  const afterSave=JSON.parse(await output.textContent());
  assert.ok(afterSave.mappings.some(m=>m.id==='map-03'));
  assert.ok(afterSave.mappings.some(m=>m.id==='map-04'));
  // Both mutations succeed at the simulated server, then their readback fails.
  // The result must state the write was applied; stock must remain unavailable.
  failMappingReads = true;
  await page.getByRole('button',{name:'Save mapping'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied_refresh_failed');
  let failed=JSON.parse(await output.textContent());
  assert.match(failed.mappingRefreshError,/Mapping was saved/);
  assert.equal(failed.isStockReady,false);
  assert.equal(failed.effective,0);
  assert.equal(failed.mappings.length,0);
  assert.equal(failed.availabilityCount,0);
  await page.getByRole('button',{name:'Toggle catalogue'}).click();
  await expect(page.getByRole('alert').filter({hasText:'Mapping was saved'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeDisabled();
  await page.getByRole('button',{name:'Toggle catalogue'}).click();
  failMappingReads = false;
  await page.getByRole('button',{name:'Retry refresh'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('recovered');
  assert.equal(JSON.parse(await output.textContent()).effective,70);
  failMappingReads = true;
  await page.getByRole('button',{name:'Delete mapping'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied_refresh_failed');
  failed=JSON.parse(await output.textContent());
  assert.match(failed.mappingRefreshError,/Mapping was deleted/);
  assert.equal(failed.isStockReady,false);
  assert.equal(failed.effective,0);
  assert.equal(failed.mappings.length,0);
  assert.equal(failed.availabilityCount,0);
  failMappingReads = false;
  await page.getByRole('button',{name:'Retry refresh'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('recovered');

  assert.equal(JSON.parse(await output.textContent()).mappings.some(m=>m.id==='map-02'),false);
  assert.equal(writes.filter(w=>w.path==='/rest/v1/supplier_product_map' && w.method==='DELETE').length,1);

  failAvailabilityWrites = true;
  await page.getByRole('button',{name:'Save mapping'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied_refresh_failed');
  failed=JSON.parse(await output.textContent());
  assert.match(failed.mappingRefreshError,/Mapping was saved/);
  assert.equal(failed.isStockReady,false);
  assert.equal(failed.effective,0);
  assert.equal(failed.mappings.length,0);
  assert.equal(failed.availabilityCount,0);
  failAvailabilityWrites = false;
  await page.getByRole('button',{name:'Retry refresh'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('recovered');


  // Every scenario first commits a synthetic auto-mapping POST. The subsequent
  // sync/read/recalculation error must invalidate stock and never rerun mapping.
  for (const stage of ['auto-sync','auto-read','auto-recalc','batch-read','batch-recalc']) {
    for (let i=rawMappings.length-1;i>=0;i--) if (rawMappings[i].id==='synthetic-auto-map') rawMappings.splice(i,1);
    scenario=stage; scenarioCommitted=false; failStageEnabled=true;
    const postsBefore=writes.filter(w=>w.path==='/rest/v1/supplier_product_map' && w.method==='POST' && Array.isArray(w.body)).length;
    await page.getByRole('button',{name:stage.startsWith('batch')?'Run batch mapping':'Run auto mapping'}).click();
    await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied_refresh_failed');
    const batchFailed=JSON.parse(await output.textContent());
    assert.equal(scenarioCommitted,true,`${stage}: synthetic write committed`);
    assert.match(batchFailed.mappingRefreshError,/may have applied/);
    assert.equal(batchFailed.isStockReady,false);
    assert.equal(batchFailed.effective,0);
    assert.equal(batchFailed.mappings.length,0);
    assert.equal(batchFailed.availabilityCount,0);
    assert.equal(batchFailed.mappingSyncPending,stage==='auto-sync');
    const postsAfter=writes.filter(w=>w.path==='/rest/v1/supplier_product_map' && w.method==='POST' && Array.isArray(w.body)).length;
    assert.ok(postsAfter>postsBefore,`${stage}: mapping POST observed`);
    await page.getByRole('button',{name:stage.startsWith('batch')?'Run batch mapping':'Run auto mapping'}).click();
    await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('blocked_pending_recovery');
    assert.equal(writes.filter(w=>w.path==='/rest/v1/supplier_product_map' && w.method==='POST' && Array.isArray(w.body)).length,postsAfter,`${stage}: blocked retry did not write`);
    failStageEnabled=false;
    await page.getByRole('button',{name:'Retry refresh'}).click();
    await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('recovered');
    assert.equal(writes.filter(w=>w.path==='/rest/v1/supplier_product_map' && w.method==='POST' && Array.isArray(w.body)).length,postsAfter,`${stage}: mapping not rerun`);
    assert.equal(JSON.parse(await output.textContent()).mappingSyncPending,false);
  }
  scenario=null;
  for (let i=rawMappings.length-1;i>=0;i--) if (rawMappings[i].id==='synthetic-auto-map') rawMappings.splice(i,1);
  await page.getByRole('button',{name:'Retry refresh'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).mappings.some(m=>m.id==='synthetic-auto-map')).toBe(false);


  // Keep the actual catalogue mounted across a committed delete, failed
  // readback, and retry. Screen and export must both use the refreshed links.
  await page.getByRole('button',{name:'Toggle catalogue'}).click();
  await page.getByPlaceholder(/Search name, code, price/).fill('HOST Fixture One');
  const mountedLine=page.locator('tr').filter({hasText:'HOST Fixture One'});
  await expect(mountedLine.locator('td').nth(6)).toHaveText('—');
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeEnabled();
  let event=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export',exact:true}).click();
  let file=await event;
  let sheet=XLSX.read(await readFile(await file.path()),{type:'buffer'});
  let exported=XLSX.utils.sheet_to_json(sheet.Sheets['Item Catalogue']);
  assert.equal(exported[0]['Carton Size'],undefined);
  assert.equal(exported[0]['Unit Price'],undefined);
  failMappingReads=true;
  await page.getByRole('button',{name:'Delete host sibling'}).click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('applied_refresh_failed');
  await expect(page.getByRole('alert').filter({hasText:'Mapping was deleted'})).toBeVisible();
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeDisabled();
  failMappingReads=false;
  await page.getByRole('button',{name:'Retry refresh'}).first().click();
  await expect.poll(async()=>JSON.parse(await output.textContent()).result).toBe('recovered');
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeEnabled();
  await expect(mountedLine.locator('td').nth(6)).toHaveText('24');
  event=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export',exact:true}).click();
  file=await event;
  sheet=XLSX.read(await readFile(await file.path()),{type:'buffer'});
  exported=XLSX.utils.sheet_to_json(sheet.Sheets['Item Catalogue']);
  assert.equal(exported[0]['Carton Size'],24);
  assert.equal(exported[0]['Unit Price'],5);
  await page.getByRole('button',{name:'Toggle catalogue'}).click();


  await page.goto(`${app}/item-catalogue`);
  await page.getByPlaceholder(/Search name, code, price/).fill('HOST Fixture One');
  await expect(page.getByText('HOST Fixture One',{exact:true}).first()).toBeVisible();
  const line=page.locator('tr').filter({hasText:'HOST Fixture One'});
  await expect(line).toBeVisible();
  await expect(line.locator('td').nth(6)).toHaveText('24');
  const downloadPromise=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export',exact:true}).click();
  const download=await downloadPromise;
  const workbook=XLSX.read(await readFile(await download.path()),{type:'buffer'});
  const rows=XLSX.utils.sheet_to_json(workbook.Sheets['Item Catalogue']);
  assert.equal(rows.length,1);
  assert.equal(rows[0].Name,'HOST Fixture One');
  assert.equal(rows[0]['Carton Size'],24);
  assert.equal(rows[0]['Unit Price'],5);
  assert.deepEqual(errors,[]);
  assert.ok(writes.every(w=>['/rest/v1/product_availability','/rest/v1/system_audit_logs','/rest/v1/users','/rest/v1/supplier_product_map','/rest/v1/items'].includes(w.path)));
  console.log('PASS real AppContext auto-map refresh uses fresh NCC stock, retains sibling hold and same-SKU mappings; mounted catalogue/XLSX follow deletion and recovery; auto/batch sync/read/recalc failures and recovery; fixture traffic only');
} finally { await browser.close(); }
