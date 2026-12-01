import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Deliberately synthetic; refuse non-local app URLs and abort every external route.
const rootUrl = new URL(process.env.PF_TEST_URL || 'https://127.0.0.1:3108');
assert.ok(['127.0.0.1', 'localhost'].includes(rootUrl.hostname));
const root = rootUrl.origin;
const A = '11111111-1111-4111-8111-000000000001';
const B = '11111111-1111-4111-8111-000000000002';
const target = '11111111-1111-4111-8111-000000000010';
const display = 'SYNTHETIC-TRACK-01';
const browser = await chromium.launch({
  executablePath: process.env.PF_CHROMIUM_PATH,
  args: ['--no-sandbox', '--disable-gpu'],
});
let status = 'PENDING_APPROVAL';
let mutationAttempts = 0;
let listCalls = 0;
let detailCalls = 0;
const summary = () => ({
  id: target, display_id: display, site_id: A, site_name: 'Synthetic Site A',
  request_date: '2026-11-30T00:00:00Z', status,
});

async function mockedContext(assignedSite, email, permissions = ['view_dashboard', 'view_all_requests']) {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await ctx.addInitScript(({ assignedSite, email, permissions }) => {
    localStorage.setItem('activeSiteIds', JSON.stringify([assignedSite]));
    localStorage.setItem('pf_test_user', JSON.stringify({
      id: email, name: 'Synthetic Reader', email, role: 'synthetic_reader',
      avatar: 'SR', preferences: { featureUpdatesHidden: true }, permissions, siteIds: [assignedSite],
    }));
  }, { assignedSite, email, permissions });
  await ctx.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === root) return route.continue();
    if (url.origin !== 'https://procureflow-test.invalid') return route.abort();
    const path = url.pathname;
    if (path === '/rest/v1/rpc/get_site_request_tracking_v1') {
      const input = request.postDataJSON();
      if (input.p_request_id) {
        detailCalls++;
        assert.equal(input.p_request_id, target);
        assert.equal(input.p_site_ids, null);
        return route.fulfill({ status: 200, json: assignedSite === A && status !== 'ACTIVE' ? [summary()] : [] });
      }
      listCalls++;
      assert.deepEqual(input.p_site_ids, [assignedSite]);
      assert.equal(input.p_offset, 0);
      return route.fulfill({ status: 200, json: assignedSite === A && status !== 'ACTIVE' ? [summary()] : [] });
    }
    if (path === '/rest/v1/po_requests' && request.method() === 'GET' && status === 'ACTIVE'
        && assignedSite === A && url.searchParams.get('site_id')?.includes(A)) {
      return route.fulfill({ status: 200, json: [{
        ...summary(), requester_id: 'another-user', requester: { name: 'Synthetic Creator' },
        supplier: { name: 'Synthetic Supplier' }, site: { name: 'Synthetic Site A' },
        total_amount: 12, lines: [], approvals: [], deliveries: [],
      }] });
    }
    if (path === '/rest/v1/sites') return route.fulfill({ status: 200, json: [
      { id: A, name: 'Synthetic Site A' }, { id: B, name: 'Synthetic Site B' },
    ] });
    if (['POST', 'PATCH', 'DELETE', 'PUT'].includes(request.method())
      && /^\/rest\/v1\/(po_requests|po_approvals|notification)/.test(path)) mutationAttempts++;
    return route.fulfill({ status: 200, json: [] });
  });
  return ctx;
}

try {
  const ctx = await mockedContext(A, 'reader@example.invalid');
  const page = await ctx.newPage();
  await page.goto(root + '/requests');
  const tracking = page.getByRole('region', { name: 'Site request tracking' });
  await tracking.getByRole('link', { name: display }).click();
  const detail = page.getByRole('region', { name: 'Read-only purchase request' });
  await detail.getByRole('heading', { name: display }).waitFor();
  await detail.getByText('Pending approval', { exact: true }).waitFor();
  assert.ok(listCalls > 0 && detailCalls > 0);
  assert.equal(await page.getByRole('button', { name: /^(approve|reject|edit|cancel)$/i }).count(), 0);

  status = 'ESCALATED';
  await page.reload();
  await detail.getByText('Escalated', { exact: true }).waitFor();
  await page.goto(root + '/active-requests');
  await page.waitForSelector('#root:not(:empty)');
  assert.equal(await page.getByRole('region', { name: 'Site request tracking' }).count(), 0);

  // Status rolls into the existing full operational list rather than leaving a duplicate.
  status = 'ACTIVE';
  await page.goto(root + '/requests');
  await page.getByText(display, { exact: true }).first().waitFor();
  assert.equal(await tracking.getByRole('link', { name: display }).count(), 0);
  await page.goto(root + '/requests/' + target);
  await page.getByText(display, { exact: true }).first().waitFor();
  assert.equal(await detail.count(), 0);
  await ctx.close();

  // Other site cannot open a guessed/direct bookmark and gets no action affordance.
  status = 'PENDING_APPROVAL';
  const otherCtx = await mockedContext(B, 'outsider@example.invalid');
  const other = await otherCtx.newPage();
  await other.goto(root + '/requests/' + target);
  await other.getByText('PO Not Found', { exact: true }).waitFor();
  assert.equal(await other.getByText(display, { exact: true }).count(), 0);
  assert.equal(mutationAttempts, 0);
  await otherCtx.close();

  const beforeLimited = detailCalls;
  const limitedCtx = await mockedContext(A, 'limited@example.invalid', [
    'view_dashboard', 'view_active_requests', 'view_completed_requests',
  ]);
  const limited = await limitedCtx.newPage();
  await limited.goto(root + '/requests/' + target);
  await limited.getByText('PO Not Found', { exact: true }).waitFor();
  assert.equal(detailCalls, beforeLimited, 'post-approval-only role must not enter pending tracker');
  await limitedCtx.close();
  console.log('Synthetic browser passed: list, deep link, restricted detail, escalation and active transition, other-site denial, no writes.');
} finally {
  await browser.close();
}
