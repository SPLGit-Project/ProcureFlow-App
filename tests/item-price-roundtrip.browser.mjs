import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(resolve('package.json'));
const { chromium, expect } = require('@playwright/test');
const xlsx = require('xlsx');
const app = process.env.PROCUREFLOW_FIXTURE_URL || 'https://127.0.0.1:4359';
const api = 'https://procureflow-test.invalid';
const output = new URL('./fixture-output/', import.meta.url);
await mkdir(output, { recursive: true });
if (!process.env.PROCUREFLOW_TAILWIND_FIXTURE) throw new Error('Set PROCUREFLOW_TAILWIND_FIXTURE to a local Tailwind fixture');
const tailwind = await readFile(process.env.PROCUREFLOW_TAILWIND_FIXTURE, 'utf8');

const alpha = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const alphaAlias = 'aaaabb88-6677-4aaa-8aaa-aaaaaaaaaaaa';
const beta = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const items = [
  { id: 'item-sheet', name: 'Relay Sheet', sku: 'SPL-SHEET', supplier_id: alpha, category: 'Sheeting', item_pool: 'Rental', item_catalog: 'Fixture', item_type: 'Fixture', upq: 9, uom: 'Each', description: 'Relay Sheet', unit_price: 99, default_order_multiple: 5, active_flag: true, specs: {priceOptions:[{id:'standard',label:'Standard',price:99,isDefault:true},{id:'special',label:'Special',price:3.25}]}  },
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

const secondPage = [
  snap('new-alpha-sheet', alphaAlias, 'A-SHEET', 'Relay Sheet', 24, { customer: 'SPL-SHEET', price: null }),
];
const headers = {
  'Access-Control-Allow-Origin': app,
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type, prefer, x-client-info, accept-profile, range, range-unit',
  'Access-Control-Allow-Methods': 'GET, OPTIONS, POST, HEAD',
};
const snapshotReads = [];
const mappingCursors = [];
const deniedWrites = []; const patches = [];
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
      roleIds: ['TEST_CARTON'], siteIds: ['site-test'], permissions: ['view_dashboard', 'view_items', 'view_reports', 'create_request', 'manage_items'],
      preferences: { featureUpdatesHidden: true },
    }));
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
    if (url.pathname === '/rest/v1/rpc/expire_stale_reservations') return route.fulfill({ headers, json: { cancelled_count: 0, cancelled_items: [] } });
    if (request.method() === 'PATCH' && url.pathname === '/rest/v1/items') {
      const patch = request.postDataJSON(); patches.push(patch);
      Object.assign(items[0], patch);
      return route.fulfill({ headers: {...headers, 'content-range': '0-0/1'}, json: [{id: items[0].id, unit_price: items[0].unit_price}] });
    }
    if (!['GET', 'HEAD'].includes(request.method()) && url.pathname !== '/rest/v1/rpc/get_supplier_stock_allocations') {
      deniedWrites.push({ method: request.method(), path: url.pathname });
      return route.fulfill({ status: 403, headers, json: { message: 'Fixture writes unavailable' } });
    }
    let data = [];
    const table = url.pathname.split('/').pop();
    if (table === 'items') data = items;
    if (table === 'sites') data = [{id:'site-test',name:'Fixture Site',active_flag:true}];
    if (table === 'suppliers') data = suppliers;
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
      data = offset === 0 ? [...firstPage.filter(s => s.id !== 'old-alpha-sheet'), ...secondPage] : [];
    }
    return route.fulfill({ headers, json: data });
  });

  page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto(app + '/item-catalogue');
  await expect(page.getByText('Relay Sheet').locator('visible=true').first()).toBeVisible();
  await page.getByTitle('Edit item').locator('visible=true').first().click();
  await expect(page.getByRole('button', {name:'Next Step'})).toBeVisible();
  await page.locator('textarea').first().fill('Relay Sheet synthetic'); items[0].unit_price = 12.5;
  for (let i=0;i<5;i++) await page.getByRole('button',{name:'Next Step'}).click();
  await page.getByRole('button',{name:'Save Changes'}).click();
  await expect.poll(() => patches.length).toBe(1);
  assert.equal(Object.hasOwn(patches[0], 'unit_price'), false);
  assert.equal(items[0].unit_price, 12.5);
  assert.equal(patches[0].supplier_id, alpha);
  assert.equal(patches[0].specs.priceOptions.find(x => x.id === 'special').price, 3.25);
  assert.equal(patches[0].specs.priceOptions.find(x => x.id === 'standard').provenance, 'legacy_unverified');
  await page.getByTitle('Edit item').locator('visible=true').first().click();
  await page.getByRole('button',{name:'Next Step'}).click();
  await page.getByRole('button',{name:'Next Step'}).click();
  const priceInput = page.locator('input[type=number]').nth(1);
  await priceInput.fill('19.75');
  for (let i=0;i<3;i++) await page.getByRole('button',{name:'Next Step'}).click();
  await page.getByRole('button',{name:'Save Changes'}).click();
  await expect.poll(() => patches.length).toBe(2);
  assert.equal(patches[1].unit_price, 19.75);
  assert.equal(patches[1].specs.priceOptions.find(x => x.id === 'special').price, 3.25);
  assert.equal(patches[1].specs.priceOptions.find(x => x.id === 'standard').provenance, 'legacy_unverified');
  await page.getByTitle('Edit item').locator('visible=true').first().click();
  await page.getByRole('button',{name:'Next Step'}).click();
  await page.getByRole('button',{name:'Next Step'}).click();
  await expect(page.getByText(/legacy Standard price needs review/i)).toBeVisible();
  await page.locator('input[type=number]').nth(2).fill('21.50');
  for (let i=0;i<3;i++) await page.getByRole('button',{name:'Next Step'}).click();
  await page.getByRole('button',{name:'Save Changes'}).click();
  await expect.poll(() => patches.length).toBe(3);
  assert.equal(patches[2].specs.priceOptions.find(x => x.id === 'standard').provenance, 'explicit');
  assert.equal(patches[2].specs.priceOptions.find(x => x.id === 'standard').price, 21.5);
  console.log('PASS ordinary edit preserves concurrently updated supplier unit price');
} finally { await browser.close(); }









