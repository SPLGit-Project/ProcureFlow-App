import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const report = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const supplier = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const bytes = new TextEncoder().encode('Synthetic workbook');
const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
async function request({ action, token = 'good', allowed = true, hash = sha, changed = false, duplicate = false }) {
  let handler, calls = 0, writes = [], downloads = 0;
  const caller = {
    auth: { getUser: async t => ({ data: { user: t === 'good' ? { id: 'fixture-auth' } : null } }) },
    rpc: async () => ({ data: allowed, error: null }),
  };
  const source = { id: report, detected_supplier_id: supplier, detected_supplier_name: 'Fixture Supplier',
    attachment_name: 'Fixture.xlsx', report_date: '2026-12-14', received_at: '2026-12-14T00:00:00Z',
    storage_path: 'private/fixture' };
  const server = {
    from(table) {
      const query = {
        select() { return query; }, eq() { return query; }, not() { return query; }, ilike() { return query; },
        order() { return query; },
        range: async () => ({ data: [source], error: null }),
        maybeSingle: async () => ({ data: table === 'users' ? { id: 'fixture-user' } : table === 'suppliers' ? { name: 'Fixture Supplier' } : source, error: null }),
        insert: async value => { writes.push(value); return { error: duplicate ? { code: '23505' } : null }; },
      };
      return query;
    },
    storage: { from: () => ({ download: async () => { downloads++; return { data: new Blob([changed ? 'changed workbook' : bytes]), error: null }; } }) },
  };
  const oldDeno = globalThis.Deno;
  globalThis.Deno = { serve: fn => { handler = fn; }, env: { get: () => 'fixture' } };
  globalThis.sourceReviewFixture = () => calls++ === 0 ? caller : server;
  const hooks = registerHooks({ resolve(specifier, context, next) {
    return specifier.startsWith('jsr:@supabase/')
      ? { url: 'data:text/javascript,export const createClient = (...args) => globalThis.sourceReviewFixture(...args)', shortCircuit: true }
      : next(specifier, context);
  }});
  try {
    await import('../supabase/functions/review-supplier-source-report/index.ts?' + crypto.randomUUID());
    const response = await handler(new Request('https://fixture.invalid', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify({ action, report_id: report, digest: hash }),
    }));
    return { response, downloads, writes };
  } finally { hooks.deregister(); globalThis.Deno = oldDeno; delete globalThis.sourceReviewFixture; }
}
test('review and registration require an authenticated approved administrator', async () => {
  for (const options of [{ token: 'invalid' }, { allowed: false }]) {
    const result = await request({ ...options, action: 'inspect' });
    assert.ok([401,403].includes(result.response.status));
    assert.equal(result.downloads, 0); assert.equal(result.writes.length, 0);
  }
});
test('inspection returns the exact file without registering it', async () => {
  const result = await request({ action: 'inspect' });
  assert.equal(result.response.status, 200);
  assert.deepEqual(new Uint8Array(await result.response.arrayBuffer()), bytes);
  assert.equal(result.writes.length, 0);
});
test('publication records the actual administrator and reviewed bytes', async () => {
  const result = await request({ action: 'publish' });
  assert.equal(result.response.status, 200); assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0].reviewed_by, 'fixture-user'); assert.equal(result.writes[0].content_sha256, sha);
  assert.equal(result.writes[0].id, report); assert.equal(result.writes[0].supplier_id, supplier);
});
test('changed files or duplicate publication are not registered', async () => {
  const changed = await request({ action: 'publish', changed: true });
  assert.equal(changed.response.status, 409); assert.equal(changed.writes.length, 0);
  const duplicate = await request({ action: 'publish', duplicate: true });
  assert.equal(duplicate.response.status, 409);
});
test('candidate list excludes mail and storage paths', async () => {
  const result = await request({ action: 'list' });
  assert.equal(result.response.status, 200);
  const data = await result.response.json();
  assert.equal(data.reports.length, 1);
  assert.equal('storage_path' in data.reports[0], false);
  assert.equal('message_id' in data.reports[0], false);
  assert.equal(result.downloads, 0);
});
