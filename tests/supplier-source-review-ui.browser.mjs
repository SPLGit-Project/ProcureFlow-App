import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const root='https://127.0.0.1:4356', bytes='Synthetic workbook',expected=createHash('sha256').update(bytes).digest('hex');
for(const role of ['ADMIN','SITE_MANAGER']) {
 const ctx=await browser.newContext({ignoreHTTPSErrors:true});
 await ctx.addInitScript(role=>{localStorage.setItem('activeSiteIds',JSON.stringify(['11111111-1111-4111-8111-111111111111']));localStorage.setItem('pf_test_user',JSON.stringify({id:'fixture',name:'Fixture',email:'fixture@example.invalid',role,permissions:['view_reports'],siteIds:['11111111-1111-4111-8111-111111111111'],preferences:{featureUpdatesHidden:true}}));},role);
 let publishes=0;
 await ctx.route('**/*',async route=>{const r=route.request(),u=new URL(r.url());if(u.origin===root)return route.continue();if(u.hostname!=='procureflow-test.invalid')return route.abort();
 if(u.pathname.endsWith('review-supplier-source-report')){const body=r.postDataJSON();if(body.action==='list')return route.fulfill({json:{reports:[{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',attachment_name:'Fixture.xlsx',detected_supplier_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',canonical_supplier_name:'Fixture Supplier',detected_supplier_name:'Fixture Supplier',report_date:'2026-12-14',received_at:'2026-12-14T00:00:00Z'},{id:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',attachment_name:'Mismatch.xlsx',detected_supplier_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',canonical_supplier_name:'Fixture Supplier',detected_supplier_name:'Other Supplier',report_date:null,received_at:'2026-12-14T00:00:00Z'},{id:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',attachment_name:'DO NOT USE.xlsx',detected_supplier_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',canonical_supplier_name:'Fixture Supplier',detected_supplier_name:'Fixture Supplier',report_date:'2026-12-14',received_at:'2026-12-14T00:00:00Z'}]}});
 if(body.action==='inspect')return route.fulfill({body:bytes,contentType:'application/octet-stream'});
 if(body.action==='publish'){publishes++;assert.equal(body.digest,expected);assert.equal(body.review.supplier_and_date,true);assert.equal(body.review.suitable,true);assert.equal(body.review.content,true);return route.fulfill({json:{status:'REGISTERED'}});}}
 return route.fulfill({json:[]});});
 const page=await ctx.newPage();await page.goto(root+'/reports/supplier-source-review');
 if(role==='ADMIN'){
  await page.getByText(/Report date: Unknown/).waitFor();
  for (const filename of ['Mismatch.xlsx', 'DO NOT USE.xlsx']) {
    const row=page.locator('li').filter({hasText:filename}); const download=page.waitForEvent('download');
    await row.getByRole('button',{name:'Download for review'}).click();await download;
    assert.equal(await page.getByRole('button',{name:'Publish reviewed file'}).isDisabled(),true);
    await page.getByRole('alert').getByText(/Publication blocked/).waitFor();
  }
  const inspect=page.locator('li').filter({hasText:'Fixture.xlsx'}).getByRole('button',{name:'Download for review'});await inspect.waitFor();const download=page.waitForEvent('download');await inspect.click();await download;
  const publish=page.getByRole('button',{name:'Publish reviewed file'});assert.equal(await publish.isDisabled(),true);
  await page.getByRole('checkbox').nth(0).check(); assert.equal(await publish.isDisabled(),true);
  await page.getByRole('checkbox').nth(1).check(); assert.equal(await publish.isDisabled(),true);
  await page.getByRole('checkbox').nth(2).check(); await publish.click();
  await page.getByText('The reviewed workbook is now available in Supplier Source Files.').waitFor();assert.equal(publishes,1);
 }else{await page.getByText('Supplier source review is restricted to approved administrators.').waitFor();assert.equal(publishes,0);}
 console.log('PASS review UI',role);await ctx.close();
}
await browser.close();
