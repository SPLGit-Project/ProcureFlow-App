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
  { id: 'item-sheet', name: 'Relay Sheet', sku: 'SPL-SHEET', supplier_id: alpha, category: 'Sheeting', upq: 9, unit_price: 99, default_order_multiple: 5, active_flag: true, specs: {priceOptions:[{id:'default',label:'Contract VIP',price:99,isDefault:true},{id:'special',label:'Special',price:3.25}]}  },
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
const deniedWrites = [];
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
      roleIds: ['TEST_CARTON'], siteIds: ['site-test'], permissions: ['view_dashboard', 'view_items', 'view_reports', 'create_request'],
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
  const priceInputs = () => page.locator('input[type=number]');
  const add = page.getByRole('button', {name:'Add to Order'});
  await page.goto(`${app}/create?supplierId=${alpha}&addItemId=item-sheet&qty=7`);
  await expect(add).toBeVisible();
  await expect(priceInputs().nth(0)).toHaveValue('');
  await expect(priceInputs().nth(2)).toHaveValue('7');
  await expect(add).toBeDisabled();
  const option = page.locator('select').filter({has:page.getByRole('option',{name:/Additional app price: Special/})});
  await expect(option.getByRole('option', {name:/Additional app price: Contract VIP/})).toBeAttached();
  await option.selectOption('special');
  await expect(priceInputs().nth(0)).toHaveValue('3.25');
  await expect(add).toBeEnabled();
  await priceInputs().nth(0).fill('0'); await expect(add).toBeEnabled();
  await priceInputs().nth(0).fill('2.55'); await expect(add).toBeEnabled();
  await add.click();
  await expect(page.getByText('$17.85',{exact:true}).first()).toBeVisible();

  // Reset client-only drafts and test supplier B does not expose A's app price.
  await page.evaluate(() => localStorage.clear());
  await page.goto(`${app}/create?supplierId=${beta}&addItemId=item-sheet&qty=7`);
  await expect(page.getByText('Relay Sheet').first()).toBeVisible();
  await expect(page.getByText('$32.20',{exact:true}).first()).toBeVisible();
  await page.locator('div.group').filter({hasText:'Relay Sheet'}).first().click();
  await expect(add).toBeVisible();
  await expect(page.getByText('Additional app price: Special')).toHaveCount(0);
  await expect(priceInputs().nth(0)).toHaveValue('4.6');

  // A genuine supplier zero is known and may be added; it is not missing.
  await page.evaluate(() => localStorage.clear());
  secondPage[0].sell_price=0;
  await page.goto(`${app}/create?supplierId=${alpha}&addItemId=item-sheet&qty=7`);
  await expect(page.getByText('Relay Sheet').first()).toBeVisible();
  await expect(add).toHaveCount(0);
  await expect(page.getByText('$0.00',{exact:true}).first()).toBeVisible();

  // Historical Standard has unknown provenance, so it is held for review
  // rather than silently offered as a $10 variation after ingestion.
  await page.evaluate(() => localStorage.clear());
  items[0].unit_price = 20;
  items[0].specs.priceOptions = [
    {id:'standard', label:'Standard', price:10, isDefault:true},
    {id:'special', label:'Special', price:3.25},
  ];
  secondPage[0].sell_price = 20;
  await page.goto(`${app}/create?supplierId=${alpha}&addItemId=item-sheet&qty=7`);
  await expect(page.getByText('$140.00',{exact:true}).first()).toBeVisible();
  await page.locator('div.group').filter({hasText:'Relay Sheet'}).first().click();
  await expect(priceInputs().nth(0)).toHaveValue('20');
  await expect(page.getByRole('option',{name:/Additional app price: Standard/})).toHaveCount(0);
  await expect(page.getByRole('option',{name:/Legacy price needs review: Standard/})).toBeDisabled();
  await expect(page.getByRole('option',{name:/Additional app price: Special/})).toHaveCount(1);
  assert.deepEqual(pageErrors,[]);
  assert.ok(deniedWrites.every(x=>x.path === '/rest/v1/users'));
  console.log('PASS missing vs zero, qty, option isolation, custom prices; no requests submitted');
} finally { await browser.close(); }




