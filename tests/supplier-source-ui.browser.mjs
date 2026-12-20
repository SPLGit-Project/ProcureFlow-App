import { chromium } from 'playwright';
import assert from 'node:assert/strict';
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
const root='https://127.0.0.1:4352';
for (const role of ['ADMIN','SITE_MANAGER']) {
const ctx=await browser.newContext({ignoreHTTPSErrors:true});
await ctx.addInitScript(role=>{localStorage.setItem('activeSiteIds',JSON.stringify(['11111111-1111-4111-8111-111111111111']));localStorage.setItem('pf_test_user',JSON.stringify({id:'fixture',name:'Fixture',email:'fixture@example.invalid',role,permissions:['view_reports'],siteIds:['11111111-1111-4111-8111-111111111111'],preferences:{featureUpdatesHidden:true}}));},role);
let downloadCalls=0;
await ctx.route('**/*',async route=>{const r=route.request(),u=new URL(r.url());if(u.origin===root)return route.continue();if(u.href==='https://cdn.tailwindcss.com/')return route.abort();if(u.hostname!=='procureflow-test.invalid')return route.abort();if(u.pathname.endsWith('supplier_source_reports'))return route.fulfill({json:[{id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',supplier_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',supplier_name:'Fixture Supplier',attachment_name:'Fixture.xlsx',report_date:'2026-12-14',received_at:'2026-12-14T00:00:00Z'}]});if(u.pathname.endsWith('download-supplier-source-report')){downloadCalls++;return route.fulfill({body:'fixture workbook',contentType:'application/octet-stream'})}return route.fulfill({json:[]})});
const page=await ctx.newPage();await page.goto(root+'/reports');
if(role==='ADMIN'){await page.getByRole('button',{name:'Supplier Source Files'}).click();await page.getByRole('button',{name:'Download Fixture.xlsx'}).waitFor();const pending=page.waitForEvent('download');await page.getByRole('button',{name:'Download Fixture.xlsx'}).click();const file=await pending;assert.equal(file.suggestedFilename(),'Fixture.xlsx');assert.equal(downloadCalls,1);}
else{assert.equal(await page.getByRole('button',{name:'Supplier Source Files'}).count(),0);await page.goto(root+'/reports/supplier-source-files');await page.getByText('Supplier source files are restricted to approved administrators.').waitFor();assert.equal(downloadCalls,0);}
console.log('PASS source reports actual UI',role);await ctx.close();
}await browser.close();
