import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';
import { createSelfHostServer } from '../../server/index.mjs';
import { createSessionCookieHeader } from '../../server/auth.mjs';
import { verifyHs256Jwt } from '../../server/jwt.mjs';

const ROOT = resolve(process.cwd());
const SESSION_SECRET = 'test-session-secret-32-chars-minimum-0001';
const PGRST_SECRET = 'test-postgrest-jwt-secret-32-chars-min-02';

test('PostgreSQL 17 auth.* GUC shim + RLS isolation + realtime trigger (PGlite)', async () => {
  const db = new PGlite();
  try {
    // 1. Apply auth.* compatibility shim (skip contrib extensions unavailable in WASM PGlite)
    const shimSql = (await readFile(join(ROOT, 'scripts/migration/02_extensions_and_auth_shim.sql'), 'utf8'))
      .replace(/CREATE EXTENSION[^;]+;/gi, '-- skipped in pglite');
    await db.exec(shimSql);

    // 2. Verify PostgREST-style JSON claims GUC resolution
    const userA = '11111111-1111-4111-8111-111111111111';
    const userB = '22222222-2222-4222-8222-222222222222';
    await db.exec(`
      SELECT set_config('request.jwt.claims', '{"sub":"${userA}","email":"alice@splservices.com.au","role":"authenticated"}', false);
    `);
    const res = await db.query(`SELECT auth.uid()::text AS uid, auth.email() AS email, auth.role() AS role`);
    assert.equal(res.rows[0].uid, userA);
    assert.equal(res.rows[0].email, 'alice@splservices.com.au');
    assert.equal(res.rows[0].role, 'authenticated');

    // 3. Create user_notifications table with RLS policy referencing auth.uid() + realtime trigger
    await db.exec(`
      CREATE TABLE public.user_notifications (
        id uuid PRIMARY KEY,
        user_id uuid NOT NULL,
        title text NOT NULL,
        is_read boolean NOT NULL DEFAULT false,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE public.user_notifications ENABLE ROW LEVEL SECURITY;
      CREATE POLICY notif_self_select ON public.user_notifications
        FOR SELECT TO authenticated
        USING (user_id = auth.uid());
      GRANT USAGE ON SCHEMA public TO authenticated;
      GRANT SELECT ON public.user_notifications TO authenticated;
    `);
    const trigSql = await readFile(join(ROOT, 'scripts/migration/04_realtime_notify_trigger.sql'), 'utf8');
    await db.exec(trigSql);

    // 4. Verify trigger fires pg_notify on insert
    const received = [];
    await db.listen('procureflow_notifications', (payload) => {
      received.push(JSON.parse(payload));
    });
    await db.exec(`
      INSERT INTO public.user_notifications (id, user_id, title)
      VALUES
        ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '${userA}', 'PO Approved for Alice'),
        ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '${userB}', 'PO Pending for Bob');
    `);
    assert.equal(received.length, 2);
    assert.equal(received[0].user_id, userA);
    assert.equal(received[0].title, 'PO Approved for Alice');

    // 5. Verify RLS isolates Alice from Bob when switched to authenticated role
    await db.exec(`
      SET ROLE authenticated;
      SELECT set_config('request.jwt.claims', '{"sub":"${userA}","email":"alice@splservices.com.au","role":"authenticated"}', false);
    `);
    const aliceRows = await db.query(`SELECT id, user_id, title FROM public.user_notifications`);
    assert.equal(aliceRows.rows.length, 1);
    assert.equal(aliceRows.rows[0].user_id, userA);
    await db.exec(`RESET ROLE;`);
  } finally {
    await db.close();
  }
});

test('sanitize_supabase_schema.py strips Supabase-only DDL while preserving app objects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pf-san-'));
  try {
    const rawPath = join(dir, 'raw.sql');
    const cleanPath = join(dir, 'clean.sql');
    await writeFile(
      rawPath,
      [
        'CREATE EXTENSION IF NOT EXISTS pg_cron WITH SCHEMA pg_catalog;',
        'CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA public;',
        'CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;',
        'ALTER PUBLICATION supabase_realtime ADD TABLE public.user_notifications;',
        'GRANT ALL ON TABLE public.po_requests TO supabase_admin;',
        'CREATE TABLE public.po_requests (id uuid PRIMARY KEY);',
        'CREATE POLICY po_read ON public.po_requests FOR SELECT TO authenticated USING (auth.uid() IS NOT NULL);',
      ].join('\n'),
      'utf8'
    );
    execFileSync('python', [join(ROOT, 'scripts/migration/sanitize_supabase_schema.py'), rawPath, cleanPath]);
    const cleaned = await readFile(cleanPath, 'utf8');
    assert.match(cleaned, /-- \[stripped-supabase\] CREATE EXTENSION IF NOT EXISTS pg_cron/);
    assert.match(cleaned, /-- \[stripped-supabase\] CREATE EXTENSION IF NOT EXISTS pg_net/);
    assert.match(cleaned, /-- \[stripped-supabase\] ALTER PUBLICATION supabase_realtime/);
    assert.match(cleaned, /^CREATE TABLE public\.po_requests/m);
    assert.match(cleaned, /^CREATE POLICY po_read/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Self-Host Node BFF: /healthz, Auth, PostgREST JWT proxy, Storage, SSE & retired azure-db-proxy', async () => {
  const tmpDir = await mkdtemp(join(tmpdir(), 'pf-bff-'));
  const distDir = join(tmpDir, 'dist');
  const storageDir = join(tmpDir, 'storage');
  await writeFile(join(tmpDir, 'keep'), '');
  await import('node:fs/promises').then(async (fs) => {
    await fs.mkdir(distDir, { recursive: true });
    await fs.writeFile(join(distDir, 'index.html'), '<!doctype html><html><body>ProcureFlow</body></html>');
  });

  // Mock loopback PostgREST capturing injected Authorization JWT
  let capturedJwt = null;
  const mockPgrst = createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ openapi: '3.0.0' }));
      return;
    }
    capturedJwt = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([{ id: 'PO-1', status: 'PENDING_APPROVAL' }]));
  });
  await new Promise((r) => mockPgrst.listen(0, '127.0.0.1', r));
  const pgrstPort = mockPgrst.address().port;

  const bff = createSelfHostServer({
    root: distDir,
    storageRoot: storageDir,
    sessionSecret: SESSION_SECRET,
    postgrestJwtSecret: PGRST_SECRET,
    postgrestUrl: `http://127.0.0.1:${pgrstPort}`,
    secureCookies: false,
  });
  await new Promise((r) => bff.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${bff.address().port}`;

  try {
    // 1. /healthz reports OK
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const healthJson = await health.json();
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.backend, 'selfhost-db01');

    // 2. Unauthenticated requests rejected with 401
    assert.equal((await fetch(`${baseUrl}/api/auth/session`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/rest/v1/po_requests`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/api/storage/supplier-inbox/a.xlsx`)).status, 401);

    // 3. Authenticated session cookie -> /api/auth/session & /rest/v1/* JWT minting
    const userId = '33333333-3333-4333-8333-333333333333';
    const cookieHeader = createSessionCookieHeader(
      { userId, email: 'manager@splservices.com.au', name: 'Site Manager' },
      SESSION_SECRET,
      { secure: false }
    ).split(';')[0];

    const sessRes = await fetch(`${baseUrl}/api/auth/session`, { headers: { Cookie: cookieHeader } });
    assert.equal(sessRes.status, 200);
    assert.equal((await sessRes.json()).user.id, userId);

    const restRes = await fetch(`${baseUrl}/rest/v1/po_requests?select=id,status`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(restRes.status, 200);
    const rows = await restRes.json();
    assert.equal(rows[0].id, 'PO-1');
    const decoded = verifyHs256Jwt(capturedJwt, PGRST_SECRET);
    assert.equal(decoded.sub, userId);
    assert.equal(decoded.role, 'procureflow_authenticated');
    assert.equal(decoded.email, 'manager@splservices.com.au');

    // 4. Storage upload -> download -> delete round-trip + traversal block
    const upRes = await fetch(`${baseUrl}/api/storage/supplier-inbox/2026/soh.xlsx`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
      body: Buffer.from('FAKE_XLSX_BYTES'),
    });
    assert.equal(upRes.status, 200);
    const dlRes = await fetch(`${baseUrl}/api/storage/supplier-inbox/2026/soh.xlsx`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(dlRes.status, 200);
    assert.equal(await dlRes.text(), 'FAKE_XLSX_BYTES');
    assert.equal(
      (await fetch(`${baseUrl}/api/storage/supplier-inbox/..%2Fsecret.txt`, { headers: { Cookie: cookieHeader } })).status,
      400
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/storage/supplier-inbox/2026/soh.xlsx`, { method: 'DELETE', headers: { Cookie: cookieHeader } })).status,
      200
    );

    // 5. SSE Realtime fanout delivers only to target user
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/realtime/notifications`, {
      headers: { Cookie: cookieHeader },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(firstChunk, /event: connected/);
    bff.sseHub.broadcast({ user_id: 'other-user', title: 'Ignore' });
    bff.sseHub.broadcast({ user_id: userId, title: 'Approved!' });
    const secondChunk = new TextDecoder().decode((await reader.read()).value);
    assert.match(secondChunk, /event: notification/);
    assert.match(secondChunk, /Approved!/);
    ac.abort();

    // 6. Retired azure-db-proxy returns 410 Gone
    assert.equal((await fetch(`${baseUrl}/api/functions/azure-db-proxy`, { method: 'POST', headers: { Cookie: cookieHeader } })).status, 410);

    // 7. Ported Edge Function handlers registered and auth-gated
    const teamsHealth = await fetch(`${baseUrl}/api/functions/send-teams-notification`);
    assert.equal(teamsHealth.status, 200);
    assert.equal((await teamsHealth.json()).backend, 'selfhost');

    const botHealth = await fetch(`${baseUrl}/api/functions/teams-bot-webhook`);
    assert.equal(botHealth.status, 200);
    assert.equal((await botHealth.json()).function, 'teams-bot-webhook');

    const unauthEsc = await fetch(`${baseUrl}/api/functions/escalate-overdue-pos`, { method: 'POST' });
    assert.equal(unauthEsc.status, 401);

    const shortSupply = await fetch(`${baseUrl}/api/functions/sync-short-supply`, {
      method: 'POST',
      headers: { Cookie: cookieHeader },
    });
    assert.equal(shortSupply.status, 503);
    assert.equal((await shortSupply.json()).status, 'deferred_pending_data01');
  } finally {
    bff.sseHub.closeAll();
    bff.close();
    mockPgrst.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});
