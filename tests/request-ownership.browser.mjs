import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const tailwindScript = process.env.PF_TAILWIND_SCRIPT;
assert.ok(tailwindScript, 'Set PF_TAILWIND_SCRIPT to a local copy of the Tailwind script referenced by index.html');
const root = new URL(process.env.PF_TEST_URL || 'https://127.0.0.1:4318');
assert.ok(['localhost', '127.0.0.1'].includes(root.hostname));
const A = '11111111-1111-4111-8111-000000000001';
const B = '11111111-1111-4111-8111-000000000002';
const C = '11111111-1111-4111-8111-000000000003';
const viewer = 'viewer@example.invalid';
const delegate = '11111111-1111-4111-8111-000000000008';
const manager = '11111111-1111-4111-8111-000000000009';
const executive = '11111111-1111-4111-8111-000000000007';
const fixtureSiteNames = { [A]: 'Fixture North', [B]: 'Fixture South', [C]: 'Fixture West' };
const orders = [
  [A, 'Normal fixture', 'PENDING_APPROVAL', null, null],
  [A, 'Escalated fixture', 'ESCALATED', 'obsolete-id', null],
  [A, 'Resolved fixture', 'CLOSED', delegate, null],
  [A, 'Parallel fixture', 'PENDING_APPROVAL', delegate, null],
  [A, 'Transferred fixture', 'PENDING_APPROVAL', delegate, 'INTERMEDIATE'],
  [B, 'Unassigned fixture', 'PENDING_APPROVAL', null, null],
  [C, 'Outside scope fixture', 'PENDING_APPROVAL', null, null],
];
const browser = await chromium.launch({
  executablePath: process.env.PF_CHROMIUM_PATH,
  args: ['--disable-gpu', '--disable-background-networking'],
});

let routeReads = 0;
try {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await context.addInitScript(({ A, B, viewer }) => {
    localStorage.setItem('activeSiteIds', JSON.stringify([A, B]));
    localStorage.setItem('pf_test_user', JSON.stringify({
      id: viewer, name: 'Fixture Viewer', email: viewer, role: 'fixture-reader',
      preferences: { featureUpdatesHidden: true },
      permissions: ['view_dashboard', 'view_all_requests'], siteIds: [A, B],
    }));
  }, { A, B, viewer });
  await context.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === root.origin) return route.continue();
    if (url.href === 'https://cdn.tailwindcss.com/') {
      return route.fulfill({ path: tailwindScript, contentType: 'application/javascript' });
    }
    if (url.origin !== 'https://procureflow-test.invalid') return route.abort();

    const name = url.pathname.split('/').at(-1);
    const siteFilter = url.searchParams.get('site_id') || '';
    if (name === 'sites') {
      return route.fulfill({ json: Object.entries(fixtureSiteNames).map(([id, siteName]) => ({ id, name: siteName })) });
    }
    if (name === 'users') {
      return route.fulfill({ json: [{ id: delegate, name: 'Fixture Delegate', status: 'APPROVED' }] });
    }
    if (name === 'po_requests') {
      assert.equal(request.method(), 'GET');
      assert.ok(!siteFilter.includes(C));
      return route.fulfill({ json: orders.flatMap(([siteId, label, status, assigned, stage], index) =>
        siteFilter.includes(siteId) ? [{
          id: 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(index + 1).padStart(12, '0'),
          display_id: 'FIXTURE-' + index, site_id: siteId, supplier_id: 'fixture-supplier',
          request_date: '2026-12-01', created_at: '2026-12-01', requester_id: viewer,
          total_amount: 20, status, assigned_approver_id: assigned, approval_escalation_stage: stage,
          requester: { name: 'Fixture Viewer' }, site: { name: fixtureSiteNames[siteId] },
          supplier: { name: label }, lines: [], approvals: [], deliveries: [],
        }] : [],
      ) });
    }
    if (name === 'site_approval_workflows') {
      if (siteFilter) {
        assert.ok(siteFilter.includes(A) && siteFilter.includes(B) && !siteFilter.includes(C));
        assert.equal(url.searchParams.get('is_active'), 'eq.true');
        routeReads++;
      }
      return route.fulfill({ json: [{
        site_id: A, is_active: true, approval_manager_id: manager, approval_manager_name: 'Fixture Site Manager',
        escalation_manager_id: executive, escalation_manager_name: 'Fixture Executive',
      }] });
    }
    return route.fulfill({ json: [] });
  });

  const page = await context.newPage();
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(new URL('/requests', root).toString());
  await page.getByRole('columnheader', { name: 'Currently with' }).waitFor();
  const expected = [
    ['Normal fixture', ['Fixture Site Manager']],
    ['Escalated fixture', ['Fixture Executive']],
    ['Resolved fixture', ['No action']],
    ['Parallel fixture', ['Fixture Site Manager', 'Fixture Delegate']],
    ['Transferred fixture', ['Fixture Delegate']],
    ['Unassigned fixture', ['Unassigned']],
  ];
  for (const [label, owners] of expected) {
    const row = page.getByRole('row').filter({ hasText: label });
    for (const owner of owners) await row.getByText(owner, { exact: true }).waitFor();
    if (label === 'Transferred fixture') assert.equal(await row.getByText('Fixture Site Manager').count(), 0);
  }
  assert.equal(await page.getByText('Outside scope fixture', { exact: true }).count(), 0);
  assert.ok(routeReads > 0);

  await page.setViewportSize({ width: 390, height: 844 });
  for (const [label, owners] of expected) {
    const card = page.getByRole('link').filter({ hasText: label });
    await card.getByText('Currently with', { exact: true }).waitFor();
    for (const owner of owners) await card.getByText(owner, { exact: true }).waitFor();
  }
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  console.log('PASS: Requests desktop and mobile show scoped normal, escalated, closed, parallel, transferred and unassigned ownership.');
} finally {
  await browser.close();
}
