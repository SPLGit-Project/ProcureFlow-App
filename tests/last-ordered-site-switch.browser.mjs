import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(resolve('package.json'));
const { chromium, expect } = require('@playwright/test');
const xlsx = require('xlsx');
const app = process.env.PROCUREFLOW_FIXTURE_URL || 'https://127.0.0.1:4367';
const api = 'https://procureflow-test.invalid';
const output = pathToFileURL(join(tmpdir(), 'procureflow-history-scope-fixture') + sep);
await mkdir(output, { recursive: true });
if (!process.env.PROCUREFLOW_TAILWIND_FIXTURE) throw new Error('Set PROCUREFLOW_TAILWIND_FIXTURE to a local Tailwind fixture');
const tailwind = await readFile(process.env.PROCUREFLOW_TAILWIND_FIXTURE, 'utf8');

const alpha = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const alphaAlias = 'aaaabb88-6677-4aaa-8aaa-aaaaaaaaaaaa';
const beta = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const items = [
  { id: 'item-sheet', name: 'Relay Sheet', sku: 'SPL-SHEET', supplier_id: alpha, category: 'Sheeting', upq: 9, unit_price: 99, default_order_multiple: 5, active_flag: true },
  { id: 'item-pillow', name: 'Control Pillow', sku: 'SPL-PILLOW', supplier_id: beta, category: 'Pillows', upq: 55, active_flag: true },
  { id: 'item-towel', name: 'Unassigned Towel', sku: 'SPL-TOWEL', supplier_id: null, category: 'Towels', upq: 57, active_flag: true },
];
const suppliers = [
  { id: alpha, name: 'Alpha Supplies' },
  { id: alphaAlias, name: 'Alpha Supplies Pty Ltd' },
  { id: beta, name: 'Beta Textiles' },
];
function mapping(id, item, supplier, sku, factor = 1) {
  return { id, product_id: item.id, supplier_id: supplier, supplier_sku: sku,
    supplier_customer_stock_code: item.sku, mapping_status: 'CONFIRMED', mapping_method: 'MANUAL',
    match_priority: 10, pack_conversion_factor: factor, confidence_score: 1, manual_override: true,
    updated_at: '2026-12-16T07:30:00Z' };
}
const mappings = [
  mapping('mapping-001', items[0], alphaAlias, 'A-SHEET', 2),
  mapping('mapping-002', items[0], beta, 'B-SHEET'),
  mapping('mapping-003', items[1], beta, 'B-PILLOW'),
];
function snap(id, supplier, sku, name, carton, options = {}) {
  return { id, supplier_id: supplier, supplier_sku: sku, customer_stock_code_raw: options.customer,
    source_supplier_sku: options.source, product_name: name,
    carton_qty: carton, available_qty: 80, stock_on_hand: 100, committed_qty: 20, back_ordered_qty: 0,
    snapshot_date: options.date || '2026-12-17T03:30:00Z', source_report_name: 'Synthetic source only',
    sell_price: options.price === undefined ? 1.23 : options.price, total_stock_qty: 100, customer_stock_code_norm: options.customer };
}
const firstPage = [
  snap('old-alpha-sheet', alphaAlias, 'A-SHEET', 'Relay Sheet', 7, { customer: 'SPL-SHEET', date: '2026-12-16T03:30:00Z' }),
  snap('beta-sheet', beta, 'B-SHEET', 'Relay Sheet', 12, { customer: 'SPL-SHEET', price: 4.6 }),
  snap('beta-pillow', beta, 'B-PILLOW', 'Control Pillow', null, { customer: 'SPL-PILLOW', price: null }),
  snap('raw-single', beta, 'SPL-RAW', 'Raw Loose', 1, { source: 'RAW-LOOSE' }),
  snap('raw-fifty', beta, 'SPL-RAW', 'Raw Large', 50, { source: 'RAW-LARGE' }),
  snap('raw-conflict-a', beta, 'SPL-OTHER', 'Raw Conflict', 60, { source: 'RAW-CONFLICT' }),
  snap('raw-conflict-b', beta, 'SPL-OTHER', 'Raw Conflict', 75, { source: 'RAW-CONFLICT' }),
];
while (firstPage.length < 1000) firstPage.push(snap(`filler-${firstPage.length}`, alpha, 'FILLER', 'Fixture Filler', null));
const secondPage = [
  snap('new-alpha-sheet', alphaAlias, 'A-SHEET', 'Relay Sheet', 24, { customer: 'SPL-SHEET', price: 3.2 }),
];
const headers = {
  'Access-Control-Allow-Origin': app,
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, prefer, x-client-info, accept-profile, range, range-unit',
  'Access-Control-Allow-Methods': 'GET, OPTIONS, POST, HEAD',
};
const snapshotReads = [];
const mappingCursors = [];
const deniedWrites = []; const delayedHistory = []; let releaseExport; let historyMode = 'normal'; let exportBlocked = false; let historyRequests = 0;
const pageErrors = [];
const browser = await chromium.launch({ channel: process.env.PROCUREFLOW_BROWSER_CHANNEL || 'msedge', args: ['--disable-background-networking'] });
let page;
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, acceptDownloads: true, serviceWorkers: 'block', viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(15_000);
  await context.routeWebSocket('**/*', socket => socket.close());
  await context.addInitScript(() => {
    localStorage.setItem('pf_test_user', JSON.stringify({
      id: 'carton-test-user', name: 'Carton QA', email: 'qa@fixture.invalid', role: 'TEST_CARTON',
      roleIds: ['TEST_CARTON'], siteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'], permissions: ['view_dashboard', 'view_items', 'view_reports', 'create_request'],
      preferences: { featureUpdatesHidden: true },
    }));
    localStorage.setItem('activeSiteIds', JSON.stringify(['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa']));
    localStorage.setItem('pf_test_session_id', 'carton-test-session');
  });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === app && url.pathname === '/version.json') return route.fulfill({ json: {} });
    if (url.origin === app) return route.continue();
    if (url.href === 'https://cdn.tailwindcss.com/') return route.fulfill({ contentType: 'text/javascript', body: tailwind });
    if (url.origin !== api) return route.abort();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (url.pathname === '/rest/v1/rpc/get_catalogue_last_ordered') {
      historyRequests++;
      const siteIds = request.postDataJSON().p_site_ids;
      if (historyMode === 'delay') await new Promise(resolve => { delayedHistory.push(resolve); });
      if (historyMode === 'error') return route.fulfill({status:500,headers,json:{message:'synthetic history failure'}}).catch(()=>{});
      return route.fulfill({headers, json: siteIds.includes(beta) ? {'item-pillow':'2026-10-10'} : {'item-sheet':'2026-11-12'}}).catch(()=>{});
    }
    if (url.pathname === '/rest/v1/rpc/expire_stale_reservations') return route.fulfill({ headers, json: { cancelled_count: 0, cancelled_items: [] } });
    if (!['GET', 'HEAD'].includes(request.method()) && url.pathname !== '/rest/v1/rpc/get_supplier_stock_allocations') {
      deniedWrites.push({ method: request.method(), path: url.pathname });
      return route.fulfill({ status: 403, headers, json: { message: 'Fixture writes unavailable' } });
    }
    let data = [];
    const table = url.pathname.split('/').pop();
    if (table === 'sites') data = [{id:alpha,name:'Site A',active_flag:true},{id:beta,name:'Site B',active_flag:true}];
    if (table === 'items') data = items;
    if (table === 'suppliers') data = suppliers;
    if (table === 'supplier_product_map' && exportBlocked && url.searchParams.has('mapping_status')) {
      await new Promise(resolve => { releaseExport=resolve; });
    }
    if (table === 'supplier_product_map') {
      if (url.searchParams.has('mapping_status')) {
        const cursor = url.searchParams.get('id');
        mappingCursors.push(cursor);
        data = cursor === null ? mappings.slice(0, 1) : cursor === 'gt.mapping-001' ? mappings.slice(1) : [];
      } else data = mappings;
    }
    if (table === 'stock_snapshots') {
      const offset = Number(url.searchParams.get('offset') || (request.headers().range || '').split('-')[0] || 0);
      snapshotReads.push(offset);
      data = offset === 0 ? firstPage : offset === 1000 ? secondPage : [];
    }
    return route.fulfill({ headers, json: data });
  });

  page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${app}/item-catalogue`);

  await expect(page.getByRole('button',{name:/Site A/}).filter({visible:true}).first()).toBeVisible();
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Relay Sheet'}).getByText('12 Nov 2026')).toBeVisible();
  await page.getByRole('button',{name:'Filters'}).click();
  await page.getByLabel('Last Ordered',{exact:true}).selectOption('history');
  // Start export and keep its mapping read in flight.
  exportBlocked = true;
  await page.getByRole('button',{name:'Export',exact:true}).click();
  await expect.poll(()=>!!releaseExport).toBe(true);
  const downloads=[]; page.on('download', d=>downloads.push(d));
  historyMode = 'delay';
  await page.getByRole('button',{name:/Site A/}).filter({visible:true}).first().click();
  await page.getByText('Site B',{exact:true}).filter({visible:true}).click();
  await page.getByText('Site A',{exact:true}).filter({visible:true}).last().click();
  await page.getByTitle('Close').filter({visible:true}).first().click();
  await expect(page.getByText('Loading Last Ordered for the selected sites…')).toBeVisible();
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeDisabled();
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Relay Sheet'})).toHaveCount(0);
  releaseExport(); exportBlocked = false;
  await page.waitForTimeout(250);
  assert.equal(downloads.length,0);
  await expect.poll(()=>delayedHistory.length).toBe(2);
  historyMode = 'error'; delayedHistory[1]();
  await expect(page.getByText('Last Ordered is unavailable; filtered results cannot be shown.')).toBeVisible();
  await expect(page.getByRole('button',{name:'Export',exact:true})).toBeDisabled();
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Relay Sheet'})).toHaveCount(0);
  historyMode = 'normal';
  delayedHistory[0](); // The obsolete A+B response arrives after the B-only failure.
  await page.waitForTimeout(200);
  await expect(page.getByText('Last Ordered is unavailable; filtered results cannot be shown.')).toBeVisible();
  await page.getByRole('button',{name:'Show items without Last Ordered filters or sorting'}).click();
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Relay Sheet'})).toBeVisible();
  await page.getByRole('button',{name:'Retry',exact:true}).click();
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Control Pillow'}).getByText('10 Oct 2026')).toBeVisible();
  await page.getByLabel('Last Ordered',{exact:true}).selectOption('history');
  await expect(page.locator('table:visible').getByRole('row').filter({hasText:'Relay Sheet'})).toHaveCount(0);
  assert.equal(downloads.length,0);
  console.log('PASS delayed site switch, cancelled export, fail-closed history filter, retry');
} finally { await browser.close(); }

