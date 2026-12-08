import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const app = new URL(process.env.PF_TEST_URL || 'https://127.0.0.1:41982');
assert.ok(['127.0.0.1', 'localhost'].includes(app.hostname), 'Use only a disposable local frontend');
const fixture = 'https://app-supabase-fixture.invalid';
const account = '11111111-1111-4111-8111-100000000001';
const profile = '11111111-1111-4111-8111-100000000002';
const site = '11111111-1111-4111-8111-100000000003';
const email = 'synthetic-resume@splservices.com.au';
const browser = await chromium.launch({
  executablePath: process.env.PF_CHROMIUM_PATH,
  args: ['--no-sandbox', '--disable-gpu'],
});
let savedTheme;
let profileReads = 0;
let profileThemeWrites = 0;
let accountThemeWrites = 0;
let rejectTheme = false;
const user = () => ({
  id: account, aud: 'authenticated', role: 'authenticated', email,
  created_at: '2026-01-01T00:00:00Z', last_sign_in_at: '2026-12-08T00:00:00Z',
  app_metadata: { provider: 'azure', providers: ['azure'] },
  user_metadata: { full_name: 'Synthetic Session', featureUpdatesHidden: true, ...(savedTheme ? { procureflowTheme: savedTheme } : {}) },
});
const accessToken = [ { alg: 'HS256', typ: 'JWT' }, {
  sub: account, aud: 'authenticated', role: 'authenticated', email, exp: Math.floor(Date.now() / 1000) + 3600,
} ].map(value => Buffer.from(JSON.stringify(value)).toString('base64url')).concat('fixture-signature').join('.');
const profileRow = {
  id: profile, auth_user_id: account, email, name: 'Synthetic Session', role_id: 'SITE_USER', status: 'APPROVED', site_ids: [site],
  user_roles: [], preferences: { theme: 'light', activeSiteIds: [site] },
};
const cors = {
  'access-control-allow-origin': app.origin,
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,HEAD,DELETE,OPTIONS',
  'access-control-allow-headers': '*',
};

async function openTab(ctx) {
  const page = await ctx.newPage();
  await page.goto(new URL('/procurement/dashboard', app).href, { waitUntil: 'domcontentloaded' });
  try {
    await page.getByRole('link', { name: 'Supplier Stock', exact: true }).first().waitFor({ timeout: 7000 });
  } catch (error) {
    throw new Error('Authenticated workspace never became ready (profile reads: ' + profileReads + '). ' + error.message);
  }
  return page;
}

async function newContext() {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
  await ctx.addInitScript(({ authUser, accessToken, site }) => {
    const key = 'sb-app-supabase-fixture-auth-token';
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({
        ...{ access_token: accessToken, refresh_token: 'fixture-refresh', token_type: 'bearer', expires_in: 3600 },
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: authUser,
      }));
    }
    if (!localStorage.getItem('activeSiteIds')) localStorage.setItem('activeSiteIds', JSON.stringify([site]));
  }, { authUser: user(), accessToken, site });
  await ctx.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === app.origin) return route.continue();
    if (url.origin !== fixture) return route.abort();
    const respond = (json, status = 200) => route.fulfill({ status, headers: cors, ...(status !== 204 ? { json } : {}) });
    if (request.method() === 'OPTIONS') return respond(null, 204);
    if (url.pathname === '/auth/v1/user') {
      if (request.method() === 'PUT') {
        const body = request.postDataJSON();
        if (body?.data?.procureflowTheme) {
          if (rejectTheme) return respond({ msg: 'Simulated connection failure' }, 500);
          savedTheme = body.data.procureflowTheme;
          accountThemeWrites++;
        }
      }
      return respond(user());
    }
    if (url.pathname === '/rest/v1/users') {
      if (request.method() === 'PATCH') {
        if (request.postDataJSON()?.preferences?.theme) profileThemeWrites++;
        return respond(null, 204); // RLS on the legacy profile returns zero affected rows.
      }
      if (url.searchParams.has('email')) profileReads++;
      return respond([profileRow]);
    }
    if (url.pathname === '/rest/v1/sites') return respond([{ id: site, name: 'Synthetic Site' }]);
    if (url.pathname === '/rest/v1/roles') return respond([{ id: 'SITE_USER', name: 'Site User', permissions: ['view_dashboard', 'view_all_requests'] }]);
    return respond(request.method() === 'GET' ? [] : null, request.method() === 'GET' ? 200 : 204);
  });
  return ctx;
}

try {
  const ctx = await newContext();
  const tab = await openTab(ctx);
  const reads = profileReads;
  await tab.evaluate(() => {
    let current = 'hidden';
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => current });
    document.dispatchEvent(new Event('visibilitychange'));
    current = 'visible';
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
  await tab.waitForTimeout(400);
  assert.equal(profileReads, reads, 'Returning to a tab must not re-hydrate an already signed-in account');
  assert.ok(await tab.getByRole('link', { name: 'Supplier Stock', exact: true }).first().isVisible());
  console.log('PASS SDK tab resume keeps the shell ready without another profile read');

  await tab.getByTitle(/^(Switch to )?Dark Mode$/i).filter({ visible: true }).first().click();
  await tab.waitForFunction(() => document.documentElement.classList.contains('dark'));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { clearInterval(poll); reject(new Error('Theme was not written to the authenticated account')); }, 2500);
    const poll = setInterval(() => {
      if (savedTheme === 'dark') { clearTimeout(timeout); clearInterval(poll); resolve(); }
    }, 40);
  });
  await tab.reload({ waitUntil: 'domcontentloaded' });
  await tab.getByRole('link', { name: 'Supplier Stock', exact: true }).first().waitFor();
  await tab.waitForFunction(() => document.documentElement.classList.contains('dark'));
  assert.equal(profileThemeWrites, 0);
  assert.equal(accountThemeWrites, 1);

  const anotherBrowser = await newContext();
  const otherTab = await openTab(anotherBrowser);
  await otherTab.waitForFunction(() => document.documentElement.classList.contains('dark'));
  rejectTheme = true;
  await otherTab.getByTitle(/^(Switch to )?Light Mode$/i).filter({ visible: true }).first().click();
  await otherTab.waitForFunction(() => !document.documentElement.classList.contains('dark'));
  await otherTab.reload({ waitUntil: 'domcontentloaded' });
  await otherTab.getByRole('link', { name: 'Supplier Stock', exact: true }).first().waitFor();
  await otherTab.waitForFunction(() => !document.documentElement.classList.contains('dark'));
  assert.equal(savedTheme, 'dark');

  rejectTheme = false;
  await otherTab.reload({ waitUntil: 'domcontentloaded' });
  await otherTab.getByRole('link', { name: 'Supplier Stock', exact: true }).first().waitFor();
  await otherTab.waitForFunction(() => !document.documentElement.classList.contains('dark') &&
    !localStorage.getItem('procureflow:pending-theme:11111111-1111-4111-8111-100000000001'));
  assert.equal(savedTheme, 'light', 'The saved local choice is retried on the next good sign-in');
  const lastBrowser = await newContext();
  const lastTab = await openTab(lastBrowser);
  await lastTab.waitForFunction(() => !document.documentElement.classList.contains('dark'));
  console.log('PASS account theme persists across reload and browser contexts, with a local fallback on failed save');
} finally {
  await browser.close();
}
