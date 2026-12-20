\set ON_ERROR_STOP on
begin;

-- Run only in a disposable database. These roles and tables model the narrow
-- Supabase schema needed by the migration, with no real users or mail.
create role anon;
create role authenticated;
create role service_role bypassrls;
create schema auth;
create function auth.uid() returns uuid language sql stable
as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;

create table public.users (id uuid primary key, auth_user_id uuid, role_id text, status text);
create table public.suppliers (id uuid primary key);
create table public.email_ingestion_queue (
 id uuid primary key, detected_supplier_id uuid, attachment_name text, report_date date,
 received_at timestamptz, status text, storage_path text
);
insert into public.users values
    ('10000000-0000-0000-0000-000000000001', '20000000-0000-0000-0000-000000000001', 'ADMIN', 'APPROVED'),
    ('10000000-0000-0000-0000-000000000002', '20000000-0000-0000-0000-000000000002', 'SITE_MANAGER', 'APPROVED'),
    ('10000000-0000-0000-0000-000000000003', '20000000-0000-0000-0000-000000000003', 'CATALOGUE_MANAGER', 'APPROVED'),
    ('10000000-0000-0000-0000-000000000004', '20000000-0000-0000-0000-000000000004', 'ADMIN', 'PENDING'),
    ('20000000-0000-0000-0000-000000000005', null, 'ADMIN', 'APPROVED');
insert into public.suppliers values ('30000000-0000-0000-0000-000000000001');
insert into public.email_ingestion_queue (id) values
    ('40000000-0000-0000-0000-000000000001'),
    ('40000000-0000-0000-0000-000000000002'),
    ('40000000-0000-0000-0000-000000000003');

\ir ../supabase/migrations/20261218024200_supplier_source_reports.sql

insert into public.supplier_source_reports
    (id, supplier_id, supplier_name, attachment_name, received_at, content_sha256,
     byte_size, reviewed_at, reviewed_by, revoked_at)
values
    ('40000000-0000-0000-0000-000000000001', '30000000-0000-0000-0000-000000000001',
     'Fixture Supplier', 'Approved.xlsx', now(), repeat('a', 64), 100, now(),
     '10000000-0000-0000-0000-000000000001', null),
    ('40000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000001',
     'Fixture Supplier', 'Revoked.xlsx', now(), repeat('b', 64), 100, now(),
     '10000000-0000-0000-0000-000000000001', now());

set local role authenticated;
select set_config('request.jwt.claim.sub','20000000-0000-0000-0000-000000000001',true);
do $$
begin
    if (select array_agg(attachment_name) from public.supplier_source_reports)
        is distinct from array['Approved.xlsx'] then
        raise exception 'The approved admin must see exactly the reviewed, unrevoked source';
    end if;
    if has_column_privilege(current_user, 'public.supplier_source_reports', 'content_sha256', 'select')
        or has_column_privilege(current_user, 'public.supplier_source_reports', 'reviewed_by', 'select')
        or has_table_privilege(current_user, 'public.supplier_source_reports', 'insert, update, delete') then
        raise exception 'The authenticated role must not see review details or publish a source';
    end if;
end;
$$;

do $$
declare
    subject text;
begin
    foreach subject in array array[
        '20000000-0000-0000-0000-000000000002', -- Site Manager
        '20000000-0000-0000-0000-000000000003', -- Catalogue manager
        '20000000-0000-0000-0000-000000000004', -- Pending admin
        '20000000-0000-0000-0000-000000000005', -- No linked Auth user
        '20000000-0000-0000-0000-000000000006', -- Unregistered account
        ''                                    -- No identity
    ] loop
        perform set_config('request.jwt.claim.sub', subject, true);
        if exists (select id from public.supplier_source_reports) then
            raise exception 'A non-authorized caller saw a reviewed source';
        end if;
    end loop;
end;
$$;

set local role anon;
do $$
begin
    if has_column_privilege(current_user, 'public.supplier_source_reports', 'id', 'select')
        or has_function_privilege(current_user, 'public.can_view_supplier_source_reports()', 'execute') then
        raise exception 'Anonymous callers must have no catalog grants';
    end if;
end;
$$;

rollback;
