import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');
const ts = require('typescript');
const migrationDir = new URL('../supabase/migrations/', import.meta.url);
const readMigration = (name) => readFile(new URL(name, migrationDir), 'utf8');
const migration = await readMigration('20261214002551_po_approval_escalation_stages.sql');
const managerRoutingMigration = await readMigration('20261217022842_route_manager_raised_purchase_requests.sql');
const originalNotifications = await readMigration('20260504092157_create_user_notifications_table.sql');
const workflowNotifications = await readMigration('20260831131124_20260901000000_workflow_notification_platform.sql');
const compatibleNotificationSchema = await readMigration('20261217032859_reconcile_staged_notification_recipient_schema.sql');
const knownRls = await readMigration('20261125000000_strict_site_approver_and_coo_rls.sql');
const stockMigration = await readMigration('20261006034116_stock_schema_compatibility.sql');
const capacityHelper = stockMigration.slice(0, stockMigration.indexOf('CREATE OR REPLACE FUNCTION private.get_supplier_stock_allocations()'));
assert.match(capacityHelper, /CREATE OR REPLACE FUNCTION private\.assert_reservation_capacity\(p_po_id uuid\)/);
const submitDraft = await readMigration('20260603043206_submit_draft_po_atomic.sql');
const createAtomic = await readMigration('20260924050905_add_non_default_supplier_fields.sql');
const draftSupport = await readMigration('20260603041929_draft_po_support.sql');
const submitDraftWithoutHistory = draftSupport.match(/CREATE OR REPLACE FUNCTION public\.submit_draft_po\(p_request_id uuid\)[\s\S]*?\$\$;/)[0];
const roleMigration = await readMigration('20260525000000_fix_admin_role_assignments.sql');
const isAdminFunction = roleMigration.match(/CREATE OR REPLACE FUNCTION public\.is_admin\(\)[\s\S]*?\$\$;/)[0];

const site = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const disabledSite = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const supplier = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const item = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const user = (id) => '10000000-0000-4000-8000-' + String(id).padStart(12, '0');
const identity = (id) => '20000000-0000-4000-8000-' + String(id).padStart(12, '0');
const order = (id) => '30000000-0000-4000-8000-' + String(id).padStart(12, '0');
const now = new Date('2025-01-10T00:00:00Z');
const later = new Date(now.valueOf() + 25 * 60 * 60 * 1000);
const hour = 60 * 60 * 1000;
const enabledAt = new Date(now.valueOf() - 30 * 24 * hour);

const requester = 1;
const manager = 2;
const intermediate = 3;
const final = 4;
const unrelatedAdmin = 5;
function testAcrossNotificationSchemas(name, run) {
  test(name + ' (production-shaped)', t => run(t, {}));
  test(name + ' (migration-built)', t => run(t, { authScopedNotifications: true }));
}

async function fixture(t, {
  authScopedNotifications = false, reconcileNotifications = true, legacyPendingOrderId, legacyManagerOrderIds = [],
} = {}) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    CREATE ROLE anon;
    CREATE ROLE authenticated;
    CREATE ROLE service_role BYPASSRLS;
    CREATE SCHEMA auth;
    CREATE SCHEMA extensions;
    CREATE FUNCTION extensions.uuid_generate_v4() RETURNS uuid LANGUAGE sql AS 'SELECT gen_random_uuid()';
    CREATE TABLE auth.users (id uuid PRIMARY KEY);
    CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
      'SELECT nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
    GRANT USAGE ON SCHEMA auth TO authenticated, anon, service_role;
    CREATE TABLE public.sites (id uuid PRIMARY KEY);
    CREATE TABLE public.roles (id text PRIMARY KEY, permissions text[] NOT NULL DEFAULT '{}', max_approval_limit numeric);
    CREATE TABLE public.users (
      id uuid PRIMARY KEY, auth_user_id uuid, email text NOT NULL, name text NOT NULL,
      status text NOT NULL, site_ids text[] NOT NULL, role_id text REFERENCES public.roles(id)
    );
    CREATE TABLE public.user_roles (
      user_id uuid REFERENCES public.users(id), role_id text REFERENCES public.roles(id), PRIMARY KEY (user_id, role_id)
    );
    CREATE TABLE public.suppliers (id uuid PRIMARY KEY, name text NOT NULL);
    CREATE TABLE public.site_approval_workflows (
      site_id uuid PRIMARY KEY REFERENCES public.sites(id), site_name text NOT NULL,
      is_active boolean NOT NULL, escalation_mode text NOT NULL, escalation_sla_hours integer NOT NULL DEFAULT 72,
      approval_manager_id uuid, approval_manager_email text,
      escalation_manager_id uuid, escalation_manager_email text
    );
    CREATE TABLE public.po_requests (
      id uuid PRIMARY KEY, display_id text, site_id uuid REFERENCES public.sites(id), status text NOT NULL,
      requester_id uuid REFERENCES public.users(id), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz,
      escalated_at timestamptz, assigned_approver_id uuid, approved_at timestamptz, reservation_expires_at timestamptz,
      rejection_reason text, total_amount numeric, supplier_id uuid REFERENCES public.suppliers(id),
      request_date timestamptz, concur_linked_at timestamptz, concur_request_number text, concur_po_number text,
      subtotal_amount numeric, tax_total_amount numeric, total_amount_inc_gst numeric,
      customer_name text, reason_for_request text, comments text
    );
    CREATE TABLE public.po_lines (
      po_request_id uuid REFERENCES public.po_requests(id), item_id uuid NOT NULL, sku text NOT NULL,
      quantity_ordered numeric NOT NULL, quantity_received numeric NOT NULL DEFAULT 0,
      is_force_closed boolean NOT NULL DEFAULT false, concur_po_number text,
      id uuid, item_name text, unit_price numeric, total_price numeric, tax_code text,
      tax_rate numeric, tax_amount numeric, total_price_inc_gst numeric, need_by_date date
    );
    CREATE SCHEMA private;
    CREATE FUNCTION private.stock_supplier_key(name text) RETURNS text LANGUAGE sql IMMUTABLE AS 'SELECT lower(name)';
    CREATE FUNCTION private.stock_pool(p_item_id uuid, p_supplier_id uuid)
    RETURNS TABLE(snapshot_at timestamptz, pool_key text, item_ids uuid[], supplier_key text, supplier_sku text, baseline numeric)
    LANGUAGE sql STABLE AS
    'SELECT now(), p_item_id::text, ARRAY[p_item_id], lower(s.name), ''FIXTURE-SKU'', 100::numeric
     FROM public.suppliers AS s WHERE s.id = p_supplier_id';
    CREATE TABLE public.site_workflow_notification_outbox (
      idempotency_key text PRIMARY KEY, po_id uuid, display_id text, site_id uuid NOT NULL, recipient_id text NOT NULL,
      recipient_name text NOT NULL, recipient_email text NOT NULL, channel text NOT NULL, status text NOT NULL,
      title text NOT NULL, body text NOT NULL, created_at timestamptz NOT NULL, delivered_at timestamptz
    );
    CREATE TABLE public.po_approvals (
      po_request_id uuid NOT NULL, approver_id uuid, approver_name text NOT NULL,
      action text NOT NULL, date timestamptz NOT NULL, comments text
    );
    ALTER TABLE public.po_requests ENABLE ROW LEVEL SECURITY;
    GRANT SELECT ON public.users, public.roles, public.site_approval_workflows TO authenticated;
    GRANT SELECT, INSERT, UPDATE ON public.po_requests TO authenticated;
    GRANT INSERT ON public.po_lines TO authenticated;
    CREATE POLICY fixture_requester_insert ON public.po_requests FOR INSERT TO authenticated
      WITH CHECK (EXISTS (SELECT 1 FROM public.users u WHERE u.id = requester_id AND u.auth_user_id = auth.uid()));
    INSERT INTO public.roles (id) VALUES ('ADMIN'), ('SITE_MANAGER'), ('SITE_USER');
  `);
  if (authScopedNotifications) {
    await db.exec(originalNotifications);
    await db.exec(workflowNotifications);
  } else {
    await db.exec(`
      CREATE TABLE public.user_notifications (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL, title text NOT NULL,
        message text NOT NULL, category text NOT NULL, severity text NOT NULL, is_read boolean NOT NULL,
        action_url text NOT NULL, created_at timestamptz NOT NULL
      );
      ALTER TABLE public.user_notifications ENABLE ROW LEVEL SECURITY;
      CREATE POLICY fixture_notification_own_select ON public.user_notifications
        FOR SELECT TO authenticated USING (user_id = auth.uid());
      CREATE POLICY fixture_notification_allow_all ON public.user_notifications
        FOR ALL TO anon, authenticated USING (true) WITH CHECK (true);
      GRANT SELECT, UPDATE, INSERT, DELETE ON public.user_notifications TO anon, authenticated;
    `);
  }
  await db.exec(knownRls);
  await db.exec(capacityHelper);
  await db.exec(isAdminFunction);
  await db.exec(submitDraftWithoutHistory);
  await db.exec(submitDraft);
  await db.exec(createAtomic);
  await db.query('INSERT INTO public.sites VALUES ($1), ($2)', [site, disabledSite]);
  await db.query("INSERT INTO public.suppliers VALUES ($1, 'Fixture Supplier')", [supplier]);
  for (const [id, role] of [[requester, 'SITE_USER'], [manager, 'SITE_MANAGER'], [intermediate, 'ADMIN'], [final, 'ADMIN'], [unrelatedAdmin, 'ADMIN']]) {
    await db.query('INSERT INTO auth.users VALUES ($1)', [identity(id)]);
    await db.query(`
      INSERT INTO public.users VALUES ($1, $2, $3, $4, 'APPROVED', $5, $6)
    `, [user(id), identity(id), 'fixture-' + id + '@example.invalid', 'Fixture ' + id, [site, disabledSite], role]);
  }
  for (const testSite of [site, disabledSite]) {
    await db.query(`
      INSERT INTO public.site_approval_workflows (
        site_id, site_name, is_active, escalation_mode, approval_manager_id, approval_manager_email,
        escalation_manager_id, escalation_manager_email
      ) VALUES ($1, 'Fixture Site', true, 'AUTO', $2, $3, $4, $5)
    `, [testSite, user(manager), 'fixture-2@example.invalid', user(final), 'fixture-4@example.invalid']);
  }
  if (legacyPendingOrderId !== undefined) {
    await addOrder(db, legacyPendingOrderId, 96, { useServerPendingClock: true });
  }
  for (const id of legacyManagerOrderIds) {
    await addOrder(db, id, 96, { buyer: manager, useServerPendingClock: true });
  }
  await db.exec(migration);
  await db.query(`
    INSERT INTO public.po_escalation_stage_routes (site_id, intermediate_approver_id, final_approver_id, enabled)
    VALUES ($1, $3, $4, true), ($2, $3, $4, DEFAULT)
  `, [site, disabledSite, user(intermediate), user(final)]);
  await seedRouteActivation(db, site, enabledAt);
  await db.exec(managerRoutingMigration);
  if (reconcileNotifications) await db.exec(compatibleNotificationSchema);
  return db;
}

async function seedRouteActivation(db, orderSite, activation) {
  await db.transaction(async tx => {
    await tx.exec('ALTER TABLE public.po_escalation_stage_routes DISABLE TRIGGER stamp_po_escalation_route_activation_v1');
    await tx.query('UPDATE public.po_escalation_stage_routes SET enabled_at = $2 WHERE site_id = $1', [orderSite, activation.toISOString()]);
    await tx.exec('ALTER TABLE public.po_escalation_stage_routes ENABLE TRIGGER stamp_po_escalation_route_activation_v1');
  });
}

async function seedPendingClock(db, id, pendingSince) {
  await db.transaction(async tx => {
    // Age only a known synthetic timer. All other writes use the live migration trigger.
    await tx.exec('ALTER TABLE public.po_requests DISABLE TRIGGER capture_po_approval_entry_v1');
    await tx.query('UPDATE public.po_requests SET approval_pending_since = $2 WHERE id = $1', [order(id), pendingSince.toISOString()]);
    await tx.exec('ALTER TABLE public.po_requests ENABLE TRIGGER capture_po_approval_entry_v1');
  });
}

async function addOrder(
  db, id, age,
  { orderSite = site, status = 'PENDING_APPROVAL', buyer = requester, amount = 50, quantity = 1, useServerPendingClock = false } = {},
) {
  const createdAt = new Date(now.valueOf() - age * hour);
  await db.query(`
    INSERT INTO public.po_requests (id, display_id, site_id, status, requester_id, created_at, total_amount, supplier_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `, [order(id), 'FIXTURE-' + id, orderSite, status, user(buyer), createdAt.toISOString(), amount, supplier]);
  await db.query(`
    INSERT INTO public.po_lines (po_request_id, item_id, sku, quantity_ordered)
    VALUES ($1, $2, 'FIXTURE-SKU', $3)
  `, [order(id), item, quantity]);
  if (status === 'PENDING_APPROVAL' && !useServerPendingClock) await seedPendingClock(db, id, createdAt);
}

async function asRole(db, role, id, action) {
  await db.exec('SET ROLE ' + role);
  await db.query("SELECT set_config('request.jwt.claim.sub', $1, false)", [id ? identity(id) : '']);
  try {
    return await action();
  } finally {
    await db.exec('RESET ROLE');
    await db.query("SELECT set_config('request.jwt.claim.sub', '', false)");
  }
}

async function claim(db, id, time = now, orderSite = site) {
  return asRole(db, 'service_role', null, async () => {
    const result = await db.query('SELECT public.claim_po_escalation_stage_v1($1, $2, $3) AS stage', [
      order(id), orderSite, time.toISOString(),
    ]);
    return result.rows[0].stage;
  });
}

async function decide(db, id, actor, approved) {
  return asRole(db, 'authenticated', actor, async () => {
    const result = await db.query('SELECT public.decide_staged_po_approval_v1($1, $2, $3) AS result', [
      order(id), approved, 'Fixture decision',
    ]);
    return result.rows[0].result;
  });
}

async function readPendingOrder(db, id) {
  const { rows } = await db.query(`
    SELECT status, created_at, approval_pending_since, approval_escalation_enabled_at, approval_escalation_stage,
           assigned_approver_id, approval_escalation_assignee_name, escalated_at, statement_timestamp() AS server_time
    FROM public.po_requests WHERE id = $1
  `, [order(id)]);
  return rows[0];
}

async function assertManagerRequestRouted(db, id) {
  const routed = await readPendingOrder(db, id);
  assert.equal(routed.status, 'PENDING_APPROVAL');
  assert.equal(routed.approval_escalation_stage, 'INTERMEDIATE');
  assert.equal(routed.assigned_approver_id, user(intermediate));
  assert.equal(routed.approval_escalation_assignee_name, 'Fixture ' + intermediate);
  assert.equal(routed.escalated_at, null);

  const notices = await db.query(`
    SELECT stage, channel, recipient_id, delivery_status
    FROM public.po_escalation_stage_notices WHERE po_id = $1
  `, [order(id)]);
  assert.deepEqual(notices.rows, [{
    stage: 'INTERMEDIATE', channel: 'IN_APP', recipient_id: user(intermediate), delivery_status: 'DELIVERED',
  }]);

  const actionUrl = '/requests/' + order(id);
  const inbox = () => db.query(`
    SELECT user_id, po_stage_recipient_auth_id, action_url, is_read
    FROM public.user_notifications WHERE action_url = $1 AND user_id = $2
  `, [actionUrl, user(intermediate)]);
  const receipt = [{
    user_id: user(intermediate), po_stage_recipient_auth_id: identity(intermediate), action_url: actionUrl, is_read: false,
  }];
  assert.deepEqual((await inbox()).rows, receipt);
  assert.deepEqual((await asRole(db, 'authenticated', intermediate, inbox)).rows, receipt);
  for (const actor of [manager, requester, final, unrelatedAdmin]) {
    assert.deepEqual((await asRole(db, 'authenticated', actor, inbox)).rows, []);
  }
  assert.deepEqual((await asRole(db, 'anon', null, inbox)).rows, []);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.site_workflow_notification_outbox WHERE po_id = $1', [order(id)])).rows[0].count, 0);
  return routed;
}

test('submitting an old saved draft starts approval and cannot send it directly to the final approver', async t => {
  const db = await fixture(t);
  const id = 89;
  await addOrder(db, id, 96, { status: 'DRAFT' });
  const draft = await readPendingOrder(db, id);
  assert.equal(draft.approval_pending_since, null);
  assert.equal(await claim(db, id, new Date(draft.server_time)), null);

  await asRole(db, 'authenticated', requester, () =>
    db.query('SELECT public.submit_draft_po($1, $2)', [order(id), 'Fixture requester']));

  const submitted = await readPendingOrder(db, id);
  assert.equal(submitted.status, 'PENDING_APPROVAL');
  assert.deepEqual(submitted.created_at, draft.created_at);
  const started = new Date(submitted.approval_pending_since).valueOf();
  assert.ok(started >= new Date(draft.server_time).valueOf() && started <= new Date(submitted.server_time).valueOf());
  const audit = await db.query('SELECT action FROM public.po_approvals WHERE po_request_id = $1', [order(id)]);
  assert.deepEqual(audit.rows, [{ action: 'SUBMITTED' }]);
  assert.equal(await claim(db, id, new Date(submitted.server_time)), null);
  const after = await readPendingOrder(db, id);
  assert.equal(after.status, 'PENDING_APPROVAL');
  assert.equal(after.approval_escalation_stage, null);
  assert.equal(after.assigned_approver_id, null);
  const notices = await db.query('SELECT channel FROM public.po_escalation_stage_notices WHERE po_id = $1', [order(id)]);
  assert.deepEqual(notices.rows, []);
});

test('the original one-argument draft submission timestamps approval without needing a submission audit row', async t => {
  const db = await fixture(t);
  const id = 94;
  await addOrder(db, id, 96, { status: 'DRAFT' });
  const draft = await readPendingOrder(db, id);
  await asRole(db, 'authenticated', requester, () =>
    db.query('SELECT public.submit_draft_po($1::uuid)', [order(id)]));
  const submitted = await readPendingOrder(db, id);
  assert.equal(submitted.status, 'PENDING_APPROVAL');
  const started = new Date(submitted.approval_pending_since).valueOf();
  assert.ok(started >= new Date(draft.server_time).valueOf() && started <= new Date(submitted.server_time).valueOf());
  const audit = await db.query('SELECT action FROM public.po_approvals WHERE po_request_id = $1', [order(id)]);
  assert.deepEqual(audit.rows, []);
  assert.equal(await claim(db, id, new Date(submitted.server_time)), null);
});

test('a manager-raised request routes at pending insert and only the alternate can decide', async t => {
  const db = await fixture(t);
  const id = 201;
  await asRole(db, 'authenticated', manager, () => addOrder(db, id, 96, { buyer: manager, useServerPendingClock: true }));
  const routed = await assertManagerRequestRouted(db, id);
  assert.ok(new Date(routed.approval_pending_since) > new Date(routed.created_at));
  assert.equal(new Date(routed.approval_escalation_enabled_at).toISOString(), enabledAt.toISOString());

  const ordinary = 202;
  await addOrder(db, ordinary, 96, { useServerPendingClock: true });
  const ordinaryPending = await readPendingOrder(db, ordinary);
  assert.equal(ordinaryPending.approval_escalation_stage, null);
  assert.equal(ordinaryPending.assigned_approver_id, null);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications')).rows[0].count, 1);

  for (const wrongActor of [manager, requester, final, unrelatedAdmin]) {
    await assert.rejects(decide(db, id, wrongActor, true), /Staged approval is unavailable/);
  }
  await assert.rejects(
    asRole(db, 'authenticated', manager, () => db.query(
      "UPDATE public.po_requests SET status = 'APPROVED_PENDING_CONCUR_REQUEST' WHERE id = $1", [order(id)],
    )),
    /Use the staged approval decision|row-level security/,
  );
  const approval = await decide(db, id, intermediate, true);
  assert.equal(approval.status, 'APPROVED_PENDING_CONCUR_REQUEST');
  assert.equal(new Date(approval.reservation_expires_at) - new Date(approval.approved_at), 48 * hour);
  assert.deepEqual((await db.query('SELECT approver_id, action FROM public.po_approvals WHERE po_request_id = $1', [order(id)])).rows,
    [{ approver_id: user(intermediate), action: 'APPROVED' }]);
  await assert.rejects(decide(db, id, intermediate, true), /Staged approval is unavailable/);
});

testAcrossNotificationSchemas('both draft submission overloads route a manager request once when it enters pending', async (t, fixtureOptions) => {
  const db = await fixture(t, fixtureOptions);
  for (const [id, sql, params, expectedAudit] of [
    [203, 'SELECT public.submit_draft_po($1::uuid)', [order(203)], []],
    [204, 'SELECT public.submit_draft_po($1, $2, $3)', [order(204), 'Fixture manager', '2025-01-10'], [{ action: 'SUBMITTED' }]],
  ]) {
    await addOrder(db, id, 96, { status: 'DRAFT', buyer: manager });
    const draft = await readPendingOrder(db, id);
    assert.equal(draft.approval_pending_since, null);
    assert.equal(draft.approval_escalation_stage, null);
    await assert.rejects(asRole(db, 'authenticated', unrelatedAdmin, () => db.query(sql, params)),
      error => error.code === '42501' && /must sign in and submit their own request/.test(error.message));
    assert.equal((await readPendingOrder(db, id)).status, 'DRAFT');
    await asRole(db, 'authenticated', manager, () => db.query(sql, params));
    const routed = await assertManagerRequestRouted(db, id);
    assert.deepEqual(routed.created_at, draft.created_at);
    const started = new Date(routed.approval_pending_since);
    assert.ok(started >= new Date(draft.server_time) && started <= new Date(routed.server_time));
    assert.deepEqual((await db.query('SELECT action FROM public.po_approvals WHERE po_request_id = $1', [order(id)])).rows, expectedAudit);
    await assert.rejects(asRole(db, 'authenticated', manager, () => db.query(sql, params)), /Request is not a draft/);
    await assertManagerRequestRouted(db, id);
  }
});

testAcrossNotificationSchemas('the normal atomic creation RPC routes a manager request together with its purchase line', async (t, fixtureOptions) => {
  const db = await fixture(t, fixtureOptions);
  const id = 210;
  const header = { requester_id: user(manager), site_id: site, supplier_id: supplier, total_amount: 50 };
  const lines = [{ id: order(211), item_id: item, sku: 'FIXTURE-SKU', item_name: 'Fixture item', quantity_ordered: 1, unit_price: 50, total_price: 50 }];
  await assert.rejects(asRole(db, 'authenticated', requester, () =>
    db.query('SELECT public.create_po_atomic($1, $2, $3, $4)', [order(id), header, lines, null])),
    error => error.code === '42501' && /must sign in and submit their own request/.test(error.message));
  assert.equal(await readPendingOrder(db, id), undefined);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications')).rows[0].count, 0);

  await asRole(db, 'authenticated', manager, () =>
    db.query('SELECT public.create_po_atomic($1, $2, $3, $4)', [order(id), header, lines, null]));
  await assertManagerRequestRouted(db, id);
  assert.deepEqual((await db.query('SELECT item_id, sku FROM public.po_lines WHERE po_request_id = $1', [order(id)])).rows,
    [{ item_id: item, sku: 'FIXTURE-SKU' }]);
});

test('a disabled sweep still permits the configured independent manager but a missing route blocks submission', async t => {
  const db = await fixture(t);
  const id = 205;
  await asRole(db, 'authenticated', manager, () => addOrder(db, id, 96, {
    orderSite: disabledSite, buyer: manager, useServerPendingClock: true,
  }));
  await seedPendingClock(db, id, new Date(now.valueOf() - 96 * hour));
  const routed = await assertManagerRequestRouted(db, id);
  assert.equal(routed.approval_escalation_enabled_at, null);
  await assert.rejects(claim(db, id, now, disabledSite), /route is disabled or missing/);
  assert.equal((await decide(db, id, intermediate, false)).status, 'REJECTED');

  await db.query('DELETE FROM public.po_escalation_stage_routes WHERE site_id = $1', [disabledSite]);
  const noRoute = 206;
  await addOrder(db, noRoute, 96, { orderSite: disabledSite, buyer: manager, status: 'DRAFT' });
  await assert.rejects(asRole(db, 'authenticated', manager, () =>
    db.query('SELECT public.submit_draft_po($1::uuid)', [order(noRoute)])), /no eligible alternate is configured/);
  const draft = await readPendingOrder(db, noRoute);
  assert.equal(draft.status, 'DRAFT');
  assert.equal(draft.approval_pending_since, null);
  assert.equal(draft.assigned_approver_id, null);
  const noDirectRoute = 212;
  await assert.rejects(asRole(db, 'authenticated', manager, () => addOrder(db, noDirectRoute, 96, {
    orderSite: disabledSite, buyer: manager, useServerPendingClock: true,
  })), /no eligible alternate is configured/);
  assert.equal(await readPendingOrder(db, noDirectRoute), undefined);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.po_escalation_stage_notices')).rows[0].count, 1);
});

testAcrossNotificationSchemas('an immediate manager-request handoff keeps the original final SLA and cannot send the 48-hour stage twice', async (t, fixtureOptions) => {
  const db = await fixture(t, fixtureOptions);
  const id = 207;
  await asRole(db, 'authenticated', manager, () => addOrder(db, id, 72, { buyer: manager, useServerPendingClock: true }));
  await seedPendingClock(db, id, new Date(now.valueOf() - 72 * hour));
  const before = await assertManagerRequestRouted(db, id);
  const pending = new Date(before.approval_pending_since);
  for (const elapsed of [48 * hour, 48 * hour + 1, 72 * hour]) {
    assert.equal(await claim(db, id, new Date(pending.valueOf() + elapsed)), null);
  }
  await assertManagerRequestRouted(db, id);
  assert.equal(await claim(db, id, new Date(pending.valueOf() + 72 * hour + 1)), 'FINAL');
  assert.equal(await claim(db, id, later), null);
  const after = await readPendingOrder(db, id);
  assert.equal(after.status, 'ESCALATED');
  assert.equal(after.assigned_approver_id, user(final));
  assert.deepEqual(after.approval_pending_since, before.approval_pending_since);
  assert.deepEqual(after.approval_escalation_enabled_at, before.approval_escalation_enabled_at);
  const actionUrl = '/requests/' + order(id);
  const finalFeed = () => db.query(`
    SELECT user_id, po_stage_recipient_auth_id FROM public.user_notifications WHERE action_url = $1 AND user_id = $2
  `, [actionUrl, user(final)]);
  assert.deepEqual((await asRole(db, 'authenticated', final, finalFeed)).rows, [
    { user_id: user(final), po_stage_recipient_auth_id: identity(final) },
  ]);
  assert.deepEqual((await asRole(db, 'authenticated', intermediate, finalFeed)).rows, []);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications WHERE action_url = $1', [actionUrl])).rows[0].count, 2);

  const notices = await db.query(`
    SELECT stage, channel, delivery_status FROM public.po_escalation_stage_notices
    WHERE po_id = $1 ORDER BY stage, channel
  `, [order(id)]);
  assert.deepEqual(notices.rows, [
    { stage: 'FINAL', channel: 'EMAIL', delivery_status: 'HELD' },
    { stage: 'FINAL', channel: 'IN_APP', delivery_status: 'DELIVERED' },
    { stage: 'FINAL', channel: 'TEAMS', delivery_status: 'HELD' },
    { stage: 'INTERMEDIATE', channel: 'IN_APP', delivery_status: 'DELIVERED' },
  ]);
});

test('owner repair binds one old request to the exact requester and alternate without changing its clock or replaying its notice', async t => {
  const [id, other] = [208, 209];
  const db = await fixture(t, { legacyManagerOrderIds: [id, other] });
  await seedPendingClock(db, id, new Date(now.valueOf() - 96 * hour));
  const before = await readPendingOrder(db, id);
  assert.equal(before.approval_escalation_stage, null);
  assert.equal(before.assigned_approver_id, null);
  assert.equal(before.approval_escalation_enabled_at, null);
  assert.ok(before.approval_pending_since);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications')).rows[0].count, 0);

  const call = async (siteId = site, buyer = manager, approver = intermediate) => (await db.query(`
    SELECT private.repair_manager_raised_po_v1($1, $2, $3, $4) AS repaired
  `, [order(id), siteId, user(buyer), user(approver)])).rows[0].repaired;
  for (const [role, actor] of [['service_role', null], ['authenticated', unrelatedAdmin]]) {
    await assert.rejects(asRole(db, role, actor, call), error => error.code === '42501');
  }
  assert.equal(await call(disabledSite), false);
  assert.equal(await call(site, requester), false);
  assert.equal(await call(site, manager, final), false);
  assert.equal(await call(), true);
  const repaired = await assertManagerRequestRouted(db, id);
  assert.deepEqual(repaired.approval_pending_since, before.approval_pending_since);
  assert.deepEqual(repaired.approval_escalation_enabled_at, before.approval_escalation_enabled_at);
  assert.equal(await claim(db, id, now), null);
  assert.equal(await call(), false);
  await assertManagerRequestRouted(db, id);
  const untouched = await readPendingOrder(db, other);
  assert.equal(untouched.approval_pending_since, null);
  assert.equal(untouched.approval_escalation_stage, null);
  assert.equal(untouched.assigned_approver_id, null);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications')).rows[0].count, 1);
  assert.equal((await decide(db, id, intermediate, false)).status, 'REJECTED');
});

test('direct pending entry and genuine unstaged re-entry stamp the server time while ordinary edits preserve it', async t => {
  const db = await fixture(t);
  const id = 90;
  const startedBefore = (await db.query('SELECT statement_timestamp() AS ts')).rows[0].ts;
  await addOrder(db, id, 96, { useServerPendingClock: true });
  const inserted = await readPendingOrder(db, id);
  assert.ok(new Date(inserted.approval_pending_since) >= new Date(startedBefore));
  assert.ok(new Date(inserted.approval_pending_since) <= new Date(inserted.server_time));
  assert.notDeepEqual(inserted.approval_pending_since, inserted.created_at);

  await seedPendingClock(db, id, now);
  await db.query(`
    UPDATE public.po_requests SET status = 'PENDING_APPROVAL', total_amount = 80,
      approval_pending_since = $2, approval_escalation_enabled_at = $2
    WHERE id = $1
  `, [order(id), new Date(now.valueOf() - hour).toISOString()]);
  const edited = await readPendingOrder(db, id);
  assert.equal(new Date(edited.approval_pending_since).toISOString(), now.toISOString());
  assert.equal(new Date(edited.approval_escalation_enabled_at).toISOString(), enabledAt.toISOString());

  await db.query("UPDATE public.po_requests SET status = 'CANCELLED' WHERE id = $1", [order(id)]);
  const cancelled = await readPendingOrder(db, id);
  await db.query("UPDATE public.po_requests SET status = 'PENDING_APPROVAL' WHERE id = $1", [order(id)]);
  const reentered = await readPendingOrder(db, id);
  assert.ok(new Date(reentered.approval_pending_since) >= new Date(cancelled.server_time));
  assert.ok(new Date(reentered.approval_pending_since) <= new Date(reentered.server_time));
  assert.deepEqual(reentered.created_at, inserted.created_at);
  assert.equal(await claim(db, id, new Date(reentered.server_time)), null);
});

test('an unstamped pre-migration pending order keeps its unknown clock and produces no claims or notices', async t => {
  const id = 91;
  const db = await fixture(t, { legacyPendingOrderId: id });
  assert.equal((await readPendingOrder(db, id)).approval_pending_since, null);
  await db.query('UPDATE public.po_requests SET total_amount = 80 WHERE id = $1', [order(id)]);
  const existing = await readPendingOrder(db, id);
  assert.equal(existing.approval_pending_since, null);
  assert.equal(await claim(db, id, new Date(existing.server_time)), null);
  assert.equal((await readPendingOrder(db, id)).status, 'PENDING_APPROVAL');
  const notices = await db.query('SELECT channel FROM public.po_escalation_stage_notices WHERE po_id = $1', [order(id)]);
  assert.deepEqual(notices.rows, []);
});

test('the route admits only pending entries from its visible activation and enforces the time floor', async t => {
  const db = await fixture(t);
  await addOrder(db, 87, 100, { orderSite: disabledSite, useServerPendingClock: true });
  const preEnable = await readPendingOrder(db, 87);
  assert.equal(preEnable.approval_escalation_enabled_at, null);

  const { rows: [activated] } = await db.query(`
    UPDATE public.po_escalation_stage_routes SET enabled = true, enabled_at = $2
    WHERE site_id = $1 RETURNING enabled_at
  `, [disabledSite, enabledAt.toISOString()]);
  assert.notEqual(new Date(activated.enabled_at).toISOString(), enabledAt.toISOString());
  assert.ok(new Date(activated.enabled_at) >= new Date(preEnable.approval_pending_since));

  await seedRouteActivation(db, disabledSite, enabledAt);
  await seedPendingClock(db, 87, new Date(now.valueOf() - 73 * hour));
  assert.equal(await claim(db, 87, now, disabledSite), null);

  await addOrder(db, 88, 100, { orderSite: disabledSite });
  await seedPendingClock(db, 88, new Date(enabledAt.valueOf() - 1));
  assert.equal(await claim(db, 88, now, disabledSite), null);

  await addOrder(db, 89, 100, { orderSite: disabledSite });
  await seedPendingClock(db, 89, enabledAt);
  const at48 = new Date(enabledAt.valueOf() + 48 * hour);
  assert.equal(await claim(db, 89, at48, disabledSite), null);
  assert.equal(await claim(db, 89, new Date(at48.valueOf() + 1), disabledSite), 'INTERMEDIATE');

  const { rows } = await db.query('SELECT po_id FROM public.po_escalation_stage_notices');
  assert.deepEqual(rows, Array.from({ length: 3 }, () => ({ po_id: order(89) })));
});

test('reactivation holds the previous epoch without revoking the current stage assignee', async t => {
  const db = await fixture(t);
  await addOrder(db, 90, 49);
  await addOrder(db, 91, 96);
  assert.equal(await claim(db, 90), 'INTERMEDIATE');
  const prior = await readPendingOrder(db, 90);
  await db.query('UPDATE public.po_escalation_stage_routes SET enabled = false WHERE site_id = $1', [site]);
  await assert.rejects(claim(db, 90, later), /route is disabled/i);
  const { rows: [reactivated] } = await db.query(`
    UPDATE public.po_escalation_stage_routes SET enabled = true WHERE site_id = $1 RETURNING enabled_at
  `, [site]);
  assert.ok(new Date(reactivated.enabled_at) > new Date(prior.approval_escalation_enabled_at));

  const newEpoch = new Date(now.valueOf() - 7 * 24 * hour);
  await seedRouteActivation(db, site, newEpoch);
  assert.equal(await claim(db, 90, later), null);
  assert.equal(await claim(db, 91), null);
  const held = await readPendingOrder(db, 90);
  assert.equal(held.assigned_approver_id, user(intermediate));
  assert.deepEqual(held.approval_escalation_enabled_at, prior.approval_escalation_enabled_at);
  assert.equal((await decide(db, 90, intermediate, true)).status, 'APPROVED_PENDING_CONCUR_REQUEST');

  await addOrder(db, 92, 49);
  assert.equal(await claim(db, 92), 'INTERMEDIATE');
  assert.equal(await claim(db, 92, later), 'FINAL');
  assert.equal(await claim(db, 92, later), null);
});

test('a continuously pending request cannot carry its activation through a site move', async t => {
  const db = await fixture(t);
  await addOrder(db, 93, 73);
  const prior = await readPendingOrder(db, 93);
  await db.query('UPDATE public.po_requests SET site_id = $2 WHERE id = $1', [order(93), disabledSite]);
  await db.query('UPDATE public.po_requests SET site_id = $2 WHERE id = $1', [order(93), site]);
  const settled = await readPendingOrder(db, 93);
  assert.deepEqual(settled.approval_pending_since, prior.approval_pending_since);
  assert.equal(settled.approval_escalation_enabled_at, null);
  assert.equal(await claim(db, 93), null);
});

test('the same pending clock sets strict 48-hour and 72-hour boundaries even on an older order', async t => {
  const db = await fixture(t);
  const id = 92;
  const pendingStart = new Date(now.valueOf() - 48 * hour);
  await addOrder(db, id, 96, { useServerPendingClock: true });
  await seedPendingClock(db, id, pendingStart);
  const at48 = new Date(pendingStart.valueOf() + 48 * hour);
  const at72 = new Date(pendingStart.valueOf() + 72 * hour);
  assert.equal(await claim(db, id, at48), null);
  assert.equal(await claim(db, id, new Date(at48.valueOf() + 1)), 'INTERMEDIATE');
  assert.equal(await claim(db, id, at72), null);
  assert.equal(await claim(db, id, new Date(at72.valueOf() + 1)), 'FINAL');
  assert.equal(await claim(db, id, new Date(at72.valueOf() + 2)), null);
  const orderAfter = await readPendingOrder(db, id);
  assert.equal(new Date(orderAfter.approval_pending_since).toISOString(), pendingStart.toISOString());
  assert.equal(orderAfter.assigned_approver_id, user(final));
});

test('a previously staged terminal order cannot reopen and replay its notices or decision', async t => {
  const db = await fixture(t);
  const id = 93;
  await addOrder(db, id, 49);
  assert.equal(await claim(db, id), 'INTERMEDIATE');
  assert.equal((await decide(db, id, intermediate, false)).status, 'REJECTED');
  const before = await readPendingOrder(db, id);
  await assert.rejects(
    () => db.query("UPDATE public.po_requests SET status = 'PENDING_APPROVAL' WHERE id = $1", [order(id)]),
    error => error.code === '42501' && /Previously staged requests require a separate reopen workflow/.test(error.message),
  );
  const after = await readPendingOrder(db, id);
  assert.equal(after.status, 'REJECTED');
  assert.deepEqual(after.approval_pending_since, before.approval_pending_since);
  assert.equal(after.approval_escalation_stage, 'INTERMEDIATE');
  assert.equal(await claim(db, id, later), null);
  const decision = await db.query('SELECT decision FROM public.po_escalation_stage_decisions WHERE po_id = $1', [order(id)]);
  const notices = await db.query('SELECT channel FROM public.po_escalation_stage_notices WHERE po_id = $1 ORDER BY channel', [order(id)]);
  assert.deepEqual(decision.rows, [{ decision: 'REJECTED' }]);
  assert.deepEqual(notices.rows, ['EMAIL', 'IN_APP', 'TEAMS'].map(channel => ({ channel })));
});

test('staged handoffs use the same clock, skip stale first-stage alerts, and record each channel once', async (t) => {
  const db = await fixture(t);
  for (const [id, hours] of [[1, 47.9], [2, 48], [3, 49], [4, 72], [5, 73]]) await addOrder(db, id, hours);
  await addOrder(db, 6, 90, { status: 'DRAFT' });
  await addOrder(db, 7, 90, { status: 'APPROVED_PENDING_CONCUR_REQUEST' });
  await addOrder(db, 8, 90, { orderSite: disabledSite });

  for (const control of [1, 2, 6, 7, 8]) assert.equal(await claim(db, control), null);
  await assert.rejects(claim(db, 8, now, disabledSite), /route is disabled/i);
  assert.equal(await claim(db, 3), 'INTERMEDIATE');
  assert.equal(await claim(db, 3), null);
  assert.equal(await claim(db, 4), 'INTERMEDIATE');
  assert.equal(await claim(db, 5), 'FINAL');
  assert.equal(await claim(db, 3, later), 'FINAL');
  assert.equal(await claim(db, 3, later), null);

  const rows = (await db.query(`
    SELECT po_id, recipient_id, delivery_status, channel
    FROM public.po_escalation_stage_notices ORDER BY po_id, recipient_id, channel
  `)).rows;
  assert.deepEqual(rows, [[3, intermediate], [3, final], [4, intermediate], [5, final]].flatMap(([id, actor]) =>
    ['EMAIL', 'IN_APP', 'TEAMS'].map((channel) => ({
      po_id: order(id), recipient_id: user(actor), channel,
      delivery_status: channel === 'IN_APP' ? 'DELIVERED' : 'HELD',
    })),
  ));
  assert.equal((await db.query('SELECT count(*)::integer AS count FROM public.user_notifications')).rows[0].count, 4);
  const assignee = (await db.query('SELECT approval_escalation_assignee_name FROM public.po_requests WHERE id = $1', [order(3)])).rows[0];
  assert.equal(assignee.approval_escalation_assignee_name, 'Fixture ' + final);
});

test('the assigned stage actor alone decides and the order and audit commit together', async (t) => {
  const db = await fixture(t);
  await addOrder(db, 10, 49);
  await addOrder(db, 11, 74);
  assert.equal(await claim(db, 10), 'INTERMEDIATE');
  assert.equal(await claim(db, 11), 'FINAL');

  assert.equal(await asRole(db, 'authenticated', manager, async () =>
    (await db.query('SELECT id FROM public.po_requests WHERE id = $1', [order(10)])).rows[0]?.id,
  ), order(10), 'existing site-manager read still applies');

  for (const wrongActor of [manager, requester, final, unrelatedAdmin]) {
    await assert.rejects(decide(db, 10, wrongActor, true), /Staged approval is unavailable/);
  }
  await assert.rejects(decide(db, 11, intermediate, false), /Staged approval is unavailable/);

  await assert.rejects(
    asRole(db, 'authenticated', manager, () =>
      db.query("UPDATE public.po_requests SET status = 'REJECTED' WHERE id = $1", [order(10)])),
    /Use the staged approval decision/,
  );
  await assert.rejects(
    asRole(db, 'authenticated', intermediate, () =>
      db.query("UPDATE public.po_requests SET assigned_approver_id = $2 WHERE id = $1", [order(10), user(unrelatedAdmin)])),
    /Escalation ownership and SLA fields are read-only|row-level security/,
  );
  await assert.rejects(
    asRole(db, 'authenticated', intermediate, () =>
      db.query('SELECT public.claim_po_escalation_stage_v1($1, $2, $3)', [order(10), site, later.toISOString()])),
    /permission denied/,
  );

  const approval = await decide(db, 10, intermediate, true);
  assert.equal(approval.status, 'APPROVED_PENDING_CONCUR_REQUEST');
  assert.equal(new Date(approval.reservation_expires_at) - new Date(approval.approved_at), 48 * hour);
  assert.equal(await claim(db, 10, later), null);
  await assert.rejects(decide(db, 10, intermediate, true), /Staged approval is unavailable/);
  assert.equal((await decide(db, 11, final, false)).status, 'REJECTED');
  const audit = (await db.query('SELECT po_request_id, approver_id, action FROM public.po_approvals ORDER BY po_request_id')).rows;
  assert.deepEqual(audit, [
    { po_request_id: order(10), approver_id: user(intermediate), action: 'APPROVED' },
    { po_request_id: order(11), approver_id: user(final), action: 'REJECTED' },
  ]);
});

test('invalid profile, self approval and a failed outbox write fail before a handoff can commit', async (t) => {
  const db = await fixture(t);
  await addOrder(db, 20, 50, { buyer: intermediate });
  await assert.rejects(claim(db, 20), /recipient is the order requester/);
  await addOrder(db, 21, 50);
  await db.query('UPDATE public.site_approval_workflows SET escalation_sla_hours = 96 WHERE site_id = $1', [site]);
  await assert.rejects(claim(db, 21), /does not match the active workflow/);
  await db.query('UPDATE public.site_approval_workflows SET escalation_sla_hours = 72 WHERE site_id = $1', [site]);
  await db.query("UPDATE public.users SET status = 'ARCHIVED' WHERE id = $1", [user(final)]);
  await assert.rejects(claim(db, 21), /not both authorized/);
  await db.query("UPDATE public.users SET status = 'APPROVED' WHERE id = $1", [user(final)]);
  await db.exec("ALTER TABLE public.po_escalation_stage_notices ADD CHECK (channel <> 'TEAMS')");
  await assert.rejects(claim(db, 21), /violates check constraint/);
  assert.deepEqual((await db.query('SELECT approval_escalation_stage FROM public.po_requests ORDER BY id')).rows, [
    { approval_escalation_stage: null }, { approval_escalation_stage: null },
  ]);
  assert.equal((await db.query('SELECT count(*)::integer AS count FROM public.user_notifications')).rows[0].count, 0);
});

test('the historical migration-built Auth FK rolls back entry and timed claims before reconciliation', async t => {
  const db = await fixture(t, { authScopedNotifications: true, reconcileNotifications: false });
  const managerOrder = 213;
  await assert.rejects(asRole(db, 'authenticated', manager, () =>
    addOrder(db, managerOrder, 96, { buyer: manager, useServerPendingClock: true })),
    error => error.code === '23503' && error.constraint === 'user_notifications_user_id_fkey');
  assert.equal(await readPendingOrder(db, managerOrder), undefined);
  assert.equal((await db.query('SELECT count(*)::int AS count FROM public.user_notifications')).rows[0].count, 0);

  await addOrder(db, 30, 49);
  await assert.rejects(claim(db, 30), /user_notifications_user_id_fkey/);
  const assignment = (await db.query('SELECT approval_escalation_stage FROM public.po_requests WHERE id = $1', [order(30)])).rows[0];
  assert.equal(assignment.approval_escalation_stage, null);
});

test('reconciliation preserves historical receipts and unrelated Auth foreign keys', async t => {
  const db = await fixture(t, { authScopedNotifications: true, reconcileNotifications: false });
  await db.exec(`
    ALTER TABLE public.user_notifications RENAME CONSTRAINT user_notifications_user_id_fkey TO previous_recipient_fk;
    ALTER TABLE public.user_notifications ADD CONSTRAINT unrelated_auth_fk
      FOREIGN KEY (related_request_id) REFERENCES auth.users(id) ON DELETE CASCADE;
  `);
  await db.query(`
    INSERT INTO public.user_notifications (user_id, related_request_id, title, message)
    VALUES ($1, $1, 'Historical notification', 'Synthetic historical row')
  `, [identity(intermediate)]);
  const historical = (await db.query('SELECT * FROM public.user_notifications')).rows;
  await db.exec(compatibleNotificationSchema);
  await db.exec(compatibleNotificationSchema);
  assert.deepEqual((await db.query('SELECT * FROM public.user_notifications')).rows, historical);
  const constraints = await db.query(`
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'public.user_notifications'::regclass AND confrelid = 'auth.users'::regclass
    ORDER BY conname
  `);
  assert.deepEqual(constraints.rows, [{ conname: 'unrelated_auth_fk' }]);
});

test('profile-ID feed sees a staged notice only with the exact Auth identity, without narrowing legacy rows', async (t) => {
  const db = await fixture(t);
  await addOrder(db, 40, 50);
  assert.equal(await claim(db, 40), 'INTERMEDIATE');

  await db.query(`
    INSERT INTO public.user_notifications (user_id, title, message, category, severity, is_read, action_url, created_at)
    VALUES ($1, 'Legacy fixture', 'Legacy fixture', 'APPROVAL', 'WARNING', false, '/requests/legacy', now())
  `, [user(intermediate)]);

  async function feed(role, actor) {
    return asRole(db, role, actor, async () => {
      const result = await db.query(`
        SELECT title, user_id, po_stage_recipient_auth_id FROM public.user_notifications
        WHERE user_id = $1 ORDER BY title
      `, [user(intermediate)]);
      return result.rows;
    });
  }
  const legacy = { title: 'Legacy fixture', user_id: user(intermediate), po_stage_recipient_auth_id: null };
  assert.deepEqual(await feed('authenticated', intermediate), [
    legacy,
    { title: 'PO approval required: FIXTURE-40', user_id: user(intermediate), po_stage_recipient_auth_id: identity(intermediate) },
  ]);
  for (const actor of [manager, final, unrelatedAdmin]) {
    assert.deepEqual(await feed('authenticated', actor), [legacy]);
  }
  assert.deepEqual(await feed('anon', null), [legacy]);

  assert.equal(await asRole(db, 'authenticated', intermediate, async () =>
    (await db.query(`
      UPDATE public.user_notifications SET is_read = true
      WHERE po_stage_recipient_auth_id = $1 RETURNING is_read
    `, [identity(intermediate)])).rows[0]?.is_read,
  ), true);
  assert.deepEqual(await asRole(db, 'authenticated', unrelatedAdmin, async () =>
    (await db.query(`
      UPDATE public.user_notifications SET is_read = false
      WHERE po_stage_recipient_auth_id = $1 RETURNING is_read
    `, [identity(intermediate)])).rows,
  ), []);
  await assert.rejects(
    asRole(db, 'authenticated', intermediate, () =>
      db.query("UPDATE public.user_notifications SET po_stage_recipient_auth_id = NULL WHERE title LIKE 'PO approval required:%'")),
    /staged notification recipient is immutable/i,
  );
  await assert.rejects(
    asRole(db, 'authenticated', intermediate, () => db.query('SELECT * FROM public.po_escalation_stage_notices')),
    /permission denied/,
  );
  assert.equal((await db.query('SELECT count(*)::integer AS count FROM public.site_workflow_notification_outbox')).rows[0].count, 0);
});

test('approval capacity failure preserves the staged assignment, and rejection never checks stock', async (t) => {
  const db = await fixture(t);
  await addOrder(db, 50, 49, { quantity: 101 });
  assert.equal(await claim(db, 50), 'INTERMEDIATE');

  await assert.rejects(decide(db, 50, intermediate, true), /Insufficient supplier stock/);
  const { rows: beforeReject } = await db.query(`
    SELECT status, approval_escalation_stage, assigned_approver_id, approved_at, reservation_expires_at
    FROM public.po_requests WHERE id = $1
  `, [order(50)]);
  assert.deepEqual(beforeReject, [{
    status: 'PENDING_APPROVAL', approval_escalation_stage: 'INTERMEDIATE',
    assigned_approver_id: user(intermediate), approved_at: null, reservation_expires_at: null,
  }]);
  assert.equal((await db.query('SELECT COUNT(*)::integer AS count FROM public.po_escalation_stage_decisions')).rows[0].count, 0);
  assert.equal((await db.query('SELECT COUNT(*)::integer AS count FROM public.po_approvals')).rows[0].count, 0);

  await db.query('DELETE FROM public.po_lines WHERE po_request_id = $1', [order(50)]);
  assert.deepEqual(await decide(db, 50, intermediate, false), {
    status: 'REJECTED', approved_at: null, reservation_expires_at: null,
  });
  assert.equal((await db.query('SELECT action FROM public.po_approvals')).rows[0].action, 'REJECTED');
});

test('a configured nonadmin requires authority for the order amount, while matching assigned admins remain authorized', async (t) => {
  const db = await fixture(t);
  await db.query("UPDATE public.users SET role_id = 'SITE_USER' WHERE id = $1", [user(intermediate)]);
  await addOrder(db, 60, 50, { amount: 150 });
  await addOrder(db, 61, 50, { amount: 100 });
  await addOrder(db, 62, 74, { amount: 150 });
  assert.equal(await claim(db, 60), 'INTERMEDIATE');
  assert.equal(await claim(db, 61), 'INTERMEDIATE');
  assert.equal(await claim(db, 62), 'FINAL');
  await assert.rejects(decide(db, 61, intermediate, true), /financial authority is insufficient/);

  await db.exec("INSERT INTO public.roles VALUES ('LIMITED_APPROVER', ARRAY['approve_requests'], NULL)");
  await db.query("INSERT INTO public.user_roles VALUES ($1, 'LIMITED_APPROVER')", [user(intermediate)]);
  await assert.rejects(decide(db, 61, intermediate, true), /financial authority is insufficient/);

  await db.exec("UPDATE public.roles SET max_approval_limit = -1 WHERE id = 'LIMITED_APPROVER'");
  await assert.rejects(decide(db, 61, intermediate, true), /financial authority is insufficient/);

  await db.exec("UPDATE public.roles SET max_approval_limit = 100 WHERE id = 'LIMITED_APPROVER'");
  for (const action of [true, false]) {
    await assert.rejects(decide(db, 60, intermediate, action), /financial authority is insufficient/);
  }
  await assert.rejects(decide(db, 62, unrelatedAdmin, true), /Staged approval is unavailable/);
  assert.equal((await decide(db, 61, intermediate, true)).status, 'APPROVED_PENDING_CONCUR_REQUEST');
  assert.equal((await decide(db, 62, final, true)).status, 'APPROVED_PENDING_CONCUR_REQUEST');

  await db.exec("UPDATE public.roles SET max_approval_limit = 0 WHERE id = 'LIMITED_APPROVER'");
  assert.equal((await decide(db, 60, intermediate, true)).status, 'APPROVED_PENDING_CONCUR_REQUEST');
});

test('without the financial limit column, only the exact assigned ADMIN remains authorized', async (t) => {
  const db = await fixture(t);
  await db.exec(`
    ALTER TABLE public.roles DROP COLUMN max_approval_limit;
    UPDATE public.roles SET permissions = ARRAY['approve_requests'] WHERE id = 'SITE_USER';
  `);
  await db.query("UPDATE public.users SET role_id = 'SITE_USER' WHERE id = $1", [user(intermediate)]);

  await addOrder(db, 63, 49);
  await addOrder(db, 64, 74);
  assert.equal(await claim(db, 63), 'INTERMEDIATE');
  assert.equal(await claim(db, 64), 'FINAL');
  await assert.rejects(decide(db, 63, intermediate, true), /financial authority is insufficient/);
  await assert.rejects(decide(db, 63, intermediate, false), /financial authority is insufficient/);
  await assert.rejects(decide(db, 64, unrelatedAdmin, true), /Staged approval is unavailable/);
  assert.equal((await decide(db, 64, final, true)).status, 'APPROVED_PENDING_CONCUR_REQUEST');
  assert.equal((await db.query('SELECT status FROM public.po_requests WHERE id = $1', [order(63)])).rows[0].status, 'PENDING_APPROVAL');
});

test('pausing new claims preserves an already-staged decision and still requires an active assigned site', async (t) => {
  const db = await fixture(t);
  await addOrder(db, 70, 50);
  await addOrder(db, 71, 49);
  assert.equal(await claim(db, 70), 'INTERMEDIATE');

  await db.query('UPDATE public.po_escalation_stage_routes SET enabled = false WHERE site_id = $1', [site]);
  await assert.rejects(claim(db, 71), /route is disabled/);
  assert.equal((await db.query('SELECT approval_escalation_stage FROM public.po_requests WHERE id = $1', [order(71)])).rows[0].approval_escalation_stage, null);
  await assert.rejects(decide(db, 70, unrelatedAdmin, false), /Staged approval is unavailable/);

  await db.query("UPDATE public.users SET site_ids = '{}' WHERE id = $1", [user(intermediate)]);
  await assert.rejects(decide(db, 70, intermediate, false), /Staged approval is unavailable/);
  await db.query('UPDATE public.users SET site_ids = $2 WHERE id = $1', [user(intermediate), [site]]);
  await db.query('UPDATE public.site_approval_workflows SET is_active = false WHERE site_id = $1', [site]);
  await assert.rejects(decide(db, 70, intermediate, false), /Staged approval is unavailable/);
  await db.query('UPDATE public.site_approval_workflows SET is_active = true WHERE site_id = $1', [site]);
  assert.equal((await decide(db, 70, intermediate, false)).status, 'REJECTED');
  assert.equal(await claim(db, 70, later), null);
});

async function loadDecisionCallback(context) {
  const text = await readFile(new URL('../context/AppContext.tsx', import.meta.url), 'utf8');
  const source = ts.createSourceFile('AppContext.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'updatePOStatus') {
      callback = node.initializer;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  assert.ok(callback, 'normal decision callback exists');
  const { outputText } = ts.transpileModule('const callback = ' + callback.getText(source) + ';', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  });
  return new Function(...Object.keys(context), outputText + '\nreturn callback;')(...Object.values(context));
}

test('the app staged decision takes only the RPC and reload path, and the ordinary notification path stays wired', async () => {
  const calls = [];
  const pos = [{
    id: 'staged-fixture', status: 'PENDING_APPROVAL', approvalEscalationStage: 'INTERMEDIATE', approvalHistory: [],
  }, {
    id: 'ordinary-fixture', status: 'PENDING_APPROVAL', approvalHistory: [],
  }];
  const update = await loadDecisionCallback({
    pos, currentUser: { id: 'fixture' },
    db: {
      async decideStagedPOApproval(_id, approved) { calls.push(approved ? 'approveRpc' : 'rejectRpc'); },
      async updatePOStatus() { calls.push('ordinaryWrite'); },
      async addPOApproval() { calls.push('ordinaryAudit'); },
    },
    setPos: () => calls.push('ordinaryOptimistic'),
    reloadData: async () => calls.push('reload'),
    sendNotification: (event) => calls.push(event),
    siteApprovalIntegrationService: {
      async onPOApproved() { calls.push('ordinaryApprovedNotification'); },
      async onPORejected() { calls.push('ordinaryRejectedNotification'); },
    },
    logAction: () => calls.push('ordinaryLog'),
  });

  await update(pos[0].id, 'APPROVED_PENDING_CONCUR_REQUEST', { action: 'APPROVED' });
  await update(pos[0].id, 'REJECTED', { action: 'REJECTED' });
  assert.deepEqual(calls, ['approveRpc', 'reload', 'rejectRpc', 'reload']);
  calls.length = 0;
  await update(pos[1].id, 'APPROVED_PENDING_CONCUR_REQUEST', { action: 'APPROVED' });
  assert.deepEqual(calls, [
    'ordinaryOptimistic', 'ordinaryWrite', 'ordinaryAudit', 'PO_APPROVED',
    'ordinaryLog', 'ordinaryApprovedNotification', 'reload',
  ]);
  calls.length = 0;
  await update(pos[1].id, 'REJECTED', { action: 'REJECTED' });
  assert.deepEqual(calls, [
    'ordinaryOptimistic', 'ordinaryWrite', 'ordinaryAudit', 'PO_REJECTED',
    'ordinaryLog', 'ordinaryRejectedNotification', 'reload',
  ]);
});
