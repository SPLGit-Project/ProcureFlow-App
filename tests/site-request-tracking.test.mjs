import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const read = (file) => readFile(new URL(file, import.meta.url), 'utf8');
const migration = await read('../supabase/migrations/20261201000000_site_request_tracking_v1.sql');
const existingPolicies = await read('../supabase/migrations/20261125000000_strict_site_approver_and_coo_rls.sql');
const id = (n) => `11111111-1111-4111-8111-${String(n).padStart(12, '0')}`;
const site = id(1), other = id(2);
const pending = id(10), escalated = id(11), draft = id(12), external = id(13), active = id(14);
const reader = id(101), creator = id(102), approver = id(103), escalation = id(104), outsider = id(105);
const noPermission = id(106), unapproved = id(107), secondary = id(108), spoofedOnly = id(109), completedOnly = id(110), activeOnly = id(111);
const roleFor = [
  [reader, 'SITE_USER', 'APPROVED', site], [creator, 'SITE_USER', 'APPROVED', site],
  [approver, 'APPROVER', 'APPROVED', site], [escalation, 'APPROVER', 'APPROVED', site],
  [outsider, 'SITE_USER', 'APPROVED', other], [noPermission, 'NONE', 'APPROVED', site],
  [unapproved, 'SITE_USER', 'PENDING_APPROVAL', site], [secondary, 'NONE', 'APPROVED', site],
  [completedOnly, 'COMPLETED_ONLY', 'APPROVED', site], [activeOnly, 'ACTIVE_ONLY', 'APPROVED', site],
];
const call = 'select * from public.get_site_request_tracking_v1($1::uuid[], $2::uuid, $3::text, $4::integer)';
const policySql = `select policyname, cmd, qual, with_check from pg_policies where schemaname='public'
  and tablename='po_requests' order by policyname`;

async function as(pg, who, role = 'authenticated') {
  await pg.exec(`reset role; set role ${role};`);
  await pg.query("select set_config('request.jwt.claim.sub', $1, false)", [who ?? '']);
}

test('masked tracking enforces site, approved linked account, view permission and submitted states in local Postgres', async () => {
  const pg = new PGlite();
  try {
    await pg.exec(`
      create role authenticated;
      create role anon;
      create schema auth;
      create function auth.uid() returns uuid language sql stable
        as 'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid';
      grant usage on schema auth to authenticated;
      create table public.users (id uuid primary key, auth_user_id uuid unique, email text, role_id text, status text, site_ids text[]);
      create table public.roles (id text primary key, permissions text[]);
      create table public.user_roles (user_id uuid, role_id text, primary key(user_id, role_id));
      create table public.sites (id uuid primary key, name text not null);
      create table public.po_requests (id uuid primary key, display_id text, site_id uuid, requester_id uuid,
        request_date timestamptz, status text, assigned_approver_id uuid, comments text, total_amount numeric);
      create table public.site_approval_workflows
        (site_id uuid, is_active boolean, approval_manager_id uuid, approval_manager_email text,
         escalation_manager_id uuid, escalation_manager_email text);
      alter table public.po_requests enable row level security;
      grant select, update on public.po_requests to authenticated;
      grant select on public.users, public.roles, public.site_approval_workflows to authenticated;
      insert into public.roles values
        ('SITE_USER', array['view_all_requests','receive_goods','link_concur']),
        ('APPROVER', array['view_all_requests','approve_requests']),
        ('NONE', array[]::text[]),
        ('COMPLETED_ONLY', array['view_completed_requests']),
        ('ACTIVE_ONLY', array['view_active_requests']);
    `);
    for (const [i, [who, role, status, siteId]] of roleFor.entries()) {
      await pg.query('insert into public.users values ($1,$2,$3,$4,$5,$6)', [id(200+i), who, `${i}@example.invalid`, role, status, [siteId]]);
    }
    await pg.query("insert into public.users values ($1,null,'not-linked@example.invalid','SITE_USER','APPROVED',$2)", [spoofedOnly, [site]]);
    await pg.query("insert into public.user_roles values ($1,'SITE_USER')", [id(207)]);
    await pg.query("insert into public.sites values ($1,'Synthetic site A'),($2,'Synthetic site B')", [site,other]);
    await pg.query("insert into public.site_approval_workflows values ($1,true,$2,'other-approver@example.invalid',$3,'escalation@example.invalid')", [site,id(202),id(203)]);
    for (const [rid, s, status, display] of [
      [pending, site, 'PENDING_APPROVAL', 'TRACK-PENDING'],
      [escalated, site, 'ESCALATED', 'TRACK-ESCALATED'],
      [draft, site, 'DRAFT', 'TRACK-DRAFT'],
      [external, other, 'PENDING_APPROVAL', 'EXTERNAL-PENDING'],
      [active, site, 'ACTIVE', 'TRACK-ACTIVE'],
    ]) {
      await pg.query("insert into public.po_requests values ($1,$2,$3,$4,'2026-11-30',$5,null,'internal only',999)", [rid,display,s,id(201),status]);
    }
    await pg.exec(existingPolicies);
    const originalPolicies = (await pg.query(policySql)).rows;
    await pg.exec(migration);
    assert.deepEqual((await pg.query(policySql)).rows, originalPolicies, 'existing policies are exactly unchanged');

    const readIds = async (siteIds, requestId = null, q = null, offset = 0) =>
      (await pg.query(call, [siteIds, requestId, q, offset])).rows.map(r => r.id);
    const direct = async (requestId) => (await pg.query('select id from public.po_requests where id = $1', [requestId])).rows;

    await as(pg, reader);
    assert.deepEqual(await direct(pending), [], 'existing full row remains unavailable to ordinary same-site reader');
    assert.deepEqual(await readIds([site,other]), [escalated,pending], 'forged selected site cannot enlarge canonical membership');
    assert.deepEqual(await readIds([other]), [], 'selection narrows the list');
    assert.deepEqual(await readIds([]), []);
    assert.deepEqual(await readIds(null), []);
    assert.deepEqual(await readIds([site],null,'track-pending'), [pending]);
    assert.deepEqual(await readIds([site],null,'Synthetic site A'), [escalated,pending]);
    assert.deepEqual(await readIds([site],null,'%'), [], 'search is a literal substring, not a wildcard');
    assert.deepEqual(await readIds([site],null,null,1), [pending]);
    const details = (await pg.query(call,[null,pending,null,0])).rows[0];
    assert.deepEqual(Object.keys(details).sort(), ['display_id','id','request_date','site_id','site_name','status']);
    for (const denied of [external,draft,active]) assert.deepEqual(await readIds(null,denied), []);
    assert.deepEqual((await pg.query("update public.po_requests set status='REJECTED' where id=$1 returning id", [pending])).rows, []);
    assert.equal((await direct(active)).length,1,'prior post-approval view preserved');
    for (const denied of [noPermission,unapproved,spoofedOnly,completedOnly,activeOnly,null]) {
      await as(pg, denied);
      assert.deepEqual(await readIds([site]), []);
      assert.deepEqual(await readIds(null,pending), []);
    }
    await as(pg, outsider);
    assert.deepEqual(await readIds([other,site]), [external]);
    assert.deepEqual(await readIds(null,pending), []);
    await as(pg, secondary);
    assert.deepEqual(await readIds(null,pending), [pending], 'existing secondary role permission is honored');

    await as(pg, null, 'anon');
    await assert.rejects(readIds([site]), /permission denied for function/);

    await as(pg, creator);
    assert.equal((await direct(pending)).length,1);
    await as(pg, approver);
    assert.equal((await direct(pending)).length,1);
    assert.deepEqual((await pg.query("update public.po_requests set status='APPROVED_PENDING_CONCUR' where id=$1 returning id",[pending])).rows, [{id:pending}]);
    await as(pg, escalation);
    assert.equal((await direct(escalated)).length,1);
    assert.deepEqual((await pg.query("update public.po_requests set status='APPROVED_PENDING_CONCUR' where id=$1 returning id",[escalated])).rows, [{id:escalated}]);
    await as(pg, reader);
    assert.deepEqual(await readIds([site]), [], 'approved transitions are no longer in the limited tracker');
    assert.equal((await direct(pending)).length,1,'post-approval lifecycle becomes visible by existing policy');
  } finally { await pg.close(); }
});
