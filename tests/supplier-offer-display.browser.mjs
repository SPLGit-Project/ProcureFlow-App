import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve, join, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(resolve('package.json'));
const { chromium, expect } = require('@playwright/test');
const xlsx = require('xlsx');
const app = process.env.PROCUREFLOW_FIXTURE_URL || 'https://127.0.0.1:4361';
const api = 'https://procureflow-test.invalid';
const output = pathToFileURL(join(tmpdir(), 'procureflow-supplier-offer-fixture') + sep);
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
  snap('raw-conflict-b', beta, 'SPL-OTHER', 'Raw Conflict', 75, { source: 'RAW-CONFLICT', price: 5 }),
  snap('raw-zero', beta, 'SPL-ZERO', 'Zero Price', 4, { source: 'RAW-ZERO', price: 0 }),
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
      roleIds: ['TEST_CARTON'], siteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'], permissions: ['view_dashboard', 'view_items', 'view_reports', 'create_request'],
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
    if (url.pathname === '/rest/v1/rpc/get_catalogue_last_ordered') return route.fulfill({headers, json: {'item-sheet':'2026-11-12'}});
    if (url.pathname === '/rest/v1/rpc/expire_stale_reservations') return route.fulfill({ headers, json: { cancelled_count: 0, cancelled_items: [] } });
    if (!['GET', 'HEAD'].includes(request.method()) && url.pathname !== '/rest/v1/rpc/get_supplier_stock_allocations') {
      deniedWrites.push({ method: request.method(), path: url.pathname });
      return route.fulfill({ status: 403, headers, json: { message: 'Fixture writes unavailable' } });
    }
    let data = [];
    const table = url.pathname.split('/').pop();
    if (table === 'items') data = items;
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
      data = offset === 0 ? firstPage : offset === 1000 ? secondPage : [];
    }
    return route.fulfill({ headers, json: data });
  });

  page = await context.newPage();
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(`${app}/item-catalogue`);
  const flatRow = page.locator('table:visible').getByRole('row').filter({ hasText: 'Relay Sheet' });
  await expect(flatRow.getByText('Alpha Supplies: 24', { exact: true })).toBeVisible();
  await expect(flatRow.getByText('Beta Textiles: 12', { exact: true })).toBeVisible();
  await expect(page.locator('table:visible').getByRole('columnheader', { name: 'Carton Size' })).toBeVisible();
  const exportButton = page.getByRole('button', { name: 'Export', exact: true });
  const [xlsxDownload] = await Promise.all([page.waitForEvent('download'), exportButton.click()]);
  const xlsxPath = new URL('item-catalogue.xlsx', output);
  await xlsxDownload.saveAs(fileURLToPath(xlsxPath));
  const workbook = xlsx.read(await readFile(xlsxPath));
  assert.deepEqual(workbook.SheetNames, ['Item Catalogue']);
  const sheet = workbook.Sheets['Item Catalogue'];
  assert.equal(sheet.C1.v, 'Supplier');
  const catalogueRows = xlsx.utils.sheet_to_json(sheet, { defval: '' });
  assert.deepEqual(catalogueRows.map(row => [row.SKU, row.Supplier, row['Carton Size'], row.UPQ]), [
    ['SPL-SHEET', 'Alpha Supplies', 24, 9],
    ['SPL-SHEET', 'Beta Textiles', 12, 9],
    ['SPL-PILLOW', 'Beta Textiles', '', 55],
    ['SPL-TOWEL', 'No supplier assigned', '', 57],
  ]);
  assert.deepEqual(catalogueRows.map(row => [row.Supplier, row['Unit Price'], row['Unit Price Source']]), [
    ['Alpha Supplies', 3.2, 'Supplier stock report'],
    ['Beta Textiles', 4.6, 'Supplier stock report'],
    ['Beta Textiles', '', ''],
    ['No supplier assigned', '', ''],
  ]);
  await page.getByRole('button', { name: 'By supplier' }).click();
  await page.getByRole('button', { name: /Alpha Supplies/ }).click();
  const alphaGroup = page.locator('table:visible tbody').filter({ hasText: 'Alpha Supplies' });
  await expect(alphaGroup.getByRole('cell', { name: '24', exact: true })).toBeVisible();
  await expect(alphaGroup.getByText('$3.20', {exact:true})).toBeVisible();
  await page.getByRole('button', { name: /Beta Textiles/ }).click();
  const betaGroup = page.locator('table:visible tbody').filter({ hasText: 'Beta Textiles' });
  await expect(betaGroup.getByRole('cell', { name: '12', exact: true })).toBeVisible();
  await expect(betaGroup.getByText('$4.60', {exact:true})).toBeVisible();
  await expect(betaGroup.getByText('Price unavailable', {exact:true})).toBeVisible();
  await page.getByRole('button', {name:/No supplier assigned/}).click();
  const unassigned = page.locator('table:visible tbody').filter({hasText:'No supplier assigned'});
  await expect(unassigned.getByText('Price unavailable', {exact:true})).toBeVisible();
  await page.screenshot({ path: fileURLToPath(new URL('catalogue-desktop.png', output)) });
  await page.setViewportSize({ width: 390, height: 900 });
  await expect(page.getByText('$3.20', {exact:true}).filter({visible:true})).toBeVisible();
  const mobileTab = page.getByRole('group', { name: 'Catalogue layout' }).getByRole('button', { name: 'Flat list' });
  await mobileTab.click();
  await expect(page.getByText('Alpha Supplies: 24', { exact: true }).filter({ visible: true })).toBeVisible();
  await page.screenshot({ path: fileURLToPath(new URL('catalogue-mobile.png', output)) });

  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${app}/supplier-stock`);
  const stockSheet = page.getByRole('row').filter({ hasText: 'Relay Sheet' }).filter({ hasText: 'Alpha Supplies' });
  await expect(stockSheet.getByText('Carton Size: 24', { exact: true })).toBeVisible();
  await expect(stockSheet.getByText('160', { exact: true }).first()).toBeVisible();
  await expect(stockSheet.getByText('$3.20', {exact:true})).toBeVisible();
  await expect(page.getByRole('row').filter({hasText:'Control Pillow'}).getByText('Price unavailable',{exact:true})).toBeVisible();
  await expect(page.getByRole('row').filter({hasText:'Raw Conflict'}).getByText('Price unavailable',{exact:true})).toBeVisible();
  await expect(page.getByRole('row').filter({hasText:'Zero Price'}).getByText('$0.00',{exact:true})).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Raw Loose' }).getByText('Carton Size: 1', { exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Raw Large' }).getByText('Carton Size: 50', { exact: true })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Raw Conflict' }).getByText('Carton Size: —', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Grid', exact: true }).click();
  await expect(page.getByText('Carton Size: 24', { exact: true })).toBeVisible();
  await expect(page.getByText('Price unavailable',{exact:true}).filter({visible:true}).first()).toBeVisible();
  await page.setViewportSize({width:390,height:900});
  await expect(page.getByText('Price unavailable',{exact:true}).filter({visible:true}).first()).toBeVisible();
  await expect(page.getByText('$0.00',{exact:true}).filter({visible:true}).first()).toBeVisible();
  await page.setViewportSize({width:1440,height:1000});
  await page.getByRole('button', { name: 'Compare Prices' }).click();
  const comparison = page.getByRole('row').filter({ hasText: 'Relay Sheet' }).filter({ has: page.getByRole('button', { name: 'View Offers' }) });
  await comparison.getByRole('button', { name: 'View Offers' }).click();
  await expect(page.getByText('Carton Size: 24', { exact: true })).toBeVisible();
  await expect(page.getByText('Carton Size: 12', { exact: true })).toBeVisible();
  await page.screenshot({ path: fileURLToPath(new URL('supplier-stock-comparison.png', output)) });

  await page.goto(`${app}/reports`);
  await page.getByRole('button', { name: 'Supplier Available Inventory' }).click();
  await page.getByRole('button', { name: 'Run Report', exact: true }).click();
  await page.getByRole('button', { name: 'Raw Data', exact: true }).click();
  const reportTable = page.locator('table:visible').filter({ has: page.getByRole('columnheader', { name: 'Carton Size' }) });
  const reportAlpha = reportTable.getByRole('row').filter({ hasText: 'A-SHEET' });
  await expect(reportAlpha.getByRole('cell', { name: '24', exact: true })).toBeVisible();
  await expect(reportAlpha.getByRole('cell', { name: '80', exact: true })).toBeVisible();
  await expect(reportTable.getByRole('row').filter({ hasText: 'RAW-LARGE' }).getByRole('cell', { name: '50', exact: true })).toBeVisible();
  await page.screenshot({ path: fileURLToPath(new URL('available-supplier-inventory.png', output)) });
  const [csvDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  const csvPath = new URL('available-supplier-inventory.csv', output);
  await csvDownload.saveAs(fileURLToPath(csvPath));
  const csvRows = (await readFile(csvPath, 'utf8')).trim().split('\n').map(line => line.slice(1, -1).split('","'));
  const [columnNames, ...inventoryRows] = csvRows;
  const skuColumn = columnNames.indexOf('Supplier SKU');
  const priceColumn = columnNames.indexOf('Sell Price');
  const valueColumn = columnNames.indexOf('Total Value');
  const bySku = Object.fromEntries(inventoryRows.map(row => [row[skuColumn], row]));
  assert.equal(bySku['B-PILLOW'][priceColumn], '');
  assert.equal(bySku['B-PILLOW'][valueColumn], '');
  assert.equal(bySku['RAW-ZERO'][priceColumn], '0');
  assert.equal(bySku['RAW-CONFLICT'][priceColumn], '');
  const cartonColumn = columnNames.indexOf('Carton Size');
  assert.ok(cartonColumn >= 0);
  const result = Object.fromEntries(inventoryRows.map(row => [row[skuColumn], row[cartonColumn]]));
  for (const [sku, carton] of Object.entries({ 'A-SHEET': '24', 'B-SHEET': '12', 'B-PILLOW': '', 'RAW-LOOSE': '1', 'RAW-LARGE': '50', 'RAW-CONFLICT': '' })) {
    assert.equal(result[sku], carton, sku);
  }
  await page.getByRole('button', { name: 'Dynamic Stock & Reservations' }).click();
  const rawData = page.getByRole('button', { name: 'Raw Data', exact: true });
  if (await rawData.isVisible()) await rawData.click();
  const reservationsTable = page.locator('table:visible').filter({ has: page.getByRole('columnheader', { name: 'Carton Size' }) });
  await expect(reservationsTable.getByRole('row').filter({ hasText: 'A-SHEET' }).getByRole('cell', { name: '24', exact: true })).toBeVisible();
  await expect(reservationsTable.getByRole('row').filter({ hasText: 'B-SHEET' }).getByRole('cell', { name: '12', exact: true })).toBeVisible();
  const [reservationDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  const reservationPath = new URL('dynamic-stock-and-reservations.csv', output);
  await reservationDownload.saveAs(fileURLToPath(reservationPath));
  const [reservationColumns, ...reservationRows] = (await readFile(reservationPath, 'utf8')).trim().split('\n').map(line => line.slice(1, -1).split('","'));
  const reservationSkuColumn = reservationColumns.indexOf('Supplier SKU');
  const reservationCartonColumn = reservationColumns.indexOf('Carton Size');
  const reservations = Object.fromEntries(reservationRows.map(row => [row[reservationSkuColumn], row[reservationCartonColumn]]));
  assert.equal(reservations['A-SHEET'], '24');
  assert.equal(reservations['B-SHEET'], '12');
  assert.equal(reservations['B-PILLOW'], '');
  // Reload with a genuine zero supplier offer and inspect the actual XLSX.
  firstPage.find(row => row.id === 'beta-pillow').sell_price = 0;
  await page.goto(app + '/item-catalogue');
  const [zeroDownload] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', {name:'Export', exact:true}).click()]);
  const zeroPath = new URL('zero-price.xlsx', output);
  await zeroDownload.saveAs(fileURLToPath(zeroPath));
  const zeroWorkbook = xlsx.read(await readFile(zeroPath));
  const zeroRows = xlsx.utils.sheet_to_json(zeroWorkbook.Sheets['Item Catalogue'], {defval:''});
  assert.equal(zeroRows.find(row => row.SKU === 'SPL-PILLOW')['Unit Price'], 0);
  assert.ok(snapshotReads.includes(1000));
  assert.ok(mappingCursors.includes('gt.mapping-001'));
  assert.deepEqual(deniedWrites, []);
  assert.deepEqual(pageErrors, []);
  const summary = { synthetic: true, snapshotReads, mappingCursors, catalogue: catalogueRows.map(row => [row.SKU, row.Supplier, row['Carton Size'], row.UPQ]), inventory: result, reservations };
  await writeFile(new URL('result.json', output), JSON.stringify(summary, null, 2) + '\n');
  console.log(summary);
} catch (error) {
  console.error({ pageErrors, deniedWrites, snapshotReads, mappingCursors });
  if (page) await writeFile(new URL('failed-page.txt', output), await page.locator('body').innerText());
  throw error;
} finally {
  await browser.close();
}
